import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RunFallback,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { readAgentMainThreads } from "../agents/AgentHomeFiles.ts";
import * as ServerConfig from "../config.ts";
import { probePoolHeadroom } from "../provider/poolHeadroom.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { ExhaustedProvider, FallbackStep } from "./ModelFallbackChain.ts";
import { runDidWork } from "./ProviderOutage.ts";
import {
  allowedInstance,
  fallbackSeries,
  planFailover,
  quotaFailoverState,
  type RunOutage,
} from "./QuotaFailover.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import {
  exhaustedMessageId,
  fallbackMessageId,
  RUN_LOCAL_MODEL_MESSAGE_PREFIX,
} from "./runLocalModelSelection.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const HANDLED_LIMIT = 2_000;

const outageReason = (from: FallbackStep, outage: RunOutage) =>
  `${from.label} ${
    outage.reason === "outage"
      ? "was down"
      : outage.reason === "disconnect"
        ? "dropped its stream"
        : "was out of quota"
  }`;

const replayNote = (outage: RunOutage, didWork: boolean) =>
  didWork
    ? ` It stopped partway, so some steps may already be done: check before repeating any, and reuse the same clientRequestId for any send or delegation you repeat.`
    : outage.reason === "disconnect"
      ? " Retried once."
      : "";

const exhaustedNotice = (providers: ReadonlyArray<ExhaustedProvider>) =>
  `No model is free for this turn, so it stopped. ${providers
    .map(
      (provider) =>
        `${provider.label}: ${provider.resetsAt === undefined ? "reset time unknown" : `resets ${provider.resetsAt}`}.`,
    )
    .join(" ")}`;

const isFinished = (
  event: OrchestrationV2DomainEvent,
): event is Extract<OrchestrationV2DomainEvent, { type: "run.updated" }> =>
  event.type === "run.updated" &&
  (event.payload.status === "completed" || event.payload.status === "failed") &&
  event.payload.completedAt !== null;

