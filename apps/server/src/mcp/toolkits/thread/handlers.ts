import {
  mcpEventOfMessage,
  type CommandId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type RunId,
  OrchestratorMcpFailure,
  type OrchestrationV2Command,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as ThreadConfigurationService from "../../ThreadConfigurationService.ts";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  dispatchFailure,
  newCommandId,
  readCaller,
  readThread,
  unavailable,
} from "../../threadAccess.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTasks from "../../../scheduledTasks/ScheduledTaskService.ts";
import { queuedRunsInDeliveryOrder } from "../../../orchestration-v2/QueuedRunOrder.ts";
import * as ThreadSessionRestarts from "../../../orchestration-v2/ThreadSessionRestarts.ts";
import { continueThread } from "../../../orchestration-v2/ThreadContinue.ts";
import * as PendingRequests from "./pendingRequests.ts";
import { ThreadToolkit } from "./tools.ts";

function queueEntry(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  runId: RunId,
  limit: number,
) {
  const run = projection.runs.find((run) => run.id === runId && run.status === "queued");
  const message = projection.messages.find((message) => message.id === run?.userMessageId);
  if (run === undefined || message === undefined) return undefined;
  const characters = Array.from(message.text);
  const mcpEvent = mcpEventOfMessage(message);
  return {
    queuedRunId: run.id,
    text: characters.slice(0, limit).join(""),
    truncated: characters.length > limit,
    ...(mcpEvent === null ? {} : { mcpEvent }),
    ...(run.queueHeld === true
      ? {
          hold: {
            reason: run.queueHoldReason ?? null,
            heldAt: run.queueHeldAt === undefined ? null : DateTime.formatIso(run.queueHeldAt),
            failureClass: run.queueHoldFailureClass ?? null,
            heldByThreadId: run.queueHeldByThreadId ?? null,
          },
        }
      : {}),
  };
}
const dispatch = Effect.fn("mcp.dispatchThreadCommand")(function* (
  threadId: ThreadId | undefined,
  command: (common: { commandId: CommandId; threadId: ThreadId }) => OrchestrationV2Command,
) {
  const { threads, projection } = yield* readThread(threadId);
  const result = yield* threads
    .dispatch(command({ commandId: yield* newCommandId(), threadId: projection.thread.id }))
    .pipe(Effect.mapError(dispatchFailure));
  return { sequence: result.sequence };
});

