import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { makePendingInputQueueRelease } from "./PendingInputQueueRelease.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const codexInstanceId = ProviderInstanceId.make("codex");
const claudeInstanceId = ProviderInstanceId.make("claude");
const codexSelection = { instanceId: codexInstanceId, model: "gpt-5.1-codex" };
const claudeSelection = { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" };

const codexAdapter = {
  instanceId: codexInstanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for queue release tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const claudeAdapter = {
  instanceId: claudeInstanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for queue release tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const makeReleaseLayer = (settings?: Parameters<typeof ServerSettings.layerTest>[0]) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerStores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer,
    ProjectStore.layer,
    CommandReceiptStore.layer,
    EffectOutbox.layer,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provide(layerDatabase));
  const layerEventSink = EventSink.layerFromStores.pipe(
    Layer.provide(Layer.mergeAll(layerStores, layerDatabase)),
  );
  const layerSettings = ServerSettings.layerTest({
    queuedMessagesAnswerPendingInput: true,
    ...settings,
  }).pipe(Layer.orDie);
  return Layer.mergeAll(layerDatabase, layerStores, layerEventSink, layerSettings);
};

const makeOrchestratorLayer = (name: string) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name },
      ProviderAdapterRegistry.layerFromAdapters([codexAdapter, claudeAdapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
};

const seedLivePendingInput = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly activeRunId: RunId;
  readonly activeStatus: "starting" | "running" | "waiting";
  readonly activeProviderInstanceId: ProviderInstanceId;
  readonly queuedRunId: RunId;
  readonly queuedProviderInstanceId: ProviderInstanceId;
  readonly requestId: RuntimeRequestId;
  readonly now: DateTime.Utc;
}): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const activeNodeId = NodeId.make(`node:${input.activeRunId}`);
  const activeAttemptId = RunAttemptId.make(`attempt:${input.activeRunId}`);
  const activeProviderThreadId = ProviderThreadId.make(`provider-thread:${input.activeRunId}`);
  const queuedNodeId = NodeId.make(`node:${input.queuedRunId}`);
  const queuedAttemptId = RunAttemptId.make(`attempt:${input.queuedRunId}`);
  const queuedProviderThreadId = ProviderThreadId.make(`provider-thread:${input.queuedRunId}`);
  const queuedMessageId = MessageId.make(`message:${input.queuedRunId}`);
  const activeModelSelection =
    input.activeProviderInstanceId === claudeInstanceId ? claudeSelection : codexSelection;
  const queuedModelSelection =
    input.queuedProviderInstanceId === claudeInstanceId ? claudeSelection : codexSelection;

  return [
    {
      id: EventId.make(`event:thread:${input.threadId}`),
      type: "thread.created",
      threadId: input.threadId,
      occurredAt: input.now,
      payload: {
        id: input.threadId,
        projectId: input.projectId,
        title: "Pending input release test",
        providerInstanceId: input.activeProviderInstanceId,
        modelSelection: activeModelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        createdAt: input.now,
        updatedAt: input.now,
        archivedAt: null,
        deletedAt: null,
        createdBy: "user",
        creationSource: "web",
        lineage: {
          parentThreadId: null,
          rootThreadId: input.threadId,
          relationshipToParent: null,
        },
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        forkedFrom: null,
      },
    },
    {
      id: EventId.make(`event:run:${input.activeRunId}`),
      type: "run.created",
      threadId: input.threadId,
      runId: input.activeRunId,
      providerInstanceId: input.activeProviderInstanceId,
      occurredAt: input.now,
      payload: {
        id: input.activeRunId,
        threadId: input.threadId,
        ordinal: 1,
        providerInstanceId: input.activeProviderInstanceId,
        modelSelection: activeModelSelection,
        providerThreadId: activeProviderThreadId,
        userMessageId: MessageId.make(`message:${input.activeRunId}`),
        rootNodeId: activeNodeId,
        activeAttemptId,
        status: input.activeStatus,
        requestedAt: input.now,
        startedAt: input.now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
    {
      id: EventId.make(`event:node:${activeNodeId}`),
      type: "node.updated",
      threadId: input.threadId,
      runId: input.activeRunId,
      nodeId: activeNodeId,
      providerInstanceId: input.activeProviderInstanceId,
      occurredAt: input.now,
      payload: {
        id: activeNodeId,
        threadId: input.threadId,
        runId: input.activeRunId,
        parentNodeId: null,
        rootNodeId: activeNodeId,
        kind: "root_turn",
        countsForRun: true,
        providerThreadId: activeProviderThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        status: "running",
        startedAt: input.now,
        completedAt: null,
      },
    },
    {
      id: EventId.make(`event:msg:${queuedMessageId}`),
      type: "message.updated",
      threadId: input.threadId,
      runId: input.queuedRunId,
      occurredAt: input.now,
      payload: {
        id: queuedMessageId,
        threadId: input.threadId,
        runId: input.queuedRunId,
        nodeId: queuedNodeId,
        role: "user",
        text: "Switch model and handle this next",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: input.now,
        updatedAt: input.now,
      },
    },
    {
      id: EventId.make(`event:run:${input.queuedRunId}`),
      type: "run.created",
      threadId: input.threadId,
      runId: input.queuedRunId,
      providerInstanceId: input.queuedProviderInstanceId,
      occurredAt: input.now,
      payload: {
        id: input.queuedRunId,
        threadId: input.threadId,
        ordinal: 2,
        providerInstanceId: input.queuedProviderInstanceId,
        modelSelection: queuedModelSelection,
        providerThreadId: queuedProviderThreadId,
        userMessageId: queuedMessageId,
        rootNodeId: queuedNodeId,
        activeAttemptId: queuedAttemptId,
        status: "queued",
        queuePosition: 1,
        requestedAt: input.now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
    {
      id: EventId.make(`event:request:${input.requestId}`),
      type: "runtime-request.updated",
      threadId: input.threadId,
      runId: input.activeRunId,
      nodeId: activeNodeId,
      providerInstanceId: input.activeProviderInstanceId,
      occurredAt: input.now,
      payload: {
        id: input.requestId,
        nodeId: activeNodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make("session:live-input"),
        },
        createdAt: input.now,
        resolvedAt: null,
      },
    },
    {
      id: EventId.make(`event:item:${input.requestId}`),
      type: "turn-item.updated",
      threadId: input.threadId,
      runId: input.activeRunId,
      nodeId: activeNodeId,
      providerInstanceId: input.activeProviderInstanceId,
      occurredAt: input.now,
      payload: {
        id: TurnItemId.make(`item:${input.requestId}`),
        threadId: input.threadId,
        runId: input.activeRunId,
        nodeId: activeNodeId,
        providerThreadId: activeProviderThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "waiting",
        title: null,
        startedAt: input.now,
        completedAt: null,
        updatedAt: input.now,
        type: "user_input_request",
        requestId: input.requestId,
        questions: [
          {
            id: "q1",
            header: "Choice",
            question: "Which path?",
            options: [{ label: "A", description: "Option A" }],
          },
        ],
      },
    },
  ];
};

it.effect(
  "releases pending live user input for cross-provider queued runs and checks the queued provider's enabled state",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const release = yield* makePendingInputQueueRelease();
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:cross-provider-release");
      const projectId = ProjectId.make("project:cross-provider-release");
      const requestId = RuntimeRequestId.make("req:cross-provider-release");

      for (const event of seedLivePendingInput({
        threadId,
        projectId,
        activeRunId: RunId.make("run:active-codex"),
        activeStatus: "running",
        activeProviderInstanceId: codexInstanceId,
        queuedRunId: RunId.make("run:queued-claude"),
        queuedProviderInstanceId: claudeInstanceId,
        requestId,
        now,
      })) {
        yield* projections.apply(event);
      }

      const candidateCommand: OrchestrationV2ServerCommand = {
        type: "runtime-request.respond",
        commandId: CommandId.make(`command:pending-input-queue-release:${requestId}`),
        threadId,
        requestId,
        answers: { q1: "notice" },
      };

      assert.isTrue(yield* release.isDue(candidateCommand));

      // Disabling the active run's provider must not block a queued run targeting an enabled provider.
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: {
            providerInstances: {
              [codexInstanceId]: { enabled: false },
              [claudeInstanceId]: { enabled: true },
            },
          },
        },
      });
      assert.isTrue(yield* release.isDue(candidateCommand));

      // Disabling the next queued run's provider must hold back release.
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: {
            providerInstances: {
              [codexInstanceId]: { enabled: true },
              [claudeInstanceId]: { enabled: false },
            },
          },
        },
      });
      assert.isFalse(yield* release.isDue(candidateCommand));
    }).pipe(Effect.provide(makeReleaseLayer())),
);

