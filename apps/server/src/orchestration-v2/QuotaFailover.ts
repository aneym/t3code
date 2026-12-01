// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Synchronous seat state shared by the queue start and the fallback worker; the files are advisory.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  isDelegatedAppThread,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2RunFallback,
  resolveProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  decideFallback,
  type FallbackDecision,
  FallbackStep,
  type PoolState,
  stepIndex,
} from "./ModelFallbackChain.ts";
import { keepsThreadModelSelection } from "./runLocalModelSelection.ts";

const FALLBACK_CHAIN_FILE = "model-fallback-chain.json";
const COOLDOWN_FILE = "quota-cooldowns.json";
const BACKOFF_MS = 2 * 60_000;
const MAX_BACKOFF_MS = 30 * 60_000;
const MAIN_THREADS_TTL_MS = 60_000;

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
}

export type OutageReason = OrchestrationV2RunFallback["reasonKind"];

type Selected = Pick<ModelSelection, "instanceId" | "model">;

const EMPTY: FallbackChains = { person: [], lane: [] };

export function instanceEnabled(
  settings: ServerSettings,
  projectId: string,
  instanceId: string,
): boolean {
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

function makeState() {
  let stateDir: string | undefined;
  let chains: FallbackChains = EMPTY;
  let chainMtime = -1;
  let mainThreads: ReadonlySet<string> = new Set();
  let mainThreadsAt = 0;
  let mainThreadsLoader: (() => Promise<ReadonlySet<string>>) | undefined;
  const cooldowns = new Map<string, Cooldown>();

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
    if (mainThreadsLoader === undefined || now - mainThreadsAt < MAIN_THREADS_TTL_MS) return;
    mainThreadsAt = now;
    mainThreadsLoader()
      .then((threads) => {
        mainThreads = threads;
      })
      .catch(() => undefined);
  };

  const cooling = (instanceId: string, now: number): Cooldown | undefined => {
    const record = cooldowns.get(instanceId);
    return record !== undefined && record.until > now ? record : undefined;
  };

  return {
    init(dir: string, loadMainThreads: () => Promise<ReadonlySet<string>>) {
      stateDir = dir;
      mainThreadsLoader = loadMainThreads;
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
      refreshMainThreads();
    },
    chains: refreshChains,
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
      });
      persist();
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
export function isPersonChat(input: AudienceInput): boolean {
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

export function decideFailover(input: DecideInput): FallbackDecision {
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
