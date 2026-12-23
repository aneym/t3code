import type {
  Options as ClaudeQueryOptions,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ClaudeSettings,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskUpsertInput,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ClaudeAdapterV2 from "./Adapters/ClaudeAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";

const sessionId = "automatic-delivery-session";
const settings = Schema.decodeSync(ClaudeSettings)({});
const decodeScheduledTask = Schema.decodeEffect(ScheduledTaskUpsertInput);
const refusal =
  "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
const statusIds = ["status-1", "status-2", "status-3", "status-4"];
const modelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-6",
};

function frame(value: unknown): SDKMessage {
  return value as SDKMessage;
}

const batch = frame({
  type: "assistant",
  uuid: "batch",
  session_id: sessionId,
  parent_tool_use_id: null,
  message: {
    id: "tool-batch",
    role: "assistant",
    type: "message",
    model: modelSelection.model,
    content: [
      { type: "tool_use", id: "build", name: "Bash", input: { command: "make" } },
      ...statusIds.map((id) => ({
        type: "tool_use",
        id,
        name: "mcp__t3-code__task_status",
        input: { taskId: id },
      })),
    ],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  },
});

const toolResult = (id: string, cancelled: boolean) =>
  frame({
    type: "user",
    uuid: `result-${id}`,
    session_id: sessionId,
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          is_error: cancelled,
          content: cancelled ? refusal : id === "build" ? "build OK" : "Task completed normally",
        },
      ],
    },
    ...(cancelled ? { tool_result_meta: [{ id, non_execution_kind: "cancelled" }] } : {}),
  });

const result = (uuid: string, aborted: boolean) =>
  frame({
    type: "result",
    subtype: "success",
    uuid,
    session_id: sessionId,
    is_error: false,
    num_turns: 1,
    result: "",
    stop_reason: "end_turn",
    terminal_reason: aborted ? "aborted_tools" : "completed",
    permission_denials: [],
    duration_ms: 1,
    duration_api_ms: 1,
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
  });

const deliveries = [
  "child completion",
  "scheduled message",
  "user steering",
  "promoted queued message",
] as const;

