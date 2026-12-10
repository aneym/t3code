import * as NodeOS from "node:os";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type OrchestrationV2Run,
  type ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");

const DEFAULT_CLAUDE_FALLBACK_MODEL = "claude-fable-5-2";
const SECONDARY_CLAUDE_FALLBACK_MODEL = "claude-opus-5-5";
const DEFAULT_GEMINI_FALLBACK_MODEL = "gemini-4-neon";
const DEFAULT_CODEX_QUOTA_FALLBACK_MODEL = "sol-latest";

const CODEX_MIN_USABLE_SEATS = 2;
const CODEX_MAX_FIVE_HOUR_USED_PCT = 85;
const CODEX_MAX_FAIL_RATE_24H = 0.05;

const VISUAL_TASK_CLASSES = new Set([
  "visual_docs_ui",
  "visual-docs-ui",
  "visual",
  "visual_ui",
  "visual-ui",
  "ui",
  "design",
  "share_page",
  "share-page",
]);

export const QUOTA_FALLBACK_MESSAGE_PREFIX = "quota-fallback:";

export interface QuotaFallbackChainEntry {
  readonly label?: string;
  readonly target?: boolean;
  readonly modelSelection: ModelSelection;
}

export interface QuotaFallbackChainConfig {
  readonly chain?: ReadonlyArray<QuotaFallbackChainEntry>;
  readonly laneChain?: ReadonlyArray<QuotaFallbackChainEntry>;
  readonly chains?: Readonly<Record<string, ReadonlyArray<QuotaFallbackChainEntry>>>;
}

export interface CodexPoolHealth {
  readonly usableSeats: number;
  readonly usableSeatsUnderFiveHourCap?: number;
  readonly fiveHourUsedPct: number | null;
  readonly failRate24h: number | null;
  readonly fallbackEligible?: boolean;
}

export interface ClaudePoolHealth {
  readonly usableSeats: number;
  readonly fableUsableSeats?: number;
}

export interface GeminiPoolHealth {
  readonly usableNow: boolean;
}

export interface QuotaFallbackPoolHealth {
  readonly codex?: CodexPoolHealth;
  readonly claude?: ClaudePoolHealth;
  readonly gemini?: GeminiPoolHealth;
}

export interface ResolveQuotaFallbackOptions {
  readonly isLaneThread?: boolean;
  readonly taskClass?: string;
  readonly fallbackChain?: QuotaFallbackChainConfig | null;
  readonly poolHealth?: QuotaFallbackPoolHealth | null;
}

export interface LoadQuotaFallbackContextOptions {
  readonly stateDir?: string;
  readonly fallbackChainPath?: string;
  readonly agentLbExportDir?: string;
}

export function isQuotaFallbackMessageId(messageId: string | null | undefined): boolean {
  return typeof messageId === "string" && messageId.startsWith(QUOTA_FALLBACK_MESSAGE_PREFIX);
}

export function activeQuotaFallbackModelSelection(
  runs: ReadonlyArray<
    Pick<
      OrchestrationV2Run,
      "ordinal" | "status" | "stopReason" | "userMessageId" | "modelSelection"
    >
  >,
  pinnedSelection: ModelSelection,
): ModelSelection | null {
  const executed = runs
    .filter((run) => run.status !== "queued" && run.status !== "cancelled")
    .toSorted((left, right) => left.ordinal - right.ordinal);
  const latest = executed.at(-1);
  if (latest === undefined || latest.status === "failed") return null;
  if (modelSelectionsEqual(latest.modelSelection, pinnedSelection)) return null;

  let sawQuotaFallbackMessage = false;
  let index = executed.length - 1;
  while (index >= 0) {
    const candidate = executed[index]!;
    if (!modelSelectionsEqual(candidate.modelSelection, latest.modelSelection)) break;
    if (isQuotaFallbackMessageId(candidate.userMessageId)) {
      sawQuotaFallbackMessage = true;
    }
    index -= 1;
  }

  if (!sawQuotaFallbackMessage || index < 0) return null;
  const preceding = executed[index]!;
  if (
    preceding.status === "failed" &&
    preceding.stopReason === "quota_exceeded" &&
    modelSelectionsEqual(preceding.modelSelection, pinnedSelection)
  ) {
    return latest.modelSelection;
  }
  return null;
}

