import {
  CommandId,
  isDelegatedAppThread,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RunFallback,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { readAgentMainThreads } from "../agents/AgentHomeFiles.ts";
import * as ServerConfig from "../config.ts";
import { poolFailureDetail, poolResetAt } from "../provider/poolExhaustion.ts";
import { probePoolHeadroom } from "../provider/poolHeadroom.ts";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { ExhaustedProvider, FallbackStep } from "./ModelFallbackChain.ts";
import { quotaNoticeReply, runDidWork, runDisconnected } from "./ProviderOutage.ts";
import {
  decideFailover,
  instanceEnabled,
  isPersonChat,
  quotaFailoverState,
} from "./QuotaFailover.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { fallbackMessageId, RUN_LOCAL_MODEL_MESSAGE_PREFIX } from "./runLocalModelSelection.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const OVERLOADED = /^api_error_5(03|29)$|overloaded/i;
const HANDLED_LIMIT = 2_000;

type Items = OrchestrationV2ThreadProjection["turnItems"];

interface Outage {
  readonly reason: OrchestrationV2RunFallback["reasonKind"];
  readonly resetsAt?: string | undefined;
}

function runOutage(runId: OrchestrationV2Run["id"], items: Items, nowMs: number): Outage | null {
  const own = items.filter((item) => item.runId === runId);
  for (const item of own) {
    if (item.type !== "error" || item.retry !== undefined) continue;
    const { failure } = item;
    const resetsAt =
      failure.resetAt ?? poolResetAt(`${failure.message}\n${failure.code ?? ""}`, nowMs);
    if (
      poolFailureDetail(
        `${failure.message}\n${failure.code ?? ""}`,
        failure.code === "api_error_503" ? 503 : null,
        nowMs,
      ) !== undefined
    ) {
      return { reason: "no_accounts", resetsAt };
    }
    if (failure.class === "usage_limit") return { reason: "limit", resetsAt };
    if (failure.class === "provider_error" && OVERLOADED.test(failure.code ?? failure.message)) {
      return { reason: "outage", resetsAt };
    }
  }
  const last = own.filter((item) => item.type === "assistant_message").at(-1);
  if (last !== undefined && last.type === "assistant_message" && quotaNoticeReply(last.text)) {
    return { reason: "limit", resetsAt: poolResetAt(last.text.trim(), nowMs) };
  }
  return runDisconnected(runId, items) ? { reason: "disconnect" } : null;
}

const outageReason = (from: FallbackStep, outage: Outage) =>
  `${from.label} ${
    outage.reason === "outage"
      ? "was down"
      : outage.reason === "disconnect"
        ? "dropped its stream"
        : "was out of quota"
  }`;

const replayNote = (outage: Outage, didWork: boolean) =>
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

const previousRunId = (messageId: string) =>
  messageId.startsWith(RUN_LOCAL_MODEL_MESSAGE_PREFIX)
    ? messageId.slice(RUN_LOCAL_MODEL_MESSAGE_PREFIX.length)
    : undefined;

const isFinished = (
  event: OrchestrationV2DomainEvent,
): event is Extract<OrchestrationV2DomainEvent, { type: "run.updated" }> =>
  event.type === "run.updated" &&
  (event.payload.status === "completed" || event.payload.status === "failed") &&
  event.payload.completedAt !== null;

const makeHandler = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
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

  const seriesOutages = Effect.fn("UsageLimitFallbackWorker.seriesOutages")(function* (
    run: OrchestrationV2Run,
    outage: Outage,
    nowMs: number,
  ) {
    const outages = new Map<string, Outage>([[run.modelSelection.instanceId, outage]]);
    const { runs } = yield* projections.getThreadRecords(run.threadId, ["runs"]);
    const series: Array<OrchestrationV2Run> = [];
    let cursor = previousRunId(run.userMessageId);
    while (cursor !== undefined && series.length < 8) {
      const earlier = runs.find((candidate) => candidate.id === cursor);
      if (earlier === undefined) break;
      series.push(earlier);
      cursor = previousRunId(earlier.userMessageId);
    }
    if (series.length === 0) return outages;
    const { turnItems } = yield* projections.getThreadRecords(run.threadId, ["turnItems"], {
      turnItemRunIds: series.map((earlier) => earlier.id),
    });
    for (const earlier of series) {
      const found = runOutage(earlier.id, turnItems, nowMs);
      if (found !== null && !outages.has(earlier.modelSelection.instanceId)) {
        outages.set(earlier.modelSelection.instanceId, found);
      }
    }
    return outages;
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
    const outage = runOutage(run.id, records.turnItems, nowMs);
    if (outage === null) {
      if (run.status === "completed" && run.startedAt !== null) {
        quotaFailoverState.succeeded(
          run.modelSelection.instanceId,
          DateTime.toEpochMillis(run.startedAt),
        );
      }
      return;
    }
    if (outage.reason !== "disconnect") {
      quotaFailoverState.record(run.modelSelection.instanceId, outage.resetsAt, nowMs);
    }
    const thread = records.thread;
    const original = records.messages.find((message) => message.id === run.userMessageId);
    if (thread.archivedAt != null || original === undefined || original.role !== "user") return;
    if (original.text.trimStart().startsWith("/")) return;
    const runs = records.runs;
    // A human Stop, a newer run or a run already underway supersedes this one.
    if (runs.some((other) => other.status === "queued" && other.queueHoldReason === "stop")) return;
    if (latestExecutedRun(runs)?.id !== run.id) return;
    if (outage.reason === "disconnect" && run.fallback?.reasonKind === "disconnect") return;
    const personChat = isPersonChat({
      threadId: thread.id,
      delegated: isDelegatedAppThread(thread) || thread.automationTaskId != null,
      message: original,
    });
    const outages = yield* seriesOutages(run, outage, nowMs);
    if (outage.reason === "disconnect") outages.delete(run.modelSelection.instanceId);
    const headroom = yield* probePoolHeadroom;
    const configured = yield* configuredInstances;
    const settings = yield* readSettings;
    const decision = decideFailover({
      run: run.modelSelection,
      stored: thread.modelSelection,
      personChat,
      allowed: (step) =>
        (configured === undefined || configured.has(step.modelSelection.instanceId)) &&
        (settings === undefined ||
          instanceEnabled(settings, thread.projectId, step.modelSelection.instanceId)) &&
        (outage.reason !== "disconnect" ||
          step.modelSelection.instanceId !== run.modelSelection.instanceId),
      out: new Map(
        [...outages].filter(
          ([instanceId]) =>
            !(outage.reason === "disconnect" && instanceId === run.modelSelection.instanceId),
        ),
      ),
      headroom,
      anyOther: outage.reason === "disconnect",
      now: nowMs,
    });
    if (decision.type === "none") return;
    handled.add(run.id);
    if (handled.size > HANDLED_LIMIT) handled.delete(handled.values().next().value!);
    if (decision.type === "exhausted") {
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`quota-exhausted-note:${run.id}`),
        messageId: MessageId.make(`quota-exhausted:${run.id}`),
        threadId: run.threadId,
        text: exhaustedNotice(decision.providers),
        attachments: [],
        dispatchMode: { type: "note" },
        createdBy: "system",
        creationSource: "server",
      });
      yield* Effect.logWarning("orchestration-v2.quota-fallback.exhausted", {
        threadId: run.threadId,
        runId: run.id,
        providers: decision.providers,
      });
      return;
    }
    const { from, to } = decision;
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
    const didWork = runDidWork(run.id, records.turnItems);
    const busy = runs.some(
      (other) =>
        other.id !== run.id &&
        (other.status === "preparing" ||
          other.status === "starting" ||
          other.status === "running" ||
          other.status === "waiting"),
    );
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`quota-fallback-resend:${run.id}`),
      messageId: MessageId.make(fallbackMessageId(run.id)),
      threadId: run.threadId,
      text: `Ran on ${to.label}: ${reason}.${replayNote(outage, didWork)}\n\n${text}`,
      attachments: original.attachments,
      ...(original.context === undefined ? {} : { context: original.context }),
      ...(original.senderThreadId === undefined ? {} : { senderThreadId: original.senderThreadId }),
      modelSelection: to.modelSelection,
      fallback,
      dispatchMode: busy ? { type: "queue_after_active" } : { type: "start_immediately" },
      createdBy: original.createdBy,
      creationSource: "server",
    });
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
    );
  }),
);