const makeHandler = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const instances = yield* Effect.serviceOption(ProviderInstanceRegistry);
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const { stateDir } = yield* ServerConfig.ServerConfig;
  quotaFailoverState.init(stateDir, () => readAgentMainThreads());
  const handled = new Set<string>();

  const readSettings = Option.match(serverSettings, {
    onNone: () => Effect.undefined,
    onSome: (service) => service.getSettings.pipe(Effect.orElseSucceed(() => undefined)),
  });

  const configuredInstances = Option.match(instances, {
    onNone: () => Effect.undefined,
    onSome: (registry) =>
      registry.listInstances.pipe(
        Effect.map((list) => new Set<string>(list.map((instance) => instance.instanceId))),
      ),
  });

  const allowedInstances = Effect.fn("UsageLimitFallbackWorker.allowedInstances")(function* (
    projectId: string,
  ) {
    return allowedInstance(yield* configuredInstances, yield* readSettings, projectId);
  });

  return Effect.fn("UsageLimitFallbackWorker.handle")(function* (run: OrchestrationV2Run) {
    if (handled.has(run.id)) return;
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const records = yield* projections.getThreadRecords(
      run.threadId,
      ["turnItems", "messages", "runs"],
      { turnItemRunIds: [run.id], messageIds: [run.userMessageId] },
    );
    const runs = records.runs;
    const series = fallbackSeries(run, runs);
    const turnItems =
      series.length === 0
        ? records.turnItems
        : [
            ...records.turnItems,
            ...(yield* projections.getThreadRecords(run.threadId, ["turnItems"], {
              turnItemRunIds: series.map((earlier) => earlier.id),
            })).turnItems,
          ];
    const original = records.messages.find((message) => message.id === run.userMessageId);
    const input = {
      run,
      thread: records.thread,
      runs,
      message: original,
      turnItems,
      allowed: yield* allowedInstances(records.thread.projectId),
      now: nowMs,
    };
    const plan = planFailover(input);
    if (plan === undefined) {
      if (run.status === "completed" && run.startedAt !== null) {
        quotaFailoverState.succeeded(
          run.modelSelection.instanceId,
          DateTime.toEpochMillis(run.startedAt),
        );
      }
      return;
    }
    const { outage, decision } = plan;
    if (outage.reason !== "disconnect") {
      quotaFailoverState.record(run.modelSelection.instanceId, outage.resetsAt, nowMs);
    }
    // A delegated result held for a resend that will not come is delivered as it stands.
    const release = Effect.suspend(() => {
      quotaFailoverState.abandon(run.id);
      return orchestrator.deliverRunOutcome(run.threadId, run.id);
    });
    if (original === undefined || decision === undefined || decision.type === "none") {
      return yield* release;
    }
    handled.add(run.id);
    if (handled.size > HANDLED_LIMIT) handled.delete(handled.values().next().value!);
    if (decision.type === "exhausted") {
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`quota-exhausted-note:${run.id}`),
          messageId: MessageId.make(exhaustedMessageId(run.id)),
          threadId: run.threadId,
          text: exhaustedNotice(decision.providers),
          attachments: [],
          dispatchMode: { type: "note" },
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(Effect.ensuring(release));
      yield* Effect.logWarning("orchestration-v2.quota-fallback.exhausted", {
        threadId: run.threadId,
        runId: run.id,
        providers: decision.providers,
      });
      return;
    }
    // Headroom only picks among the steps; the delivery deferral counted on a resend.
    const probed = planFailover({ ...input, headroom: yield* probePoolHeadroom })?.decision;
    const { from, to } = probed?.type === "fallback" ? probed : decision;
    const reason = outageReason(from, outage);
    const fallback: OrchestrationV2RunFallback = {
      fromProvider: run.modelSelection.instanceId,
      fromModel: run.modelSelection.model,
      toProvider: to.modelSelection.instanceId,
      toModel: to.modelSelection.model,
      reasonKind: outage.reason,
      reason,
      resetsAt: outage.resetsAt ?? null,
      at: DateTime.formatIso(now),
    };
    const isRetry = original.id.startsWith(RUN_LOCAL_MODEL_MESSAGE_PREFIX);
    const text = isRetry ? original.text.slice(original.text.indexOf("\n\n") + 2) : original.text;
    const didWork = runDidWork(run.id, turnItems);
    const busy = runs.some(
      (other) =>
        other.id !== run.id &&
        (other.status === "preparing" ||
          other.status === "starting" ||
          other.status === "running" ||
          other.status === "waiting"),
    );
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`quota-fallback-resend:${run.id}`),
        messageId: MessageId.make(fallbackMessageId(run.id)),
        threadId: run.threadId,
        text: `Ran on ${to.label}: ${reason}.${replayNote(outage, didWork)}\n\n${text}`,
        attachments: original.attachments,
        ...(original.context === undefined ? {} : { context: original.context }),
        ...(original.senderThreadId === undefined
          ? {}
          : { senderThreadId: original.senderThreadId }),
        modelSelection: to.modelSelection,
        fallback,
        dispatchMode: busy ? { type: "queue_after_active" } : { type: "start_immediately" },
        createdBy: original.createdBy,
        creationSource: "server",
      })
      .pipe(Effect.onError(() => release));
    if (runs.some((other) => other.status === "queued" && other.queueHeld === true)) {
      // Held messages go in on the fallback: the queue start reroutes them while the seat is out.
      yield* threads.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`quota-fallback-resume:${run.id}`),
        threadId: run.threadId,
      });
    }
    yield* Effect.logInfo("orchestration-v2.quota-fallback.resent", {
      threadId: run.threadId,
      runId: run.id,
      from: from.label,
      to: to.label,
      reason,
    });
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const handle = yield* makeHandler;
    yield* forkParked(
      Effect.sync(() => quotaFailoverState.watch()).pipe(
        Effect.andThen(
          Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
            isFinished(event)
              ? handle(event.payload).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("orchestration-v2.quota-fallback.failed", {
                      runId: event.payload.id,
                      cause,
                    }),
                  ),
                )
              : Effect.void,
          ),
        ),
      ),
    );
  }),
);