export function isCodexPoolHealthy(codex: CodexPoolHealth | undefined): boolean {
  if (codex === undefined) return false;
  if (codex.fallbackEligible === false) return false;
  const eligibleSeats = codex.usableSeatsUnderFiveHourCap ?? codex.usableSeats;
  if (codex.usableSeats < CODEX_MIN_USABLE_SEATS || eligibleSeats < CODEX_MIN_USABLE_SEATS) {
    return false;
  }
  if (codex.fiveHourUsedPct !== null && codex.fiveHourUsedPct >= CODEX_MAX_FIVE_HOUR_USED_PCT) {
    return false;
  }
  if (codex.failRate24h !== null && codex.failRate24h >= CODEX_MAX_FAIL_RATE_24H) {
    return false;
  }
  return true;
}

function isVisualTaskClass(taskClass: string | undefined): boolean {
  if (taskClass === undefined) return false;
  return VISUAL_TASK_CLASSES.has(taskClass.trim().toLowerCase());
}

function isFableModel(model: string): boolean {
  return model.toLowerCase().includes("fable");
}

function sameProviderModel(left: ModelSelection, right: ModelSelection): boolean {
  return (
    left.instanceId === right.instanceId &&
    left.model.trim().toLowerCase() === right.model.trim().toLowerCase()
  );
}

function resolveDriver(
  settings: ServerSettings,
  instanceId: ProviderInstanceId,
): ProviderDriverKind | undefined {
  return settings.providerInstances[instanceId]?.driver;
}

function isCandidateHealthy(
  driver: ProviderDriverKind | undefined,
  poolHealth: QuotaFallbackPoolHealth | null | undefined,
  allowUnknownCodex: boolean,
  candidateModel?: string,
): boolean {
  if (driver === "codex") {
    if (poolHealth?.codex !== undefined) {
      return isCodexPoolHealthy(poolHealth.codex);
    }
    return allowUnknownCodex;
  }
  if (driver === "claudeAgent") {
    if (poolHealth?.claude !== undefined) {
      if (poolHealth.claude.usableSeats <= 0) return false;
      if (
        candidateModel !== undefined &&
        isFableModel(candidateModel) &&
        poolHealth.claude.fableUsableSeats !== undefined
      ) {
        return poolHealth.claude.fableUsableSeats > 0;
      }
      return true;
    }
    return true;
  }
  if (driver === "antigravity") {
    if (poolHealth?.gemini !== undefined) {
      return poolHealth.gemini.usableNow;
    }
    return true;
  }
  return true;
}

function isCandidateAllowedForFallback(
  driver: ProviderDriverKind | undefined,
  candidateModel: string,
  failedSelection: ModelSelection,
  taskClass: string | undefined,
): boolean {
  if (isFableModel(failedSelection.model)) {
    return driver === CLAUDE_DRIVER && !isFableModel(candidateModel);
  }
  if (isVisualTaskClass(taskClass)) {
    return driver === CLAUDE_DRIVER;
  }
  return true;
}

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