it.effect.each(deliveries)(
  "delivers %s with Claude's native pending-tool cancellation behavior",
  (delivery) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("claude-automatic-delivery");
        const sdkMessages = yield* Queue.unbounded<SDKMessage>();
        const offers: SDKUserMessage[] = [];
        const nativeQueue: SDKUserMessage[] = [];
        // @effect-diagnostics-next-line abortControllerInEffect:off - The fake SDK interrupts its batch independently of the test fiber.
        const batchAbort = new AbortController();
        const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
          instanceId: modelSelection.instanceId,
          settings,
          environment: {},
          attachmentsDir: cwd,
          fileSystem: yield* FileSystem.FileSystem,
          path: yield* Path.Path,
          crypto: yield* Crypto.Crypto,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          queryRunner: {
            allocateSessionId: Effect.succeed(sessionId),
            open: () =>
              Effect.succeed({
                messages: Stream.fromQueue(sdkMessages),
                offer: (message) =>
                  Effect.sync(() => {
                    offers.push(message);
                    nativeQueue.push(message);
                    // Claude Code 2.1.289 aborts on now-priority commands even while Bash blocks reads.
                    if (nativeQueue.some((command) => command.priority === "now")) {
                      batchAbort.abort({ kind: "interrupt" });
                    }
                  }),
                setModel: () => Effect.void,
                applyFlagSettings: () => Effect.void,
                setPermissionMode: () => Effect.void,
                backgroundTasks: () => Effect.succeed(false),
                stopTask: () => Effect.void,
                interrupt: Effect.die("automatic delivery must never interrupt"),
                close: Effect.void,
              }),
            forkSession: () => Effect.die("unused"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const threadId = ThreadId.make("thread:automatic-delivery");
          const projectId = ProjectId.make("project:automatic-delivery");
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId,
            title: "Automatic delivery",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const running = yield* watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("first"),
            threadId,
            messageId: MessageId.make("first"),
            text: "Build and check all four tasks.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(running);
          const pending = yield* watch(
            (event) =>
              event.type === "turn-item.updated" &&
              event.payload.nativeItemRef?.nativeId === "status-4",
          );
          yield* Queue.offer(sdkMessages, batch);
          yield* Fiber.join(pending);
          const before = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(before.turnItems.filter((item) => item.status === "running").length, 5);
          const parent = before.runs[0]!;
          if (parent.rootNodeId === null) return yield* Effect.die("parent has no root node");
          const messageId = MessageId.make("automatic-notice");
          if (delivery === "child completion") {
            const taskId = NodeId.make("completed-child");
            const now = yield* DateTime.now;
            const sink = yield* EventSink.EventSinkV2;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("cohort"),
                  type: "run.updated",
                  threadId,
                  runId: parent.id,
                  occurredAt: now,
                  payload: {
                    ...parent,
                    delegatedCompletion: {
                      disposition: "open",
                      nextGeneration: 2,
                      delivery: { generation: 1, messageId, taskIds: [taskId] },
                    },
                  },
                },
                {
                  id: EventId.make("child"),
                  type: "subagent.updated",
                  threadId,
                  runId: parent.id,
                  nodeId: taskId,
                  occurredAt: now,
                  payload: {
                    id: taskId,
                    threadId,
                    runId: parent.id,
                    parentNodeId: parent.rootNodeId,
                    origin: "app_owned",
                    createdBy: "agent",
                    driver: ClaudeAdapterV2.CLAUDE_PROVIDER,
                    providerInstanceId: modelSelection.instanceId,
                    providerThreadId: null,
                    childThreadId: null,
                    nativeTaskRef: null,
                    prompt: "Background work",
                    title: "Child",
                    model: null,
                    completionWake: "always",
                    completionDelivery: { state: "claimed", observedByRunId: null },
                    status: "completed",
                    result: "done",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
                },
              ],
            });
            const command = {
              type: "message.dispatch" as const,
              commandId: CommandId.make("completion"),
              threadId,
              messageId,
              text: "Child completed",
              attachments: [],
              dispatchMode: { type: "queue_after_active" as const },
              createdBy: "agent" as const,
              creationSource: "server" as const,
              delegatedCompletion: { parentRunId: parent.id, generation: 1, taskIds: [taskId] },
            };
            yield* orchestrator.dispatch(command);
            yield* orchestrator.dispatch(command);
            yield* orchestrator.recoverDelegatedTasks;
          } else if (delivery === "scheduled message") {
            yield* Effect.gen(function* () {
              const service = yield* ScheduledTaskService.ScheduledTaskService;
              const { task } = yield* service.upsert(
                yield* decodeScheduledTask({
                  title: "Status check",
                  prompt: "Check the four tasks.",
                  enabled: true,
                  schedule: { type: "interval", everyMs: 60_000 },
                  projectId,
                  threadId,
                  workspaceStrategy: { type: "root" },
                  modelSelection,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                }),
              );
              const ran = yield* service.runNow({ id: task.id });
              assert.equal(ran.task.lastRunStatus, "succeeded");
            }).pipe(
              Effect.provide(
                ScheduledTaskService.layer.pipe(
                  Layer.provide(ThreadManagementService.layer),
                  Layer.provide(ServerSettings.layerTest()),
                  Layer.provide(
                    Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
                      ensureTranscript: () =>
                        Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
                    }),
                  ),
                  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
                  Layer.provide(
                    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                      namedProjectsRoot: "/projects",
                      isScratchProject: () => Effect.succeed(false),
                    }),
                  ),
                  Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
                  Layer.provide(
                    CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
                  ),
                  Layer.provide(
                    Layer.mergeAll(
                      NodeCrypto.layer,
                      Scheduler.layer,
                      SqlitePersistence.layerMemory,
                    ),
                  ),
                ),
              ),
            );
          } else if (delivery === "user steering") {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("steer"),
              threadId,
              messageId,
              text: "Change direction now.",
              attachments: [],
              dispatchMode: { type: "steer_active", targetRunId: parent.id },
              createdBy: "user",
              creationSource: "web",
            });
          } else {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("queue"),
              threadId,
              messageId,
              text: "Change direction now.",
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "user",
              creationSource: "web",
            });
            const queuedRun = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
            yield* orchestrator.dispatch({
              type: "queued-message.promote-to-steer",
              commandId: CommandId.make("promote"),
              threadId,
              queuedRunId: queuedRun.id,
              targetRunId: parent.id,
            });
            const promoted = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(promoted.runs.find((run) => run.id === queuedRun.id)?.status, "cancelled");
            assert.equal(
              promoted.messages.find((message) => message.id === messageId)?.runId,
              parent.id,
            );
            const steer = promoted.turnItems.find(
              (item) => item.type === "user_message" && item.messageId === messageId,
            );
            assert.ok(steer?.type === "user_message");
            assert.equal(steer.inputIntent, "promoted_queued_to_steer");
          }
          yield* worker.drain();
          const explicitSteer =
            delivery === "user steering" || delivery === "promoted queued message";
          assert.equal(batchAbort.signal.aborted, explicitSteer);
          assert.equal(offers.length, explicitSteer ? 2 : 1);
          const finished = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === parent.id &&
              event.payload.status === "waiting",
          );
          yield* Queue.offer(sdkMessages, toolResult("build", false));
          for (const id of statusIds)
            yield* Queue.offer(sdkMessages, toolResult(id, batchAbort.signal.aborted));
          if (explicitSteer) yield* Queue.offer(sdkMessages, result("aborted", true));
          yield* Queue.offer(sdkMessages, result("completed", false));
          yield* Fiber.join(finished);
          yield* worker.drain();
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          if (!explicitSteer) {
            const queued = (yield* orchestrator.getThreadProjection(threadId)).runs[1]!;
            const noticeFinished = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === queued.id &&
                event.payload.status === "waiting",
            );
            const delivered =
              delivery === "child completion"
                ? yield* watch(
                    (event) =>
                      event.type === "subagent.updated" &&
                      event.payload.completionDelivery?.state === "delivered",
                  )
                : null;
            yield* Queue.offer(sdkMessages, result("notice-completed", false));
            yield* Fiber.join(noticeFinished);
            yield* worker.drain();
            if (delivered !== null) yield* Fiber.join(delivered);
          }
          const after = yield* orchestrator.getThreadProjection(threadId);
          const reads = after.turnItems.filter((item) =>
            statusIds.includes(item.nativeItemRef?.nativeId ?? ""),
          );
          assert.equal(reads.length, 4);
          for (const read of reads) {
            assert.equal(read.status, explicitSteer ? "cancelled" : "completed");
            assert.equal(read.toolNonExecutionKind, explicitSteer ? "cancelled" : undefined);
            assert.equal(
              read.type === "dynamic_tool" ? read.output : null,
              explicitSteer ? refusal : "Task completed normally",
            );
          }
          assert.equal(offers.length, 2);
          assert.equal(
            offers.filter((offer) => offer.priority === "now").length,
            explicitSteer ? 1 : 0,
          );
          if (!explicitSteer) {
            assert.equal(after.runs.length, 2);
            if (delivery === "child completion") {
              assert.equal(after.messages.filter((message) => message.id === messageId).length, 1);
              assert.equal(after.subagents[0]?.completionDelivery?.state, "delivered");
            } else {
              assert.equal(
                after.messages.filter((message) => message.scheduledTaskId !== undefined).length,
                1,
              );
            }
          }
          yield* orchestrator.recoverDelegatedTasks;
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          assert.equal(offers.length, 2);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "claude-automatic-delivery" },
              ProviderAdapterRegistry.layerSingle(adapter),
              { runEffectWorker: false },
            ),
          ),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
);