it.effect(
  "watches active run transitions from starting to running so early pending user inputs still release",
  () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const release = yield* makePendingInputQueueRelease();
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:starting-to-running-release");
      const projectId = ProjectId.make("project:starting-to-running-release");
      const activeRunId = RunId.make("run:starting-active");
      const requestId = RuntimeRequestId.make("req:starting-to-running");
      const dispatched = yield* Deferred.make<OrchestrationV2ServerCommand>();

      yield* release.watch((command) => Deferred.succeed(dispatched, command).pipe(Effect.asVoid));

      const initialEvents = seedLivePendingInput({
        threadId,
        projectId,
        activeRunId,
        activeStatus: "starting",
        activeProviderInstanceId: codexInstanceId,
        queuedRunId: RunId.make("run:queued-while-starting"),
        queuedProviderInstanceId: codexInstanceId,
        requestId,
        now,
      });
      yield* eventSink.write({ events: initialEvents });

      // Transition the active run from "starting" to "running" after the question and queued run exist.
      const activeRunCreated = initialEvents.find(
        (event): event is Extract<OrchestrationV2DomainEvent, { readonly type: "run.created" }> =>
          event.type === "run.created" && event.payload.id === activeRunId,
      )!;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:run:active-running"),
            type: "run.updated",
            threadId,
            runId: activeRunId,
            providerInstanceId: codexInstanceId,
            occurredAt: now,
            payload: {
              ...activeRunCreated.payload,
              status: "running",
            },
          },
        ],
      });

      const command = yield* Deferred.await(dispatched);
      assert.equal(command.type, "runtime-request.respond");
      if (command.type === "runtime-request.respond") {
        assert.equal(command.requestId, requestId);
        assert.equal(
          command.commandId,
          CommandId.make(`command:pending-input-queue-release:${requestId}`),
        );
      }
    }).pipe(Effect.provide(makeReleaseLayer())),
);

