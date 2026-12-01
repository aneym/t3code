// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Synchronous seat state shared by the queue start and the fallback worker; the files are advisory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  AGENT_HOME_HANDLE_PATTERN,
  isDelegatedAppThread,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RunFallback,
  type OrchestrationV2ThreadProjection,
  resolveProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Schema from "effect/Schema";

import { poolFailureDetail, poolResetAt } from "../provider/poolExhaustion.ts";
import {
  decideFallback,
  type FallbackDecision,
  FallbackStep,
  type PoolState,
  stepIndex,
} from "./ModelFallbackChain.ts";
import { quotaNoticeReply, runDisconnected } from "./ProviderOutage.ts";
import { fallbackSourceRunId, keepsThreadModelSelection } from "./runLocalModelSelection.ts";

const FALLBACK_CHAIN_FILE = "model-fallback-chain.json";
const COOLDOWN_FILE = "quota-cooldowns.json";
const BACKOFF_MS = 2 * 60_000;
const MAX_BACKOFF_MS = 30 * 60_000;
/** A cooling seat lets one real turn try it this often, so it recovers before a stale reset. */
const PROBE_INTERVAL_MS = 5 * 60_000;
const MAIN_THREADS_TTL_MS = 60_000;
const ABANDONED_LIMIT = 2_000;
const MAX_SERIES = 8;
const OVERLOADED = /^api_error_5(03|29)$|overloaded/i;

/**
 * `chain` serves person chats; `laneChain` serves lanes, executors, delegated children and
 * scheduled work. A step with `target: false` is only a source: runs on it fall forward, but
 * nothing falls back onto it.
 */
const FallbackChainFile = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  chain: Schema.Array(FallbackStep),
  laneChain: Schema.optional(Schema.Array(FallbackStep)),
});
const decodeChainFile = Schema.decodeUnknownSync(Schema.fromJsonString(FallbackChainFile));

export interface FallbackChains {
  readonly person: ReadonlyArray<FallbackStep>;
  readonly lane: ReadonlyArray<FallbackStep>;
}

interface Cooldown {
  readonly until: number;
  readonly observedAt: number;
  readonly strikes: number;
  readonly resetsAt?: string | undefined;
  readonly probedAt?: number | undefined;
}

export type OutageReason = OrchestrationV2RunFallback["reasonKind"];

type Selected = Pick<ModelSelection, "instanceId" | "model">;

const EMPTY: FallbackChains = { person: [], lane: [] };

function instanceEnabled(settings: ServerSettings, projectId: string, instanceId: string): boolean {
  const overrides = settings.projectSettingsOverrides as Readonly<
    Record<string, { readonly providerInstances?: Readonly<Record<string, { enabled?: boolean }>> }>
  >;
  const project = overrides[projectId]?.providerInstances?.[instanceId]?.enabled;
  if (project !== undefined) return project;
  const instances = settings.providerInstances as Readonly<
    Record<string, ServerSettings["providerInstances"][keyof ServerSettings["providerInstances"]]>
  >;
  const machine = Object.hasOwn(instances, instanceId) ? instances[instanceId] : undefined;
  return machine === undefined || resolveProviderInstanceEnabled(machine);
}

/** A fallback step's seat is configured here and enabled for the project. */
export const allowedInstance =
  (
    configured: ReadonlySet<string> | undefined,
    settings: ServerSettings | undefined,
    projectId: string,
  ) =>
  (instanceId: string): boolean =>
    (configured === undefined || configured.has(instanceId)) &&
    (settings === undefined || instanceEnabled(settings, projectId, instanceId));

const boundThreadId = (value: unknown): string[] => {
  const threadId = (value as { readonly thread_id?: unknown } | null | undefined)?.thread_id;
  return typeof threadId === "string" && threadId.length > 0 ? [threadId] : [];
};

// Lenient on purpose: one unreadable home must not hide every other agent's main chat.
function readMainThreads(): ReadonlySet<string> {
  const root =
    process.env.T3CODE_AGENT_HOMES_DIR ?? NodePath.join(NodeOS.homedir(), ".agent-rails", "agents");
  const threads = new Set<string>();
  let handles: ReadonlyArray<string> = [];
  try {
    handles = NodeFS.readdirSync(root).filter((handle) => AGENT_HOME_HANDLE_PATTERN.test(handle));
  } catch {
    return threads;
  }
  for (const handle of handles) {
    try {
      const doc = JSON.parse(
        NodeFS.readFileSync(NodePath.join(root, handle, "agent.json"), "utf8"),
      ) as { readonly t3?: { readonly office?: unknown } | null };
      for (const threadId of [...boundThreadId(doc?.t3), ...boundThreadId(doc?.t3?.office)]) {
        threads.add(threadId);
      }
    } catch {
      // Skip a home without a readable agent.json.
    }
  }
  return threads;
}

