import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  OrchestratorMcpFailure,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

it.effect("dispatches Neon workers to the available Astra catalog here and on a peer", () => {
  const local = EnvironmentId.make("local");
  const remote = EnvironmentId.make("remote");
  const gemini = ProviderInstanceId.make("gemini");
  const codex = ProviderInstanceId.make("codex");
  const astra = "gpt-6.3-astra";
  const caller = {
    ...liveThreadShell(ThreadId.make("thread:neon")),
    providerInstanceId: gemini,
    modelSelection: {
      instanceId: gemini,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "high" }],
    },
  };
  const scope: McpThreadInvocationScope = {
    environmentId: local,
    requestNamespace: "provider:neon",
    thread: { threadId: caller.id, providerSessionId: "provider:neon", providerInstanceId: gemini },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
    client: undefined,
  };
  const dispatched: ModelSelection[] = [];
  const launches: unknown[] = [];
  const deps = Layer.mergeAll(
    NodeServices.layer,
    ServerSettings.layerTest(),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(caller),
      getThreadRecords: () =>
        Effect.succeed({
          ...idleThreadProjection(caller),
          runs: [
            {
              id: RunId.make("run:neon"),
              threadId: caller.id,
              ordinal: 1,
              providerInstanceId: gemini,
              modelSelection: caller.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("message:neon"),
              rootNodeId: NodeId.make("node:neon"),
              activeAttemptId: null,
              status: "running" as const,
              requestedAt: caller.createdAt,
              startedAt: caller.createdAt,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
        }),
      hasReceipt: () => Effect.succeed(false),
      isProviderInstanceEnabledForProject: () => Effect.succeed(true),
      dispatch: (command) => {
        if (command.type !== "delegated_task.request") return Effect.die("unexpected command");
        dispatched.push(command.modelSelection);
        return Effect.fail(
          new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
            projectId: caller.projectId,
            instanceId: command.modelSelection.instanceId,
          }),
        );
      },
    }),
    ProviderRegistryMock.layer(
      [
        { instanceId: codex, driver: "codex", model: astra },
        { instanceId: gemini, driver: "antigravity", model: caller.modelSelection.model },
      ].map(({ instanceId, driver, model }) => ({
        instanceId,
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        version: "test",
        status: "ready" as const,
        auth: { status: "authenticated" as const },
        checkedAt: "2026-06-17T00:00:00.000Z",
        models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      })),
    ),
    Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
      list: () => Effect.succeed([codex, gemini]),
    }),
    Layer.mock(ServerEnvironment.ServerEnvironment)({ getEnvironmentId: Effect.succeed(local) }),
    Layer.mock(PeerLinks.PeerLinks)({ enabled: Effect.succeed(true) }),
    Layer.mock(PeerMcpClient.PeerMcpClient)({
      call: ({ environmentId, tool, arguments: args, success }) => {
        expect(environmentId).toBe(remote);
        if (tool === "orchestrator_capabilities") {
          expect(args).toEqual({ search: astra });
          return Schema.decodeEffect(success)({
            parentThreadId: null,
            inheritedProviderInstanceId: null,
            inheritedModel: null,
            runtimeMode: "auto",
            interactionMode: "default",
            providers: [
              {
                providerInstanceId: codex,
                driverKind: "codex",
                displayName: null,
                models: [{ id: astra }],
                canRunChildTask: true,
                canRunCrossProviderChildTask: true,
                constraints: [],
              },
            ],
            features: {
              appOwnedSubagents: true,
              asyncPolling: true,
              cancellation: true,
              batchThreadCreation: true,
              threadManagement: true,
              incrementalThreadRead: true,
              scheduledTasks: true,
              maxBatchThreads: 20,
            },
          }).pipe(Effect.orDie);
        }
        expect(tool).toBe("t3_thread_launch");
        launches.push(args.modelSelection);
        return Effect.fail(
          new OrchestratorMcpFailure({
            code: "provider_unavailable",
            message: "stop before launch",
          }),
        );
      },
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
    Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(ProjectService.ProjectService)({}),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
    Layer.mock(SecretRequests.SecretRequests)({}),
  );
  return Effect.gen(function* () {
    const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
    yield* Effect.flip(mcp.delegateTask(scope, { task: "Implement", role: "implementation" }));
    const supervisor = {
      providerInstanceId: gemini,
      driverKind: ProviderDriverKind.make("antigravity"),
      model: caller.modelSelection.model,
      options: [{ id: "thought_level", value: "medium" }],
    };
    yield* Effect.flip(
      mcp.delegateTask(scope, { task: "Coordinate", taskClass: "supervisor", target: supervisor }),
    );
    yield* Effect.flip(
      mcp.delegateTask(scope, { task: "Prepare visuals", taskClass: "visual_docs_ui" }),
    );
    yield* Effect.flip(
      mcp.delegateTask(scope, {
        task: "Design",
        role: "design",
        target: { environmentId: remote, projectId: caller.projectId },
      }),
    );
    expect(dispatched).toEqual([
      { instanceId: codex, model: astra, options: [{ id: "reasoningEffort", value: "high" }] },
      { instanceId: gemini, model: supervisor.model, options: supervisor.options },
      { instanceId: codex, model: astra, options: [{ id: "reasoningEffort", value: "medium" }] },
    ]);
    expect(launches).toEqual([
      { instanceId: codex, model: astra, options: [{ id: "reasoningEffort", value: "medium" }] },
    ]);
  }).pipe(
    Effect.provide(
      OrchestratorMcpService.layer.pipe(
        Layer.provide(RemoteDelegation.layer),
        Layer.provide(PeerForwarding.layer),
        Layer.provide(deps),
      ),
    ),
  );
});