it.effect(
  "reuses the live Claude query and refreshes t3-code MCP auth in place while background work is pending",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("claude-mcp-auth-refresh");
        const threadId = ThreadId.make("thread:claude-mcp-auth-refresh");
        const environmentId = EnvironmentId.make("env:claude-mcp-auth-refresh");
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const sdkMessages = yield* Queue.unbounded<SDKMessage>();
        const openedOptions: Array<ClaudeQueryOptions> = [];
        const setMcpServersCalls: Array<NonNullable<ClaudeQueryOptions["mcpServers"]>> = [];

        yield* mcpSessions.set({
          environmentId,
          threadId,
          providerSessionId: "mcp-session-1",
          providerInstanceId: modelSelection.instanceId,
          endpoint: "http://127.0.0.1:3773/mcp",
          authorizationHeader: "Bearer token-initial",
          browserToolsAvailable: false,
        });

        const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
          instanceId: modelSelection.instanceId,
          settings,
          environment: {},
          attachmentsDir: cwd,
          fileSystem: yield* FileSystem.FileSystem,
          path: yield* Path.Path,
          crypto: yield* Crypto.Crypto,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          queryRunner: {
            allocateSessionId: Effect.succeed(sessionId),
            open: ({ options }) =>
              Effect.sync(() => {
                openedOptions.push(options);
                return {
                  messages: Stream.fromQueue(sdkMessages),
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  setMcpServers: (servers) =>
                    Effect.sync(() => {
                      setMcpServersCalls.push(servers);
                      return { failedServers: [] };
                    }),
                  backgroundTasks: () => Effect.succeed(true),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Effect.void,
                };
              }),
            forkSession: () => Effect.die("unused"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("mcp-auth:create"),
            threadId,
            projectId: ProjectId.make("project:claude-mcp-auth-refresh"),
            title: "Claude MCP auth refresh",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          const firstRunning = yield* watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("mcp-auth:turn-1"),
            threadId,
            messageId: MessageId.make("mcp-auth:turn-1"),
            text: "Start a background worker",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(firstRunning);

          const bgTracked = yield* watch(
            (event) =>
              event.type === "provider-thread.updated" &&
              (event.payload.pendingBackgroundTasks?.length ?? 0) > 0,
          );
          const firstFinished = yield* watch(
            (event) => event.type === "run.updated" && event.payload.status === "waiting",
          );
          yield* Queue.offer(
            sdkMessages,
            frame({
              type: "system",
              subtype: "task_started",
              uuid: "task-started-1",
              session_id: sessionId,
              task_id: "bg-task-1",
              description: "background worker",
              task_type: "local_bash",
            }),
          );
          yield* Queue.offer(sdkMessages, result("turn-1-done", false));
          yield* Fiber.join(bgTracked);
          yield* Fiber.join(firstFinished);
          yield* worker.drain();
          assert.equal(openedOptions.length, 1);
          const initialT3 = openedOptions[0]?.mcpServers?.["t3-code"];
          assert.ok(initialT3 !== undefined && initialT3.type === "http");
          assert.equal(initialT3.headers?.Authorization, "Bearer token-initial");

          // Rotate the ephemeral t3-code Authorization token on the same endpoint.
          yield* mcpSessions.set({
            environmentId,
            threadId,
            providerSessionId: "mcp-session-2",
            providerInstanceId: modelSelection.instanceId,
            endpoint: "http://127.0.0.1:3773/mcp",
            authorizationHeader: "Bearer token-rotated",
            browserToolsAvailable: false,
          });

          const secondRunning = yield* watch(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.payload.ordinal === 2 &&
              event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("mcp-auth:turn-2"),
            threadId,
            messageId: MessageId.make("mcp-auth:turn-2"),
            text: "Check status with rotated MCP auth",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          const afterSecondDispatch = yield* orchestrator.getThreadProjection(threadId);
          const secondError = afterSecondDispatch.turnItems.find((item) => item.type === "error");
          if (secondError?.type === "error") {
            return assert.fail(`turn 2 failed unexpectedly: ${secondError.failure.message}`);
          }
          yield* Fiber.join(secondRunning);
          assert.equal(openedOptions.length, 1);
          assert.equal(setMcpServersCalls.length, 1);
          const refreshedT3 = setMcpServersCalls[0]?.["t3-code"];
          assert.ok(refreshedT3 !== undefined && refreshedT3.type === "http");
          assert.equal(refreshedT3.headers?.Authorization, "Bearer token-rotated");

          const secondFinished = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.ordinal === 2 &&
              event.payload.status === "waiting",
          );
          yield* Queue.offer(sdkMessages, result("turn-2-done", false));
          yield* Fiber.join(secondFinished);
          yield* worker.drain();

          // A real MCP endpoint change must still change the policy key and block replacement.
          yield* mcpSessions.set({
            environmentId,
            threadId,
            providerSessionId: "mcp-session-3",
            providerInstanceId: modelSelection.instanceId,
            endpoint: "http://127.0.0.1:4999/mcp",
            authorizationHeader: "Bearer token-rotated",
            browserToolsAvailable: false,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("mcp-auth:turn-3"),
            threadId,
            messageId: MessageId.make("mcp-auth:turn-3"),
            text: "Attempt turn after endpoint change",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          assert.equal(openedOptions.length, 1);
          const after = yield* orchestrator.getThreadProjection(threadId);
          const thirdRun = after.runs.find((run) => run.ordinal === 3);
          const thirdError = after.turnItems.find(
            (item) => item.runId === thirdRun?.id && item.type === "error",
          );
          assert.equal(thirdRun?.status, "failed");
          assert.include(
            thirdError?.type === "error" ? thirdError.failure.message : "",
            "Claude is still running background agents or commands",
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "claude-mcp-auth-refresh" },
              ProviderAdapterRegistry.layerSingle(adapter),
              { runEffectWorker: false },
            ),
          ),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            Layer.fresh(McpProviderSessions.layer),
            NodeServices.layer,
          ),
        ),
      ),
    ),
);