function makeState() {
  let stateDir: string | undefined;
  let chains: FallbackChains = EMPTY;
  let chainMtime = -1;
  let mainThreads: ReadonlySet<string> = new Set();
  let mainThreadsAt: number | undefined;
  const cooldowns = new Map<string, Cooldown>();
  let watchingSince: number | undefined;
  const abandoned = new Set<string>();

  const persist = () => {
    if (stateDir === undefined) return;
    try {
      const file = NodePath.join(stateDir, COOLDOWN_FILE);
      NodeFS.writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(cooldowns)));
      NodeFS.renameSync(`${file}.tmp`, file);
    } catch {
      // Cooldowns are advisory; a failed write only costs one failed attempt after restart.
    }
  };

  const refreshChains = () => {
    if (stateDir === undefined) return chains;
    const file = NodePath.join(stateDir, FALLBACK_CHAIN_FILE);
    try {
      const mtime = NodeFS.statSync(file).mtimeMs;
      if (mtime === chainMtime) return chains;
      chainMtime = mtime;
      const decoded = decodeChainFile(NodeFS.readFileSync(file, "utf8"));
      chains =
        decoded.enabled === false
          ? EMPTY
          : { person: decoded.chain, lane: decoded.laneChain ?? decoded.chain };
    } catch {
      chainMtime = -1;
      chains = EMPTY;
    }
    return chains;
  };

  const refreshMainThreads = () => {
    const now = Date.now();
    if (mainThreadsAt === undefined || now - mainThreadsAt < MAIN_THREADS_TTL_MS) return;
    mainThreadsAt = now;
    mainThreads = readMainThreads();
  };

  const cooling = (instanceId: string, now: number): Cooldown | undefined => {
    const record = cooldowns.get(instanceId);
    return record !== undefined && record.until > now ? record : undefined;
  };

  return {
    init(dir: string) {
      stateDir = dir;
      try {
        const raw = JSON.parse(
          NodeFS.readFileSync(NodePath.join(dir, COOLDOWN_FILE), "utf8"),
        ) as Record<string, Cooldown>;
        for (const [instanceId, record] of Object.entries(raw)) {
          if (typeof record?.until === "number" && record.until > Date.now()) {
            cooldowns.set(instanceId, record);
          }
        }
      } catch {
        // No saved cooldowns yet.
      }
      refreshChains();
      mainThreadsAt = Date.now();
      mainThreads = readMainThreads();
    },
    chains: refreshChains,
    /** The fallback worker sees the runs that finish from now on. */
    watch() {
      watchingSince = Date.now();
    },
    /** A run that finished at `completedAt` gets the worker's resend, or its release. */
    watched(runId: string, completedAt: number): boolean {
      return watchingSince !== undefined && completedAt >= watchingSince && !abandoned.has(runId);
    },
    /** The worker will not resend this run, so its outcome stands. */
    abandon(runId: string) {
      abandoned.add(runId);
      if (abandoned.size > ABANDONED_LIMIT) abandoned.delete(abandoned.values().next().value!);
    },
    isMainThread(threadId: string): boolean {
      refreshMainThreads();
      return mainThreads.has(threadId);
    },
    cooling,
    /** A seat ran out: hold it until the provider's reset, or back off while the reset is unknown. */
    record(instanceId: string, resetsAt: string | undefined, now: number) {
      const previous = cooldowns.get(instanceId);
      const reset = resetsAt === undefined ? Number.NaN : Date.parse(resetsAt);
      const strikes =
        previous !== undefined && now - previous.until < MAX_BACKOFF_MS ? previous.strikes + 1 : 0;
      const until =
        Number.isFinite(reset) && reset > now
          ? reset
          : now + Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** strikes);
      if (previous !== undefined && previous.until > until) return;
      cooldowns.set(instanceId, {
        until,
        observedAt: now,
        strikes,
        ...(Number.isFinite(reset) && reset > now ? { resetsAt } : {}),
        ...(previous?.probedAt === undefined ? {} : { probedAt: previous.probedAt }),
      });
      persist();
    },
    /**
     * Half-open: a cooling seat lends one turn per interval to its own model, claimed here
     * synchronously so a burst of starts sends only one. A quota error on that turn falls over
     * as usual; a native success clears the cooldown through `succeeded`.
     */
    probe(instanceId: string, now: number): boolean {
      const record = cooling(instanceId, now);
      if (record === undefined) return false;
      if (now - Math.max(record.observedAt, record.probedAt ?? 0) < PROBE_INTERVAL_MS) return false;
      cooldowns.set(instanceId, { ...record, probedAt: now });
      persist();
      return true;
    },
    /** A native success on the seat, started after the outage was seen, proves it is back. */
    succeeded(instanceId: string, startedAt: number) {
      const record = cooldowns.get(instanceId);
      if (record === undefined || startedAt < record.observedAt) return;
      cooldowns.delete(instanceId);
      persist();
    },
    snapshot(now: number) {
      return [...cooldowns.entries()]
        .filter(([, record]) => record.until > now)
        .map(([instanceId, record]) => ({ instanceId, ...record }));
    },
  };
}