function readJsonFile(fileSystem: FileSystem.FileSystem, filePath: string): Effect.Effect<unknown> {
  return fileSystem.readFileString(filePath).pipe(
    Effect.flatMap(decodeUnknownJson),
    Effect.orElseSucceed(() => null),
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseModelSelection(value: unknown): ModelSelection | null {
  const record = asRecord(value);
  if (record === null) return null;
  const instanceId = record.instanceId ?? record.providerInstanceId;
  const model = record.model;
  if (typeof instanceId !== "string" || instanceId.trim() === "") return null;
  if (typeof model !== "string" || model.trim() === "") return null;
  const rawOptions = Array.isArray(record.options) ? record.options : undefined;
  const options = rawOptions
    ?.map((entry) => {
      const option = asRecord(entry);
      if (option === null || typeof option.id !== "string") return null;
      const optionValue = option.value;
      if (typeof optionValue !== "string" && typeof optionValue !== "boolean") {
        return null;
      }
      return { id: option.id, value: optionValue };
    })
    .filter((entry): entry is { id: string; value: string | boolean } => entry !== null);
  return {
    instanceId: ProviderInstanceId.make(instanceId.trim()),
    model: model.trim(),
    ...(options === undefined ? {} : { options }),
  };
}

function parseChainEntries(value: unknown): ReadonlyArray<QuotaFallbackChainEntry> | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: Array<QuotaFallbackChainEntry> = [];
  for (const raw of value) {
    const record = asRecord(raw);
    if (record === null) continue;
    const modelSelection =
      parseModelSelection(record.modelSelection) ?? parseModelSelection(record);
    if (modelSelection === null) continue;
    entries.push({
      ...(typeof record.label === "string" ? { label: record.label } : {}),
      ...(typeof record.target === "boolean" ? { target: record.target } : {}),
      modelSelection,
    });
  }
  return entries;
}

function parseChainMap(
  value: unknown,
): Readonly<Record<string, ReadonlyArray<QuotaFallbackChainEntry>>> | undefined {
  const record = asRecord(value);
  if (record === null) return undefined;
  const parsed: Record<string, ReadonlyArray<QuotaFallbackChainEntry>> = {};
  for (const [key, rawEntries] of Object.entries(record)) {
    const entries = parseChainEntries(rawEntries);
    if (entries !== undefined && entries.length > 0) {
      parsed[key.trim().toLowerCase()] = entries;
    }
  }
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

function parseQuotaFallbackChainConfig(raw: unknown): QuotaFallbackChainConfig | null {
  const record = asRecord(raw);
  if (record === null) return null;
  const chain = parseChainEntries(record.chain);
  const laneChain = parseChainEntries(record.laneChain);
  const chains = parseChainMap(record.chains);
  if (chain === undefined && laneChain === undefined && chains === undefined) return null;
  return {
    ...(chain === undefined ? {} : { chain }),
    ...(laneChain === undefined ? {} : { laneChain }),
    ...(chains === undefined ? {} : { chains }),
  };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function extractCodexFailRate24h(telemetry: unknown): number | null {
  const root = asRecord(telemetry);
  if (root === null) return null;
  const providers = asRecord(root.providers);
  const codex = asRecord(providers?.codex ?? root.codex);
  if (codex === null) return null;
  const direct =
    finiteNumber(codex.fail_rate_24h) ??
    finiteNumber(codex.failRate24h) ??
    finiteNumber(codex.failure_rate_24h);
  if (direct !== null) {
    return direct > 1 ? direct / 100 : direct;
  }
  const pct = finiteNumber(codex.fail_pct_24h) ?? finiteNumber(codex.failPct24h);
  return pct !== null ? pct / 100 : null;
}

function parseCodexPoolHealth(raw: unknown, telemetry?: unknown): CodexPoolHealth | undefined {
  const root = asRecord(raw);
  if (root === null) return undefined;
  const plans = Array.isArray(root.plans) ? root.plans : null;
  if (plans === null) return undefined;

  let usableSeats = 0;
  let usableSeatsUnderFiveHourCap = 0;
  const fiveHourReadings: Array<number> = [];

  for (const item of plans) {
    const plan = asRecord(item);
    if (plan === null) continue;
    const status = typeof plan.status === "string" ? plan.status.toLowerCase() : "";
    const stale = plan.stale === true;
    const fiveHour = finiteNumber(plan.five_hour_used_pct);
    const weekly = finiteNumber(plan.weekly_used_pct);
    const isUsable =
      status === "active" &&
      !stale &&
      (fiveHour === null || fiveHour < 100) &&
      (weekly === null || weekly < 100);
    if (!isUsable) continue;
    usableSeats += 1;
    if (fiveHour === null || fiveHour < CODEX_MAX_FIVE_HOUR_USED_PCT) {
      usableSeatsUnderFiveHourCap += 1;
    }
    if (fiveHour !== null) {
      fiveHourReadings.push(fiveHour);
    }
  }

  const fiveHourUsedPct =
    fiveHourReadings.length === 0
      ? null
      : fiveHourReadings.reduce((sum, value) => sum + value, 0) / fiveHourReadings.length;

  const health = asRecord(root.health);
  const fallbackEligible =
    typeof health?.fallback_eligible === "boolean"
      ? health.fallback_eligible
      : typeof health?.auth_healthy === "boolean" && !health.auth_healthy
        ? false
        : undefined;

  return {
    usableSeats,
    usableSeatsUnderFiveHourCap,
    fiveHourUsedPct,
    failRate24h: extractCodexFailRate24h(telemetry),
    ...(fallbackEligible === undefined ? {} : { fallbackEligible }),
  };
}

function parseClaudePoolHealth(raw: unknown, nowMs: number): ClaudePoolHealth | undefined {
  const root = asRecord(raw);
  if (root === null) return undefined;
  const summary = asRecord(root.pool_summary);
  let usableSeats: number | undefined;
  if (summary !== null && Array.isArray(summary.usable_now)) {
    usableSeats = summary.usable_now.length;
  }
  let fableUsableSeats: number | undefined;
  if (Array.isArray(root.accounts_now)) {
    let countedUsable = 0;
    let countedFableUsable = 0;
    let sawFableReading = false;
    for (const item of root.accounts_now) {
      const account = asRecord(item);
      if (account?.usable_now !== true) continue;
      countedUsable += 1;
      const resetMs =
        typeof account.fable_resets === "string" ? Date.parse(account.fable_resets) : Number.NaN;
      if (Number.isFinite(resetMs) && resetMs <= nowMs) {
        sawFableReading = true;
        countedFableUsable += 1;
        continue;
      }
      const fableHeadroom = finiteNumber(account.fable_weekly_headroom_pct);
      const fableUsed = finiteNumber(account.fable_weekly_used_pct);
      if (fableHeadroom !== null) {
        sawFableReading = true;
        if (fableHeadroom > 0) countedFableUsable += 1;
      } else if (fableUsed !== null) {
        sawFableReading = true;
        if (fableUsed < 100) countedFableUsable += 1;
      } else {
        countedFableUsable += 1;
      }
    }
    if (usableSeats === undefined) {
      usableSeats = countedUsable;
    }
    if (sawFableReading) {
      fableUsableSeats = countedFableUsable;
    }
  }
  if (usableSeats === undefined) return undefined;
  return {
    usableSeats,
    ...(fableUsableSeats === undefined ? {} : { fableUsableSeats }),
  };
}

function parseGeminiPoolHealth(raw: unknown): GeminiPoolHealth | undefined {
  const root = asRecord(raw);
  if (root === null) return undefined;
  if (!Array.isArray(root.plans) || root.plans.length === 0) return undefined;
  let sawBoolean = false;
  for (const item of root.plans) {
    const plan = asRecord(item);
    if (typeof plan?.usable_now === "boolean") {
      sawBoolean = true;
      if (plan.usable_now) return { usableNow: true };
    }
  }
  return sawBoolean ? { usableNow: false } : undefined;
}

function defaultStateDir(path: Path.Path): string {
  if (process.env.T3CODE_STATE_DIR && process.env.T3CODE_STATE_DIR.trim() !== "") {
    return process.env.T3CODE_STATE_DIR.trim();
  }
  const home =
    process.env.T3CODE_HOME && process.env.T3CODE_HOME.trim() !== ""
      ? process.env.T3CODE_HOME.trim()
      : path.join(NodeOS.homedir(), ".t3");
  return path.join(home, "userdata");
}

function defaultAgentLbExportDir(path: Path.Path): string {
  if (process.env.AGENT_LB_EXPORT_DIR && process.env.AGENT_LB_EXPORT_DIR.trim() !== "") {
    return process.env.AGENT_LB_EXPORT_DIR.trim();
  }
  return path.join(NodeOS.homedir(), ".agent-rails", "factory", "agent-lb-export");
}

export const loadQuotaFallbackContext = Effect.fn("orchestrationV2.loadQuotaFallbackContext")(
  function* (options?: LoadQuotaFallbackContextOptions): Effect.fn.Return<
    {
      readonly fallbackChain: QuotaFallbackChainConfig | null;
      readonly poolHealth: QuotaFallbackPoolHealth;
    },
    never,
    FileSystem.FileSystem | Path.Path
  > {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = options?.stateDir ?? defaultStateDir(path);
    const fallbackChainPath =
      options?.fallbackChainPath ?? path.join(stateDir, "model-fallback-chain.json");
    const exportDir = options?.agentLbExportDir ?? defaultAgentLbExportDir(path);

    const [rawChain, rawTelemetry, rawCodex, rawHeadroom, rawGemini] = yield* Effect.all([
      readJsonFile(fileSystem, fallbackChainPath),
      readJsonFile(fileSystem, path.join(exportDir, "routing-telemetry-7d.json")),
      readJsonFile(fileSystem, path.join(exportDir, "codex.json")),
      readJsonFile(fileSystem, path.join(exportDir, "headroom.json")),
      readJsonFile(fileSystem, path.join(exportDir, "gemini.json")),
    ]);

    const nowMs = yield* Clock.currentTimeMillis;
    const fallbackChain = parseQuotaFallbackChainConfig(rawChain);
    const codex = parseCodexPoolHealth(rawCodex, rawTelemetry);
    const claude = parseClaudePoolHealth(rawHeadroom, nowMs);
    const gemini = parseGeminiPoolHealth(rawGemini);

    return {
      fallbackChain,
      poolHealth: {
        ...(codex === undefined ? {} : { codex }),
        ...(claude === undefined ? {} : { claude }),
        ...(gemini === undefined ? {} : { gemini }),
      },
    };
  },
);

function findEnabledInstance(
  settings: ServerSettings,
  projectId: ProjectId,
  driver: ProviderDriverKind,
  preferredIds: ReadonlyArray<string>,
  excludeInstanceId?: ProviderInstanceId,
): ProviderInstanceId | undefined {
  for (const preferred of preferredIds) {
    const id = ProviderInstanceId.make(preferred);
    const entry = settings.providerInstances[id];
    if (entry === undefined || entry.driver !== driver) continue;
    if (excludeInstanceId !== undefined && id === excludeInstanceId) continue;
    if (resolveProjectProviderInstanceEnabled(settings, projectId, id)) {
      return id;
    }
  }
  const found = Object.entries(settings.providerInstances).find(([instanceId, entry]) => {
    if (entry.driver !== driver) return false;
    const id = ProviderInstanceId.make(instanceId);
    if (excludeInstanceId !== undefined && id === excludeInstanceId) return false;
    return resolveProjectProviderInstanceEnabled(settings, projectId, id);
  });
  return found === undefined ? undefined : ProviderInstanceId.make(found[0]);
}

function effortFromSelection(selection: ModelSelection, fallback: "medium" | "high"): string {
  const existing = selection.options?.find((option) => option.id === "effort");
  return typeof existing?.value === "string" && existing.value.trim() !== ""
    ? existing.value
    : fallback;
}

function chainKeyForSelection(
  selection: ModelSelection,
  driver: ProviderDriverKind | undefined,
): string | undefined {
  const model = selection.model.toLowerCase();
  if (model.includes("fable")) return "fable";
  if (model.includes("opus")) return "opus";
  if (model.includes("neon") || model.includes("hydrogen") || driver === ANTIGRAVITY_DRIVER) {
    return "neon";
  }
  if (model.includes("sol") || driver === CODEX_DRIVER) return "sol";
  return undefined;
}

function isOptInOnlyFallbackModel(model: string): boolean {
  return model.toLowerCase().includes("hydrogen");
}

function applyFailedEffortToClaudeFallback(
  candidate: ModelSelection,
  failedSelection: ModelSelection,
  isLaneThread: boolean,
): ModelSelection {
  const resolvedEffort = effortFromSelection(failedSelection, isLaneThread ? "medium" : "high");
  const fastModeOption = candidate.options?.find((option) => option.id === "fastMode") ??
    failedSelection.options?.find((option) => option.id === "fastMode") ?? {
      id: "fastMode",
      value: false,
    };
  const remainingOptions = (candidate.options ?? []).filter(
    (option) => option.id !== "effort" && option.id !== "fastMode",
  );
  return {
    ...candidate,
    options: [{ id: "effort", value: resolvedEffort }, fastModeOption, ...remainingOptions],
  };
}

export function resolveQuotaFallbackModelSelection(
  settings: ServerSettings,
  projectId: ProjectId,
  failedSelection: ModelSelection,
  options?: ResolveQuotaFallbackOptions,
): ModelSelection | null {
  const isLaneThread = options?.isLaneThread === true;
  const taskClass = options?.taskClass;
  const poolHealth = options?.poolHealth;
  const failedDriver = resolveDriver(settings, failedSelection.instanceId);
  const isVisual = isVisualTaskClass(taskClass);
  const failedIsFable = isFableModel(failedSelection.model);

  const configured = settings.fallbackModelSelection;
  if (configured !== null) {
    if (
      modelSelectionsEqual(configured, failedSelection) ||
      sameProviderModel(configured, failedSelection)
    ) {
      if (!isVisual && !failedIsFable) {
        return null;
      }
    } else {
      const driver = resolveDriver(settings, configured.instanceId);
      if (
        !isOptInOnlyFallbackModel(configured.model) &&
        resolveProjectProviderInstanceEnabled(settings, projectId, configured.instanceId) &&
        isCandidateAllowedForFallback(driver, configured.model, failedSelection, taskClass) &&
        isCandidateHealthy(driver, poolHealth, true, configured.model)
      ) {
        return failedIsFable && driver === CLAUDE_DRIVER
          ? applyFailedEffortToClaudeFallback(configured, failedSelection, isLaneThread)
          : configured;
      }
    }
  }

  const familyKey = chainKeyForSelection(failedSelection, failedDriver);
  const mappedChain =
    familyKey !== undefined ? options?.fallbackChain?.chains?.[familyKey] : undefined;
  const chainEntries = isLaneThread
    ? (options?.fallbackChain?.laneChain ?? options?.fallbackChain?.chain ?? mappedChain)
    : (options?.fallbackChain?.chain ?? options?.fallbackChain?.laneChain ?? mappedChain);

  if (chainEntries !== undefined) {
    for (const entry of chainEntries) {
      if (entry.target === false) continue;
      const candidate = entry.modelSelection;
      if (isOptInOnlyFallbackModel(candidate.model)) continue;
      if (
        modelSelectionsEqual(candidate, failedSelection) ||
        sameProviderModel(candidate, failedSelection)
      ) {
        continue;
      }
      if (!isVisual && !failedIsFable && candidate.instanceId === failedSelection.instanceId) {
        continue;
      }
      if (!resolveProjectProviderInstanceEnabled(settings, projectId, candidate.instanceId)) {
        continue;
      }
      const driver = resolveDriver(settings, candidate.instanceId);
      if (!isCandidateAllowedForFallback(driver, candidate.model, failedSelection, taskClass)) {
        continue;
      }
      if (!isCandidateHealthy(driver, poolHealth, false, candidate.model)) continue;
      if (
        (failedIsFable || isVisual) &&
        failedDriver === CLAUDE_DRIVER &&
        driver === CLAUDE_DRIVER
      ) {
        const instanceId = resolveProjectProviderInstanceEnabled(
          settings,
          projectId,
          failedSelection.instanceId,
        )
          ? failedSelection.instanceId
          : candidate.instanceId;
        return applyFailedEffortToClaudeFallback(
          { ...candidate, instanceId },
          failedSelection,
          isLaneThread,
        );
      }
      return candidate;
    }
  }

  if (isVisual || failedIsFable) {
    const claudeInstanceId = findEnabledInstance(settings, projectId, CLAUDE_DRIVER, [
      failedSelection.instanceId,
      "claudeAgent",
    ]);
    if (claudeInstanceId === undefined) {
      return null;
    }
    const model = failedIsFable ? SECONDARY_CLAUDE_FALLBACK_MODEL : DEFAULT_CLAUDE_FALLBACK_MODEL;
    if (!isCandidateHealthy(CLAUDE_DRIVER, poolHealth, false, model)) {
      return null;
    }
    const fallback: ModelSelection = {
      instanceId: claudeInstanceId,
      model,
      options: [
        {
          id: "effort",
          value: effortFromSelection(failedSelection, isLaneThread ? "medium" : "high"),
        },
        { id: "fastMode", value: false },
      ],
    };
    return sameProviderModel(fallback, failedSelection) ||
      modelSelectionsEqual(fallback, failedSelection)
      ? null
      : fallback;
  }

  if (failedDriver !== CLAUDE_DRIVER) {
    const claudeInstanceId = findEnabledInstance(
      settings,
      projectId,
      CLAUDE_DRIVER,
      ["claudeAgent"],
      failedSelection.instanceId,
    );
    if (claudeInstanceId !== undefined) {
      const claudeModel = isCandidateHealthy(
        CLAUDE_DRIVER,
        poolHealth,
        false,
        DEFAULT_CLAUDE_FALLBACK_MODEL,
      )
        ? DEFAULT_CLAUDE_FALLBACK_MODEL
        : isCandidateHealthy(CLAUDE_DRIVER, poolHealth, false, SECONDARY_CLAUDE_FALLBACK_MODEL)
          ? SECONDARY_CLAUDE_FALLBACK_MODEL
          : null;
      if (claudeModel !== null) {
        const fallback: ModelSelection = {
          instanceId: claudeInstanceId,
          model: claudeModel,
          options: [
            { id: "effort", value: isLaneThread ? "medium" : "high" },
            { id: "fastMode", value: false },
          ],
        };
        if (!modelSelectionsEqual(fallback, failedSelection)) {
          return fallback;
        }
      }
    }
  }

  if (failedDriver !== ANTIGRAVITY_DRIVER) {
    const geminiInstanceId = findEnabledInstance(
      settings,
      projectId,
      ANTIGRAVITY_DRIVER,
      ["gemini", "antigravity"],
      failedSelection.instanceId,
    );
    if (
      geminiInstanceId !== undefined &&
      isCandidateHealthy(ANTIGRAVITY_DRIVER, poolHealth, false)
    ) {
      const fallback: ModelSelection = {
        instanceId: geminiInstanceId,
        model: DEFAULT_GEMINI_FALLBACK_MODEL,
        options: [{ id: "thought_level", value: "medium" }],
      };
      if (!modelSelectionsEqual(fallback, failedSelection)) {
        return fallback;
      }
    }
  }

  if (failedDriver !== CODEX_DRIVER && isCodexPoolHealthy(poolHealth?.codex)) {
    const codexInstanceId = findEnabledInstance(
      settings,
      projectId,
      CODEX_DRIVER,
      ["codex"],
      failedSelection.instanceId,
    );
    if (codexInstanceId !== undefined) {
      const fallback: ModelSelection = {
        instanceId: codexInstanceId,
        model: DEFAULT_CODEX_QUOTA_FALLBACK_MODEL,
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      if (!modelSelectionsEqual(fallback, failedSelection)) {
        return fallback;
      }
    }
  }

  return null;
}
