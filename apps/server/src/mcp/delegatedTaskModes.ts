import {
  type ModelSelection,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpInteractionMode,
  type OrchestratorMcpRuntimeMode,
  type OrchestratorMcpTarget,
  ProviderInstanceId,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

/** How much a runtime mode allows, narrowest first. */
export function runtimeModeRank(mode: RuntimeMode): number {
  switch (mode) {
    case "approval-required":
      return 0;
    case "auto-accept-edits":
      return 1;
    case "auto":
      return 2;
    case "full-access":
      return 3;
  }
}

/** How much an interaction mode allows: plan, then default. */
export function interactionModeRank(mode: ProviderInteractionMode): number {
  return mode === "plan" ? 0 : 1;
}

/**
 * The mode a child runs at: the one asked for, never broader than its parent's.
 * An inherited mode the target provider does not offer steps down to the
 * broadest one it does; an explicitly requested one is refused instead.
 */
export function resolveRuntimeMode(
  parentMode: RuntimeMode,
  requested: OrchestratorMcpRuntimeMode | undefined,
  target?: {
    readonly modelSelection: ModelSelection;
    readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  },
): Effect.Effect<RuntimeMode, OrchestratorMcpFailure> {
  const inherited = requested === undefined || requested === "inherit";
  const resolved = inherited ? parentMode : requested;
  if (runtimeModeRank(resolved) > runtimeModeRank(parentMode)) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "runtime_mode_escalation_denied",
        message: `Child runtime mode ${resolved} is broader than parent mode ${parentMode}.`,
      }),
    );
  }
  const supported = target?.supportedRuntimeModes;
  if (supported === undefined || supported.length === 0 || supported.includes(resolved)) {
    return Effect.succeed(resolved);
  }
  if (!inherited) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Provider ${target?.modelSelection.instanceId} does not offer runtime mode ${resolved}, so it would run as approval-required. Use one of: ${supported.join(", ")}.`,
      }),
    );
  }
  return Effect.succeed(
    supported
      .filter((mode) => runtimeModeRank(mode) <= runtimeModeRank(resolved))
      .toSorted((left, right) => runtimeModeRank(right) - runtimeModeRank(left))[0] ??
      "approval-required",
  );
}

/** The same, for interaction modes. */
export function resolveInteractionMode(
  parentMode: ProviderInteractionMode,
  requested: OrchestratorMcpInteractionMode | undefined,
): Effect.Effect<ProviderInteractionMode, OrchestratorMcpFailure> {
  const resolved = requested === undefined || requested === "inherit" ? parentMode : requested;
  return interactionModeRank(resolved) > interactionModeRank(parentMode)
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "interaction_mode_escalation_denied",
          message: `Child interaction mode ${resolved} is broader than parent mode ${parentMode}.`,
        }),
      )
    : Effect.succeed(resolved);
}

const CANONICAL_TASK_CLASSES = [
  "visual_docs_ui",
  "architecture_planning",
  "hard_code_debug",
  "review_eval_judge",
  "daily_coord_exec",
  "tight_spec_worker",
  "lightweight_meta",
  "e2e_browser_cua",
  "quota_fallback",
] as const;

export type CanonicalTaskClass = (typeof CANONICAL_TASK_CLASSES)[number];

const CANONICAL_TASK_CLASS_SET: ReadonlySet<string> = new Set(CANONICAL_TASK_CLASSES);

const EFFORT_OPTION_IDS = new Set(["effort", "thought_level", "thinkingLevel", "reasoningEffort"]);

const HIGH_EFFORT_VALUES = new Set(["high", "xhigh"]);

const MODEL_EFFORT_SUFFIX = /-(low|medium|high|xhigh)$/i;

const TASK_CLASS_ALIASES: Readonly<Record<string, CanonicalTaskClass>> = {
  visual_ui: "visual_docs_ui",
  visual: "visual_docs_ui",
  ui: "visual_docs_ui",
  ux: "visual_docs_ui",
  design: "visual_docs_ui",
  share_page: "visual_docs_ui",
  sharepage: "visual_docs_ui",
  visual_docs: "visual_docs_ui",
  ui_craft: "visual_docs_ui",
  frontend_ui: "visual_docs_ui",
  design_ui: "visual_docs_ui",
  review: "review_eval_judge",
  review_judge: "review_eval_judge",
  judge: "review_eval_judge",
  eval: "review_eval_judge",
  evals: "review_eval_judge",
  audit: "review_eval_judge",
  grading: "review_eval_judge",
  code_review: "review_eval_judge",
  pr_review: "review_eval_judge",
  review_eval: "review_eval_judge",
  architecture: "architecture_planning",
  arch: "architecture_planning",
  planning: "architecture_planning",
  plan: "architecture_planning",
  rfc: "architecture_planning",
  council: "architecture_planning",
  sparring: "architecture_planning",
  spec: "architecture_planning",
  system_design: "architecture_planning",
  hard_code: "hard_code_debug",
  debug: "hard_code_debug",
  debugging: "hard_code_debug",
  bugfix: "hard_code_debug",
  bug_fix: "hard_code_debug",
  hotfix: "hard_code_debug",
  security: "hard_code_debug",
  auth: "hard_code_debug",
  root_cause: "hard_code_debug",
  rca: "hard_code_debug",
  deep_debug: "hard_code_debug",
  daily: "daily_coord_exec",
  coord: "daily_coord_exec",
  coordination: "daily_coord_exec",
  exec: "daily_coord_exec",
  execution: "daily_coord_exec",
  research: "daily_coord_exec",
  general: "daily_coord_exec",
  ops: "daily_coord_exec",
  triage: "daily_coord_exec",
  infra: "daily_coord_exec",
  swe: "daily_coord_exec",
  tight_spec: "tight_spec_worker",
  worker: "tight_spec_worker",
  slice: "tight_spec_worker",
  hydrogen: "tight_spec_worker",
  bounded_slice: "tight_spec_worker",
  mechanical: "tight_spec_worker",
  mechanical_refactor: "tight_spec_worker",
  narrow_slice: "tight_spec_worker",
  lightweight: "lightweight_meta",
  meta: "lightweight_meta",
  title: "lightweight_meta",
  titles: "lightweight_meta",
  summary: "lightweight_meta",
  summarize: "lightweight_meta",
  classify: "lightweight_meta",
  classification: "lightweight_meta",
  haiku: "lightweight_meta",
  rename: "lightweight_meta",
  e2e: "e2e_browser_cua",
  browser: "e2e_browser_cua",
  cua: "e2e_browser_cua",
  test: "e2e_browser_cua",
  testing: "e2e_browser_cua",
  qa: "e2e_browser_cua",
  playwright: "e2e_browser_cua",
  device: "e2e_browser_cua",
  mobile_e2e: "e2e_browser_cua",
  browser_cua: "e2e_browser_cua",
  quota: "quota_fallback",
  fallback: "quota_fallback",
  failover: "quota_fallback",
  quota_failover: "quota_fallback",
};

const IMPLEMENTATION_ALIASES = new Set([
  "implementation",
  "impl",
  "implement",
  "coding",
  "code",
  "build",
]);

const FREE_TEXT_TASK_CLASS_RULES: ReadonlyArray<readonly [RegExp, CanonicalTaskClass]> = [
  [/\b(?:quota|fallback|failover)\b/, "quota_fallback"],
  [
    /\b(?:visual|ui|ux|design|share[-_\s]?page|css|layout|landing|typography|bento|deck|story|storyboard|explainer|mockup|frontend)\b/,
    "visual_docs_ui",
  ],
  [/\b(?:review|judge|eval|evals|audit|grade|grading|critique|rubric)\b/, "review_eval_judge"],
  [/\b(?:architect\w*|planning|plan|rfc|council|sparring|roadmap)\b/, "architecture_planning"],
  [/\b(?:e2e|browser|cua|playwright|selenium|qa|test(?:ing)?|smoke)\b/, "e2e_browser_cua"],
  [/\b(?:tight[-_\s]?spec|hydrogen|bounded[-_\s]?slice|mechanical|worker)\b/, "tight_spec_worker"],
  [
    /\b(?:lightweight|meta|title|summary|summarize|classify|classification|haiku)\b/,
    "lightweight_meta",
  ],
  [
    /\b(?:hard[-_\s]?code|debug\w*|bug[-_\s]?fix|hotfix|root[-_\s]?cause|security|auth|race|deadlock|crash|incident)\b/,
    "hard_code_debug",
  ],
];

const CLAUDE_MODEL_PATTERN = /^(?:claude(?:[-/]|$)|fable\b|opus\b|sonnet\b|haiku\b)/i;
const CLAUDE_INSTANCE_PATTERN = /claude/i;
const NON_CLAUDE_INSTANCE_PATTERN = /(?:gemini|antigravity|codex|openai|grok|abliterated)/i;

function extractTargetEffort(
  target?: Pick<ModelSelection, "model" | "options">,
): string | undefined {
  if (target === undefined) return undefined;
  for (const option of target.options ?? []) {
    if (EFFORT_OPTION_IDS.has(option.id) && typeof option.value === "string") {
      const normalized = option.value.trim().toLowerCase();
      if (normalized !== "") return normalized;
    }
  }
  const suffix = MODEL_EFFORT_SUFFIX.exec(target.model.trim());
  return suffix?.[1]?.toLowerCase();
}

function roleToCanonicalTaskClass(
  role: OrchestratorMcpDelegateTaskInput["role"],
  effort: string | undefined,
): CanonicalTaskClass {
  switch (role) {
    case "design":
      return "visual_docs_ui";
    case "review":
      return "review_eval_judge";
    case "test":
      return "e2e_browser_cua";
    case "implementation":
      return effort !== undefined && HIGH_EFFORT_VALUES.has(effort)
        ? "hard_code_debug"
        : "daily_coord_exec";
    case "research":
    case "general":
    case undefined:
      return "daily_coord_exec";
  }
}

function isCanonicalTaskClass(value: string): value is CanonicalTaskClass {
  return CANONICAL_TASK_CLASS_SET.has(value);
}

/** Structured canonical task class persisted on delegated subagents and runs. */
export function resolveDelegatedTaskClass(
  input: Pick<OrchestratorMcpDelegateTaskInput, "role" | "taskClass">,
  target?: Pick<ModelSelection, "model" | "options">,
): CanonicalTaskClass {
  const effort = extractTargetEffort(target);
  if (input.taskClass !== undefined) {
    const trimmed = input.taskClass.trim().toLowerCase();
    if (trimmed !== "") {
      const slug = trimmed.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
      if (isCanonicalTaskClass(slug)) return slug;
      const aliased = TASK_CLASS_ALIASES[slug];
      if (aliased !== undefined) return aliased;
      if (IMPLEMENTATION_ALIASES.has(slug)) {
        return effort !== undefined && HIGH_EFFORT_VALUES.has(effort)
          ? "hard_code_debug"
          : "daily_coord_exec";
      }
      for (const [pattern, canonical] of FREE_TEXT_TASK_CLASS_RULES) {
        if (pattern.test(trimmed)) return canonical;
      }
    }
  }
  return roleToCanonicalTaskClass(input.role, effort);
}

export const ASTRA_MODEL = "gpt-6.3-astra";
export const CODEX_INSTANCE = ProviderInstanceId.make("codex");
const NEON_MODEL = /^gemini-4-neon(?:-(?:low|medium|high|xhigh))?$/i;

export function resolveDelegationTarget(
  input: OrchestratorMcpDelegateTaskInput,
  parent: ModelSelection,
  astraAvailable: Effect.Effect<boolean, OrchestratorMcpFailure>,
): Effect.Effect<OrchestratorMcpTarget | undefined, OrchestratorMcpFailure> {
  const { target, role } = input;
  if (
    (target?.providerInstanceId !== undefined && target.model !== undefined) ||
    (target?.providerInstanceId !== undefined && target.providerInstanceId !== CODEX_INSTANCE) ||
    (target?.driverKind !== undefined && target.driverKind !== "codex") ||
    (target?.model !== undefined && target.model !== ASTRA_MODEL) ||
    (!NEON_MODEL.test(parent.model) && resolveDelegatedTaskClass(input) !== "visual_docs_ui")
  ) {
    return Effect.succeed(target);
  }
  return Effect.map(astraAvailable, (available) => {
    if (!available) return target;
    const effort = role === "implementation" || role === "review" ? "high" : "medium";
    const options = target?.options;
    return {
      ...target,
      providerInstanceId: CODEX_INSTANCE,
      model: ASTRA_MODEL,
      options:
        options?.length === 0 || options?.some(({ id }) => id === "reasoningEffort")
          ? options
          : [...(options ?? []), { id: "reasoningEffort", value: effort }],
    };
  });
}

interface DelegatedTargetCheckInput {
  readonly options?: ModelSelection["options"];
  readonly driver?: string | undefined;
  readonly providerInstanceId?: string | undefined;
  readonly model?: string | undefined;
}

function isClaudeVisualTarget(target: DelegatedTargetCheckInput): boolean {
  const driver = target.driver?.trim();
  if (driver !== undefined && driver !== "" && driver !== "remote" && driver !== "claudeAgent") {
    return false;
  }
  const model = target.model?.trim();
  if (model !== undefined && model !== "" && !CLAUDE_MODEL_PATTERN.test(model)) {
    return false;
  }
  if (driver === undefined || driver === "" || driver === "remote") {
    const instance = target.providerInstanceId?.trim() ?? "";
    if (NON_CLAUDE_INSTANCE_PATTERN.test(instance)) return false;
    if ((model === undefined || model === "") && !CLAUDE_INSTANCE_PATTERN.test(instance)) {
      return false;
    }
  }
  return true;
}

export function assertDelegatedTaskTargetAllowed(
  taskClass: CanonicalTaskClass,
  target: DelegatedTargetCheckInput,
): Effect.Effect<void, OrchestratorMcpFailure> {
  if (
    target.model &&
    NEON_MODEL.test(target.model) &&
    (/-x?high$/i.test(target.model) ||
      target.options?.some(
        ({ id, value }) =>
          EFFORT_OPTION_IDS.has(id) &&
          typeof value === "string" &&
          HIGH_EFFORT_VALUES.has(value.trim().toLowerCase()),
      ))
  ) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "Delegated Neon tasks cannot use high or xhigh effort. Use medium for coordination or gpt-6.3-astra for workers.",
      }),
    );
  }
  const astra =
    target.model === ASTRA_MODEL &&
    (target.driver === "codex" ||
      ((!target.driver || target.driver === "remote") &&
        target.providerInstanceId === CODEX_INSTANCE));
  if (taskClass !== "visual_docs_ui" || astra || isClaudeVisualTarget(target)) {
    return Effect.void;
  }
  const targetDesc = [
    target.driver && target.driver !== "remote" ? `driver=${target.driver}` : undefined,
    target.providerInstanceId ? `provider=${target.providerInstanceId}` : undefined,
    target.model ? `model=${target.model}` : undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join(", ");
  return Effect.fail(
    new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Task class "visual_docs_ui" requires gpt-6.3-astra on Codex or a Claude target such as claude-fable-5-2. Got ${targetDesc || "an unspecified target"}.`,
    }),
  );
}

export const WORKTREE_BROKEN_REPORT =
  'If the task or this environment is broken, report it via `issue_report` (or `rails issue_report -` with `{"what_happened":"..."}` on stdin if no `issue_report` tool is loaded); never include a secret value.';

/** The task as its child receives it, with the role the caller asked for. */
export function taskPrompt(input: OrchestratorMcpDelegateTaskInput): string {
  const body =
    input.role === undefined || input.role === "general"
      ? input.task
      : `Act as the ${input.role} sub-agent for this task.\n\n${input.task}`;
  return input.isolation === "worktree" ? `${body}\n\n${WORKTREE_BROKEN_REPORT}` : body;
}