/** A field the chosen action needs. `null` counts as given, as in `beforeRunId: null`. */
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `This action needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);
const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
  handle: (params: P) => Effect.Effect<A, E, R>,
) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

export const layer = McpToolAccess.toLayer(ThreadToolkit, {
  run_scheduled_task_now: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const scheduler = yield* ScheduledTasks.ScheduledTaskService;
      const { tasks } = yield* scheduler.list().pipe(Effect.mapError(unavailable));
      if (!tasks.some((task) => task.id === input.taskId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The scheduled task was not found.",
        });
      const { task, threadId } = yield* scheduler
        .runNow({ id: input.taskId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      const scope = yield* McpInvocationContext.McpInvocationContext;
      return {
        taskId: task.id,
        threadId,
        ...(threadId === null
          ? {}
          : {
              link: McpInvocationContext.threadLinkFor(scope, threadId),
            }),
        lastRunStatus: task.lastRunStatus,
        runCount: task.runCount,
        nextRunAt: task.nextRunAt,
      };
    }),
  ),
  t3_thread_search: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const { matches } = yield* threadSearch
        .searchThreads({ ...input, projectId: input.projectId ?? caller?.projectId })
        .pipe(Effect.mapError(unavailable));
      return {
        currentThreadId: scope.thread?.threadId ?? null,
        matches: matches.map((match) => ({
          ...match,
          link: McpInvocationContext.threadLinkFor(scope, match.threadId, match.title),
        })),
      };
    }),
  ),
  t3_thread_transfer: McpToolAccess.either(
    (input) => input.action === "status",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, ["contextTransfers"]);
        return {
          transfers: projection.contextTransfers.map(
            ({ id, sourceThreadId, targetThreadId, status }) => ({
              id,
              sourceThreadId,
              targetThreadId,
              status,
            }),
          ),
        };
      }),
    ),
    McpToolAccess.writesThreads(
      (input) => [input.threadId, input.targetThreadId],
      (input) =>
        Effect.gen(function* () {
          const sourcePoint = input.sourcePoint ?? { type: "latest_stable" as const };
          const { threads, projection } = yield* readThread(input.threadId);
          const commandId = yield* newCommandId();
          if (input.action === "merge_back") {
            const targetThreadId = yield* required(input.targetThreadId, "targetThreadId");
            yield* readThread(targetThreadId);
            const result = yield* threads
              .dispatch({
                type: "thread.merge_back",
                commandId,
                sourceThreadId: projection.thread.id,
                targetThreadId,
                sourcePoint,
                createdBy: "agent",
                creationSource: "mcp",
              })
              .pipe(Effect.mapError(dispatchFailure));
            return { sequence: result.sequence, targetThreadId };
          }
          const targetThreadId = ThreadId.make(`${commandId}:fork`);
          const result = yield* threads
            .dispatch({
              type: "thread.fork",
              commandId,
              sourceThreadId: projection.thread.id,
              targetThreadId,
              sourcePoint,
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.askOnly === true ? { sideChat: true, askOnly: true } : {}),
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.mapError(dispatchFailure));
          return { sequence: result.sequence, targetThreadId };
        }),
    ),
  ),
  t3_thread_configure: McpToolAccess.either(
    (input) => input.modelSelection === undefined && input.effort === undefined,
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const service = yield* ThreadConfigurationService.ThreadConfigurationService;
        return yield* service.configure(yield* McpInvocationContext.McpInvocationContext, input);
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        const service = yield* ThreadConfigurationService.ThreadConfigurationService;
        return yield* service.configure(yield* McpInvocationContext.McpInvocationContext, input);
      }),
    ),
  ),
  t3_thread_move: writesThread((input) =>
    dispatch(input.threadId, (common) => ({
      type: "thread.metadata.update",
      ...common,
      projectId: input.projectId,
    })),
  ),
  t3_pending_request: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        if (input.action === "list") return yield* PendingRequests.list(input.threadId);
        const requestId = yield* required(input.requestId, "requestId");
        return yield* PendingRequests.read(input.threadId, requestId);
      }),
    ),
    writesThread((input) =>
      Effect.flatMap(required(input.requestId, "requestId"), (requestId) =>
        input.action === "dismiss"
          ? PendingRequests.dismiss(input.threadId, requestId)
          : PendingRequests.respond({
              threadId: input.threadId,
              requestId,
              answers: input.answers,
              decision: input.decision,
            }),
      ),
    ),
  ),
  t3_queue: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projection } = yield* readThread(input.threadId, ["runs", "messages"]);
        if (input.action === "list") {
          const runs = queuedRunsInDeliveryOrder(projection);
          const cursor = input.cursor ?? 0;
          const end = cursor + (input.limit ?? 20);
          return {
            items: runs.slice(cursor, end).flatMap((run) => {
              const entry = queueEntry(projection, run.id, 1000);
              return entry === undefined ? [] : [entry];
            }),
            nextCursor: end < runs.length ? end : null,
          };
        }
        const queuedRunId = yield* required(input.queuedRunId, "queuedRunId");
        return (
          queueEntry(projection, queuedRunId, 16000) ??
          (yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The queued message was not found.",
          }))
        );
      }),
    ),
    writesThread((input) =>
      Effect.gen(function* () {
        if (input.action === "resume")
          return yield* dispatch(input.threadId, (common) => ({
            ...common,
            type: "queue.resume",
          }));
        if (input.action === "continue") {
          const { threads, projection } = yield* readThread(input.threadId);
          const result = yield* continueThread(threads, {
            threadId: projection.thread.id,
            commandId: yield* newCommandId(),
            createdBy: "agent",
            creationSource: "mcp",
            modelSelection: input.modelSelection,
          }).pipe(
            Effect.mapError((error) =>
              error._tag === "ThreadContinueNothingToContinueError"
                ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.message })
                : dispatchFailure(error),
            ),
          );
          return { sequence: result.sequence };
        }
        const runId = yield* required(input.queuedRunId, "queuedRunId");
        switch (input.action) {
          case "edit": {
            const text = yield* required(input.text, "text");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.edit",
              runId,
              text,
            }));
          }
          case "reorder": {
            const beforeRunId = yield* required(input.beforeRunId, "beforeRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.reorder",
              runId,
              beforeRunId,
            }));
          }
          case "promote_to_steer": {
            const targetRunId = yield* required(input.targetRunId, "targetRunId");
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-message.promote-to-steer",
              queuedRunId: runId,
              targetRunId,
              ...(input.atBoundary === true ? { atBoundary: true } : {}),
            })).pipe(
              Effect.mapError((error) =>
                error.code === "thread_not_found"
                  ? new OrchestratorMcpFailure({
                      code: error.code,
                      message: `${error.message} On the same environment, copy thread.threadId and thread.activeRunId from t3_thread_read and queuedRunId from t3_queue(list). Pass the IDs unchanged.`,
                    })
                  : error,
              ),
            );
          }
          default:
            return yield* dispatch(input.threadId, (common) => ({
              ...common,
              type: "queued-run.cancel",
              runId,
            }));
        }
      }),
    ),
  ),
  t3_thread_restart: writesThread((input) =>
    Effect.gen(function* () {
      const { projection } = yield* readThread(input.threadId, ["runs", "providerThreads"]);
      const threadId = projection.thread.id;
      ThreadSessionRestarts.requestThreadSessionRestart(threadId);
      const backgroundTasks = projection.providerThreads.reduce(
        (total, providerThread) => total + (providerThread.pendingBackgroundTasks?.length ?? 0),
        0,
      );
      const inventory = ThreadSessionRestarts.readMcpInventory(threadId);
      return {
        threadId,
        appliesAt:
          backgroundTasks > 0
            ? ("after_background_tasks" as const)
            : projection.runs.some((run) => run.status === "running" || run.status === "waiting")
              ? ("after_current_turn" as const)
              : ("next_turn" as const),
        backgroundTasks,
        mcpBefore: inventory === null ? null : inventory.servers,
      };
    }),
  ),
  t3_thread_organize: writesThread((input) =>
    Effect.gen(function* () {
      const { threads, projection, caller } = yield* readThread(input.threadId);
      const common = { commandId: yield* newCommandId(), threadId: projection.thread.id };
      if (input.action === "settle") {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        return yield* threads
          .settleThread({
            ...common,
            byOwnAgent: caller?.id === projection.thread.id,
            byUser: scope.client?.ownerCli === true,
          })
          .pipe(Effect.mapError(dispatchFailure));
      }
      let command: OrchestrationV2Command;
      switch (input.action) {
        case "snooze":
          if (input.snoozedUntil === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "snooze requires snoozedUntil.",
            });
          }
          command = { ...common, type: "thread.snooze", snoozedUntil: input.snoozedUntil };
          break;
        case "unsnooze":
        case "unsettle":
          command = { ...common, type: `thread.${input.action}`, reason: "user" };
          break;
        case "mark_unread":
          command = { ...common, type: "thread.mark-unread" };
          break;
        default:
          command = { ...common, type: `thread.${input.action}` };
      }
      const result = yield* threads.dispatch(command).pipe(Effect.mapError(dispatchFailure));
      return { sequence: result.sequence };
    }),
  ),
});