export const quotaFailoverState = makeState();

export interface AudienceInput {
  readonly threadId: string;
  readonly delegated: boolean;
  readonly message:
    | {
        readonly createdBy: string;
        readonly creationSource?: string | undefined;
        readonly senderThreadId?: unknown;
        readonly linkedSender?: unknown;
        readonly scheduledTaskId?: unknown;
      }
    | undefined;
}

/** Person chats are an agent's main chat, or a person typing straight into a top-level thread. */
function isPersonChat(input: AudienceInput): boolean {
  if (input.delegated) return false;
  if (quotaFailoverState.isMainThread(input.threadId)) return true;
  const message = input.message;
  return (
    message !== undefined &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    message.scheduledTaskId === undefined
  );
}

export interface DecideInput {
  readonly run: Selected;
  readonly stored: Selected;
  readonly personChat: boolean;
  readonly allowed: (step: FallbackStep) => boolean;
  /** Seats known to be out for this turn, beyond the shared cooldowns. */
  readonly out?: ReadonlyMap<string, { readonly resetsAt?: string | undefined }>;
  readonly headroom?: (instanceId: string) => PoolState | undefined;
  /** Disconnects retry on any other healthy seat, not only the ones after this one. */
  readonly anyOther?: boolean;
  readonly now: number;
}

function decideFailover(input: DecideInput): FallbackDecision {
  const { person, lane } = quotaFailoverState.chains();
  const chain = input.personChat ? person : lane;
  if (stepIndex(chain, input.run) < 0) return { type: "none" };
  const pool = (step: FallbackStep) => {
    const instanceId = step.modelSelection.instanceId;
    const known = input.out?.get(instanceId);
    if (known !== undefined) return { exhausted: true, resetsAt: known.resetsAt };
    const cooling = quotaFailoverState.cooling(instanceId, input.now);
    if (cooling !== undefined) {
      return {
        exhausted: true,
        resetsAt: cooling.resetsAt ?? new Date(cooling.until).toISOString(),
      };
    }
    return input.headroom?.(instanceId);
  };
  const allowed = (step: FallbackStep) => step.target !== false && input.allowed(step);
  const linear = decideFallback({
    chain,
    run: input.run,
    stored: input.stored,
    personChat: input.personChat,
    allowed,
    pool,
  });
  if (linear.type === "fallback" || input.anyOther !== true || !input.personChat) return linear;
  return decideFallback({
    chain,
    run: input.run,
    stored: input.run,
    personChat: false,
    allowed,
    pool,
  });
}

type Items = OrchestrationV2ThreadProjection["turnItems"];

export interface RunOutage {
  readonly reason: OutageReason;
  readonly resetsAt?: string | undefined;
}