it.effect(
  "rejects incompatible Claude selection changes while background work is pending without poisoning the next turn",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("claude-selection-bg-work");
        const threadId = ThreadId.make("thread:claude-selection-bg-work");
        const sdkMessages = yield* Queue.unbounded<SDKMessage>();
        let openCount = 0;
        const setModelCalls: string[] = [];
        const initialSonnetSelection = {
          instanceId: modelSelection.instanceId,
          model: "claude-sonnet-4-6",
          options: [{ id: "effort", value: "medium" }],
        };
        const compatibleOpusSelection = {
          instanceId: modelSelection.instanceId,
          model: "claude-opus-4-6",
          options: [{ id: "effort", value: "high" }],
        };

        const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
          instanceId: modelSelection.instanceId,
          settings,
          environment: {},
          attachmentsDir: cwd,
          fileSystem: yield* FileSystem.FileSystem,
          path: yield* Path.Path,
          crypto: yield* Crypto.Crypto,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          queryRunner: {
            allocateSessionId: Effect.succeed(sessionId),
            open: () =>
              Effect.sync(() => {
                openCount += 1;
                return {
                  messages: Stream.fromQueue(sdkMessages),
                  offer: () => Effect.void,
                  setModel: (model) =>
                    Effect.sync(() => {
                      if (model !== undefined) setModelCalls.push(model);
                    }),
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(true),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Effect.void,
                };
              }),
            forkSession: () => Effect.die("unused"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            assertComplete: Effect.void,
          },
        });

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            orchestrator.streamDomainEvents.pipe(
              Stream.filter(predicate),
              Stream.take(1),
              Stream.runDrain,
              Effect.forkScoped,
            );

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("claude-sel:create"),
            threadId,
            projectId: ProjectId.make("project:claude-selection-bg-work"),
            title: "Claude selection background work",
            modelSelection: initialSonnetSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });

          const firstRunning = yield* watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("claude-sel:turn-1"),
            threadId,
            messageId: MessageId.make("claude-sel:turn-1"),
            text: "Start background task",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(firstRunning);

          const bgTracked = yield* watch(
            (event) =>
              event.type === "provider-thread.updated" &&
              (event.payload.pendingBackgroundTasks?.length ?? 0) > 0,
          );
          const firstFinished = yield* watch(
            (event) => event.type === "run.updated" && event.payload.status === "waiting",
          );
          yield* Queue.offer(
            sdkMessages,
            frame({
              type: "system",
              subtype: "task_started",
              uuid: "task-started-sel",
              session_id: sessionId,
              task_id: "bg-task-sel",
              description: "background worker",
              task_type: "local_bash",
            }),
          );
          yield* Queue.offer(sdkMessages, result("turn-1-sel-done", false));
          yield* Fiber.join(bgTracked);
          yield* Fiber.join(firstFinished);
          yield* worker.drain();

          // Switching to a model that clears effort requires a process restart and must be rejected while bg work runs.
          const incompatibleExit = yield* Effect.exit(
            orchestrator.dispatch({
              type: "thread.model-selection.set",
              commandId: CommandId.make("claude-sel:incompatible-haiku"),
              threadId,
              modelSelection: {
                instanceId: modelSelection.instanceId,
                model: "claude-haiku-4-5-20251001",
                options: [{ id: "thinking", value: true }],
              },
            }),
          );
          if (!Exit.isFailure(incompatibleExit)) {
            return assert.fail("expected incompatible Claude selection to fail while bg work runs");
          }
          assert.include(Cause.pretty(incompatibleExit.cause), "background tasks");
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
            initialSonnetSelection,
          );

          // Compatible live model + effort change stays allowed and applies on the reused live query.
          yield* orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("claude-sel:compatible-opus"),
            threadId,
            modelSelection: compatibleOpusSelection,
          });
          assert.deepEqual(
            (yield* orchestrator.getThreadProjection(threadId)).thread.modelSelection,
            compatibleOpusSelection,
          );

          // Next turn must succeed on the reused live query without refusedBeforePrompt.
          const secondRunning = yield* watch(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.payload.ordinal === 2 &&
              event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("claude-sel:turn-2"),
            threadId,
            messageId: MessageId.make("claude-sel:turn-2"),
            text: "Continue with live-updated selection",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          const afterSecondDispatch = yield* orchestrator.getThreadProjection(threadId);
          const secondError = afterSecondDispatch.turnItems.find((item) => item.type === "error");
          if (secondError?.type === "error") {
            return assert.fail(`turn 2 failed unexpectedly: ${secondError.failure.message}`);
          }
          yield* Fiber.join(secondRunning);
          assert.equal(openCount, 1);
          assert.deepEqual(setModelCalls, ["claude-opus-4-6[1m]"]);
          const secondFinished = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.ordinal === 2 &&
              event.payload.status === "waiting",
          );
          yield* Queue.offer(sdkMessages, result("turn-2-sel-done", false));
          yield* Fiber.join(secondFinished);
          yield* worker.drain();
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: "claude-selection-bg-work" },
              ProviderAdapterRegistry.layerSingle(adapter),
              { runEffectWorker: false },
            ),
          ),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, NodeServices.layer),
        ),
      ),
    ),
);