it.effect(
  "answering a message-mode user input on an idle thread with an unheld queued run drains the queue",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:respond-drains-idle-queue");
      const requestId = RuntimeRequestId.make("req:message-mode-idle-queue");

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:respond-drains-idle-queue"),
        threadId,
        projectId: ProjectId.make("project:respond-drains-idle-queue"),
        title: "Idle queue drain",
        modelSelection: codexSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const queuedRunId = RunId.make("run:existing-unheld-queued");
      const queuedProviderThreadId = ProviderThreadId.make("provider-thread:existing-unheld");
      const queuedMessageId = MessageId.make("message:existing-unheld-queued");
      const queuedNodeId = NodeId.make("node:existing-unheld-queued");
      const queuedAttemptId = RunAttemptId.make("attempt:existing-unheld-queued");
      const requestNodeId = NodeId.make("node:message-mode-request");

      for (const event of [
        {
          id: EventId.make("event:pt:existing-unheld"),
          type: "provider-thread.updated" as const,
          threadId,
          providerInstanceId: codexInstanceId,
          occurredAt: now,
          payload: {
            id: queuedProviderThreadId,
            driver: codexAdapter.driver,
            providerInstanceId: codexInstanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "not_loaded" as const,
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:msg:existing-unheld"),
          type: "message.updated" as const,
          threadId,
          runId: queuedRunId,
          occurredAt: now,
          payload: {
            id: queuedMessageId,
            threadId,
            runId: queuedRunId,
            nodeId: queuedNodeId,
            role: "user" as const,
            text: "Queued before answering",
            attachments: [],
            streaming: false,
            createdBy: "user" as const,
            creationSource: "web" as const,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:run:existing-unheld"),
          type: "run.created" as const,
          threadId,
          runId: queuedRunId,
          providerInstanceId: codexInstanceId,
          occurredAt: now,
          payload: {
            id: queuedRunId,
            threadId,
            ordinal: 1,
            providerInstanceId: codexInstanceId,
            modelSelection: codexSelection,
            providerThreadId: queuedProviderThreadId,
            userMessageId: queuedMessageId,
            rootNodeId: queuedNodeId,
            activeAttemptId: queuedAttemptId,
            status: "queued" as const,
            queuePosition: 1,
            requestedAt: now,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make("event:attempt:existing-unheld"),
          type: "run-attempt.created" as const,
          threadId,
          runId: queuedRunId,
          providerInstanceId: codexInstanceId,
          occurredAt: now,
          payload: {
            id: queuedAttemptId,
            runId: queuedRunId,
            attemptOrdinal: 1,
            rootNodeId: queuedNodeId,
            providerInstanceId: codexInstanceId,
            providerThreadId: queuedProviderThreadId,
            providerTurnId: null,
            reason: "initial" as const,
            status: "pending" as const,
            startedAt: null,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:node:existing-unheld"),
          type: "node.updated" as const,
          threadId,
          runId: queuedRunId,
          nodeId: queuedNodeId,
          providerInstanceId: codexInstanceId,
          occurredAt: now,
          payload: {
            id: queuedNodeId,
            threadId,
            runId: queuedRunId,
            parentNodeId: null,
            rootNodeId: queuedNodeId,
            kind: "root_turn" as const,
            countsForRun: true,
            providerThreadId: queuedProviderThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            status: "pending" as const,
            startedAt: null,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:req:message-mode"),
          type: "runtime-request.updated" as const,
          threadId,
          nodeId: requestNodeId,
          providerInstanceId: codexInstanceId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId: requestNodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input" as const,
            status: "pending" as const,
            responseCapability: { type: "message" as const },
            createdAt: now,
            resolvedAt: null,
          },
        },
        {
          id: EventId.make("event:item:message-mode"),
          type: "turn-item.updated" as const,
          threadId,
          nodeId: requestNodeId,
          providerInstanceId: codexInstanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:message-mode-idle-queue"),
            threadId,
            runId: null,
            nodeId: requestNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "waiting" as const,
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "user_input_request" as const,
            requestId,
            questions: [
              {
                id: "q1",
                header: "Confirm",
                question: "Proceed?",
                options: [{ label: "Yes", description: "Proceed" }],
              },
            ],
          },
        },
      ]) {
        yield* projections.apply(event);
      }

      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond:message-mode-idle-queue"),
        threadId,
        requestId,
        answers: { q1: "Yes" },
      });

      const projection = yield* projections.getThreadProjection(threadId);
      const startedRun = projection.runs.find((run) => run.id === queuedRunId);
      const answerRun = projection.runs.find(
        (run) => run.userMessageId === MessageId.make(`async-answer:${requestId}`),
      );
      assert.equal(startedRun?.status, "starting");
      assert.equal(answerRun?.status, "queued");
      assert.notEqual(answerRun?.queueHeld, true);
    }).pipe(Effect.provide(makeOrchestratorLayer("respond-drains-idle-queue"))),
);