export function runOutage(runId: string, items: Items, nowMs: number): RunOutage | null {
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

/** The earlier runs this run's quota fallback resends replay, newest first. */
export function fallbackSeries(
  run: Pick<OrchestrationV2Run, "userMessageId">,
  runs: ReadonlyArray<OrchestrationV2Run>,
): ReadonlyArray<OrchestrationV2Run> {
  const series: Array<OrchestrationV2Run> = [];
  let cursor = fallbackSourceRunId(run.userMessageId);
  while (cursor !== undefined && series.length < MAX_SERIES) {
    const earlier = runs.find((candidate) => candidate.id === cursor);
    if (earlier === undefined) break;
    series.push(earlier);
    cursor = fallbackSourceRunId(earlier.userMessageId);
  }
  return series;
}

interface FailoverInput {
  readonly run: OrchestrationV2Run;
  readonly thread: Pick<
    OrchestrationV2AppThread,
    | "id"
    | "projectId"
    | "modelSelection"
    | "archivedAt"
    | "lineage"
    | "delegatedFrom"
    | "automationTaskId"
  >;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly message: OrchestrationV2ConversationMessage | undefined;
  /** The run's turn items and those of its `fallbackSeries`. */
  readonly turnItems: Items;
  readonly allowed: (instanceId: string) => boolean;
  readonly headroom?: DecideInput["headroom"];
  readonly now: number;
}

/**
 * What the fallback worker does with a finished run, shared with the delegated-result delivery
 * that waits for its resend: undefined without an outage, no decision when the run is skipped.
 */
export function planFailover(
  input: FailoverInput,
): { readonly outage: RunOutage; readonly decision?: FallbackDecision } | undefined {
  const { run, runs, thread, message } = input;
  const outage = runOutage(run.id, input.turnItems, input.now);
  if (outage === null) return undefined;
  const disconnect = outage.reason === "disconnect";
  if (
    thread.archivedAt != null ||
    message === undefined ||
    message.role !== "user" ||
    message.text.trimStart().startsWith("/") ||
    // A human Stop, a newer run or a run already underway supersedes this one.
    runs.some((other) => other.status === "queued" && other.queueHoldReason === "stop") ||
    latestExecutedRun(runs)?.id !== run.id ||
    (disconnect && run.fallback?.reasonKind === "disconnect")
  ) {
    return { outage };
  }
  const own = run.modelSelection.instanceId;
  const out = new Map<string, RunOutage>([[own, outage]]);
  for (const earlier of fallbackSeries(run, runs)) {
    const found = runOutage(earlier.id, input.turnItems, input.now);
    if (found !== null && !out.has(earlier.modelSelection.instanceId)) {
      out.set(earlier.modelSelection.instanceId, found);
    }
  }
  if (disconnect) out.delete(own);
  const decision = decideFailover({
    run: run.modelSelection,
    stored: thread.modelSelection,
    personChat: isPersonChat({
      threadId: thread.id,
      delegated: isDelegatedAppThread(thread) || thread.automationTaskId != null,
      message,
    }),
    allowed: (step) =>
      input.allowed(step.modelSelection.instanceId) &&
      (!disconnect || step.modelSelection.instanceId !== own),
    out,
    ...(input.headroom === undefined ? {} : { headroom: input.headroom }),
    anyOther: disconnect,
    now: input.now,
  });
  if (disconnect && decision.type !== "fallback" && input.allowed(own)) {
    // No other seat is free: a dropped stream still gets its one retry on the same seat.
    const same = { label: run.modelSelection.model, modelSelection: run.modelSelection };
    return { outage, decision: { type: "fallback", from: same, to: same } };
  }
  return { outage, decision };
}

export interface RerouteInput {
  readonly thread: Pick<
    OrchestrationV2AppThread,
    "id" | "projectId" | "modelSelection" | "lineage" | "delegatedFrom" | "automationTaskId"
  >;
  readonly message:
    | (NonNullable<AudienceInput["message"]> & { readonly id: string; readonly text: string })
    | undefined;
  readonly requested: ModelSelection;
  /** The requested seat's last run on this thread hit its limit and still holds the queue. */
  readonly held: boolean;
  readonly settings: ServerSettings;
  readonly now: number;
}

/** Start a turn on the fallback, keeping the stored model, while its own seat is out. */
export function quotaReroute(
  input: RerouteInput,
):
  | { readonly modelSelection: ModelSelection; readonly fallback: OrchestrationV2RunFallback }
  | undefined {
  const { message, requested, thread } = input;
  if (message === undefined || keepsThreadModelSelection(message.id)) return undefined;
  if (message.text.trimStart().startsWith("/")) return undefined;
  const cooling = quotaFailoverState.cooling(requested.instanceId, input.now);
  if (!input.held && cooling === undefined) return undefined;
  const personChat = isPersonChat({
    threadId: thread.id,
    delegated: isDelegatedAppThread(thread) || thread.automationTaskId != null,
    message,
  });
  const decision = decideFailover({
    run: requested,
    stored: thread.modelSelection,
    personChat,
    allowed: (step) =>
      instanceEnabled(input.settings, thread.projectId, step.modelSelection.instanceId),
    out: new Map([[requested.instanceId, { resetsAt: cooling?.resetsAt }]]),
    now: input.now,
  });
  if (decision.type !== "fallback") return undefined;
  if (!input.held && quotaFailoverState.probe(requested.instanceId, input.now)) return undefined;
  return {
    modelSelection: decision.to.modelSelection,
    fallback: {
      fromProvider: requested.instanceId,
      fromModel: requested.model,
      toProvider: decision.to.modelSelection.instanceId,
      toModel: decision.to.modelSelection.model,
      reasonKind: "limit",
      reason: `${decision.from.label} was out of quota`,
      resetsAt: cooling?.resetsAt ?? null,
      at: new Date(input.now).toISOString(),
    },
  };
}