it.effect(
  "answering a message-mode user input skips inherited stop hold and starts the answer while keeping older runs held",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:respond-skips-stop-hold");
      const requestId = RuntimeRequestId.make("req:message-mode-stop-hold");

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:respond-skips-stop-hold"),
        threadId,
        projectId: ProjectId.make("project:respond-skips-stop-hold"),
        title: "Skip inherited stop hold",
        modelSelection: codexSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const heldRunId = RunId.make("run:older-stopped-held");
      const heldProviderThreadId = ProviderThreadId.make("provider-thread:older-stopped-held");
      const heldMessageId = MessageId.make("message:older-stopped-held");
      const heldNodeId = NodeId.make("node:older-stopped-held");
      const heldAttemptId = RunAttemptId.make("attempt:older-stopped-held");
      const requestNodeId = NodeId.make("node:message-mode-stop-hold");

      for (const event of [
        {
          id: EventId.make("event:pt:older-stopped"),
          type: "provider-thread.updated" as const,
          threadId,
          providerInstanceId: codexInstanceId,
          occurredAt: now,
          payload: {
            id: heldProviderThreadId,
            driver: codexAdapter.driver,
            providerInstanceId: codexInstanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "not_loaded" as const,
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:msg:older-stopped"),
          type: "message.updated" as const,
          threadId,
          runId: heldRunId,
          occurredAt: now,
          payload: {
            id: heldMessageId,
            threadId,
            runId: heldRunId,
            nodeId: heldNodeId,
            role: "user" as const,
            text: "Older held message",
            attachments: [],
            streaming: false,
            createdBy: "user" as const,
            creationSource: "web" as const,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:run:older-stopped"),
          type: "run.created" as const,
          threadId,
          runId: heldRunId,
          providerInstanceId: codexInstanceId,
          occurredAt: now,
          payload: {
            id: heldRunId,
            threadId,
            ordinal: 1,
            providerInstanceId: codexInstanceId,
            modelSelection: codexSelection,
            providerThreadId: heldProviderThreadId,
            userMessageId: heldMessageId,
            rootNodeId: heldNodeId,
            activeAttemptId: heldAttemptId,
            status: "queued" as const,
            queueHeld: true,
            queueHoldReason: "stop" as const,
            queueHeldAt: now,
            queuePosition: 1,
            requestedAt: now,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          id: EventId.make("event:req:stop-hold"),
          type: "runtime-request.updated" as const,
          threadId,
          nodeId: requestNodeId,
          providerInstanceId: codexInstanceId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId: requestNodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input" as const,
            status: "pending" as const,
            responseCapability: { type: "message" as const },
            createdAt: now,
            resolvedAt: null,
          },
        },
        {
          id: EventId.make("event:item:stop-hold"),
          type: "turn-item.updated" as const,
          threadId,
          nodeId: requestNodeId,
          providerInstanceId: codexInstanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:message-mode-stop-hold"),
            threadId,
            runId: null,
            nodeId: requestNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "waiting" as const,
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "user_input_request" as const,
            requestId,
            questions: [
              {
                id: "q1",
                header: "Choice",
                question: "Continue?",
                options: [{ label: "Yes", description: "Continue" }],
              },
            ],
          },
        },
      ]) {
        yield* projections.apply(event);
      }

      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond:message-mode-stop-hold"),
        threadId,
        requestId,
        answers: { q1: "Yes" },
      });

      const projection = yield* projections.getThreadProjection(threadId);
      const heldRun = projection.runs.find((run) => run.id === heldRunId);
      const answerRun = projection.runs.find(
        (run) => run.userMessageId === MessageId.make(`async-answer:${requestId}`),
      );
      assert.equal(heldRun?.status, "queued");
      assert.equal(heldRun?.queueHeld, true);
      assert.equal(answerRun?.status, "starting");
      assert.notEqual(answerRun?.queueHeld, true);
    }).pipe(Effect.provide(makeOrchestratorLayer("respond-skips-stop-hold"))),
);

it.effect(
  "dismissing a restart-continuation user input starts waiting queued runs, while answering defers to restart-reapproval",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;

      const setupRestartBlockedThread = (suffix: string) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(`thread:restart-input:${suffix}`);
          const requestId = RuntimeRequestId.make(`req:restart-input:${suffix}`);
          const queuedRunId = RunId.make(`run:restart-queued:${suffix}`);
          const queuedProviderThreadId = ProviderThreadId.make(`pt:restart-queued:${suffix}`);
          const queuedMessageId = MessageId.make(`msg:restart-queued:${suffix}`);
          const queuedNodeId = NodeId.make(`node:restart-queued:${suffix}`);
          const queuedAttemptId = RunAttemptId.make(`attempt:restart-queued:${suffix}`);
          const requestNodeId = NodeId.make(`node:restart-req:${suffix}`);

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:restart:${suffix}`),
            threadId,
            projectId: ProjectId.make(`project:restart:${suffix}`),
            title: `Restart ${suffix}`,
            modelSelection: codexSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });

          for (const event of [
            {
              id: EventId.make(`event:pt:${suffix}`),
              type: "provider-thread.updated" as const,
              threadId,
              providerInstanceId: codexInstanceId,
              occurredAt: now,
              payload: {
                id: queuedProviderThreadId,
                driver: codexAdapter.driver,
                providerInstanceId: codexInstanceId,
                providerSessionId: null,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "not_loaded" as const,
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make(`event:msg:${suffix}`),
              type: "message.updated" as const,
              threadId,
              runId: queuedRunId,
              occurredAt: now,
              payload: {
                id: queuedMessageId,
                threadId,
                runId: queuedRunId,
                nodeId: queuedNodeId,
                role: "user" as const,
                text: "Queued behind restart reapproval",
                attachments: [],
                streaming: false,
                createdBy: "user" as const,
                creationSource: "web" as const,
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make(`event:run:${suffix}`),
              type: "run.created" as const,
              threadId,
              runId: queuedRunId,
              providerInstanceId: codexInstanceId,
              occurredAt: now,
              payload: {
                id: queuedRunId,
                threadId,
                ordinal: 2,
                providerInstanceId: codexInstanceId,
                modelSelection: codexSelection,
                providerThreadId: queuedProviderThreadId,
                userMessageId: queuedMessageId,
                rootNodeId: queuedNodeId,
                activeAttemptId: queuedAttemptId,
                status: "queued" as const,
                queuePosition: 1,
                requestedAt: now,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
            {
              id: EventId.make(`event:attempt:${suffix}`),
              type: "run-attempt.created" as const,
              threadId,
              runId: queuedRunId,
              providerInstanceId: codexInstanceId,
              occurredAt: now,
              payload: {
                id: queuedAttemptId,
                runId: queuedRunId,
                attemptOrdinal: 1,
                rootNodeId: queuedNodeId,
                providerInstanceId: codexInstanceId,
                providerThreadId: queuedProviderThreadId,
                providerTurnId: null,
                reason: "initial" as const,
                status: "pending" as const,
                startedAt: null,
                completedAt: null,
              },
            },
            {
              id: EventId.make(`event:node:${suffix}`),
              type: "node.updated" as const,
              threadId,
              runId: queuedRunId,
              nodeId: queuedNodeId,
              providerInstanceId: codexInstanceId,
              occurredAt: now,
              payload: {
                id: queuedNodeId,
                threadId,
                runId: queuedRunId,
                parentNodeId: null,
                rootNodeId: queuedNodeId,
                kind: "root_turn" as const,
                countsForRun: true,
                providerThreadId: queuedProviderThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: null,
                checkpointScopeId: null,
                status: "pending" as const,
                startedAt: null,
                completedAt: null,
              },
            },
            {
              id: EventId.make(`event:req:${suffix}`),
              type: "runtime-request.updated" as const,
              threadId,
              nodeId: requestNodeId,
              providerInstanceId: codexInstanceId,
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId: requestNodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input" as const,
                status: "pending" as const,
                responseCapability: { type: "message" as const },
                restartContinuationRunIds: [RunId.make(`run:paused:${suffix}`)],
                createdAt: now,
                resolvedAt: null,
              },
            },
            {
              id: EventId.make(`event:item:${suffix}`),
              type: "turn-item.updated" as const,
              threadId,
              nodeId: requestNodeId,
              providerInstanceId: codexInstanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`item:restart:${suffix}`),
                threadId,
                runId: null,
                nodeId: requestNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "waiting" as const,
                title: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                type: "user_input_request" as const,
                requestId,
                questions: [
                  {
                    id: "q1",
                    header: "Restart",
                    question: "Resume previous work?",
                    options: [{ label: "Resume", description: "Resume" }],
                  },
                ],
              },
            },
          ]) {
            yield* projections.apply(event);
          }

          return { threadId, requestId, queuedRunId };
        });

      const dismissed = yield* setupRestartBlockedThread("dismiss");
      yield* orchestrator.dispatch({
        type: "thread.user-input.dismiss",
        commandId: CommandId.make("dismiss:restart-input"),
        threadId: dismissed.threadId,
        requestId: dismissed.requestId,
      });
      assert.equal(
        (yield* projections.getThreadProjection(dismissed.threadId)).runs.find(
          (run) => run.id === dismissed.queuedRunId,
        )?.status,
        "starting",
      );

      const answered = yield* setupRestartBlockedThread("answer");
      const answerCommandId = CommandId.make("answer:restart-input");
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: answerCommandId,
        threadId: answered.threadId,
        requestId: answered.requestId,
        answers: { q1: "Resume" },
      });
      assert.equal(
        (yield* projections.getThreadProjection(answered.threadId)).runs.find(
          (run) => run.id === answered.queuedRunId,
        )?.status,
        "queued",
      );
      assert.isTrue(
        (yield* outbox.listByCommandId(answerCommandId)).some(
          (effect) => effect.request.type === "provider-runtime.restart-reapproval",
        ),
      );
    }).pipe(Effect.provide(makeOrchestratorLayer("restart-continuation-queue"))),
);
