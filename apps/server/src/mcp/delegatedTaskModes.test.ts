import { expect, it } from "@effect/vitest";
import {
  type OrchestratorMcpDelegateTaskInput,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import {
  assertDelegatedTaskTargetAllowed,
  resolveDelegatedTaskClass,
  resolveDelegationTarget,
} from "./delegatedTaskModes.ts";

const neon = {
  instanceId: ProviderInstanceId.make("gemini"),
  model: "gemini-4-neon",
  options: [{ id: "thought_level", value: "high" }],
};
const astra = {
  providerInstanceId: ProviderInstanceId.make("codex"),
  model: "gpt-6.3-astra",
};

it.effect("allows Astra or explicit Fable for design and visual task classes", () =>
  Effect.gen(function* () {
    for (const input of [{ role: "design" }, { taskClass: "visual_docs_ui" }] as const) {
      const taskClass = resolveDelegatedTaskClass(input);
      const parent = { instanceId: ProviderInstanceId.make("claude"), model: "claude-fable-5-2" };
      expect(
        yield* resolveDelegationTarget({ ...input, task: "Design" }, parent, Effect.succeed(true)),
      ).toEqual({
        ...astra,
        options: [{ id: "reasoningEffort", value: "medium" }],
      });
      yield* assertDelegatedTaskTargetAllowed(taskClass, { driver: "codex", ...astra });
      yield* assertDelegatedTaskTargetAllowed(taskClass, {
        driver: "claudeAgent",
        model: "claude-fable-5-2",
      });
      const error = yield* Effect.flip(
        assertDelegatedTaskTargetAllowed(taskClass, { driver: "antigravity", model: neon.model }),
      );
      expect(error.code).toBe("invalid_request");
    }
  }),
);

it.effect("routes omitted and partial Neon worker targets with role-specific effort", () =>
  Effect.gen(function* () {
    for (const role of [
      "implementation",
      "review",
      "research",
      "design",
      "test",
      "general",
      undefined,
    ] as const) {
      const input: OrchestratorMcpDelegateTaskInput = {
        task: "Inspect",
        ...(role ? { role } : {}),
      };
      const value = role === "implementation" || role === "review" ? "high" : "medium";
      expect(yield* resolveDelegationTarget(input, neon, Effect.succeed(true))).toEqual({
        ...astra,
        options: [{ id: "reasoningEffort", value }],
      });
    }
    const target = { options: [{ id: "reasoningEffort", value: "low" }] };
    expect(
      yield* resolveDelegationTarget(
        { task: "Check", role: "review", target },
        { ...neon, model: "gemini-4-neon-xhigh" },
        Effect.succeed(true),
      ),
    ).toEqual({ ...astra, ...target });
    expect(
      yield* resolveDelegationTarget({ task: "Check" }, neon, Effect.succeed(false)),
    ).toBeUndefined();
  }),
);

it.effect("keeps explicit Neon medium coordinators and non-Neon inheritance", () =>
  Effect.gen(function* () {
    const target = {
      providerInstanceId: neon.instanceId,
      driverKind: ProviderDriverKind.make("antigravity"),
      model: neon.model,
      options: [{ id: "thought_level", value: "medium" }],
    };
    const noLookup = Effect.die("unexpected availability check");
    const input = { task: "Coordinate", taskClass: "coordinator", target };
    expect(yield* resolveDelegationTarget(input, neon, noLookup)).toEqual(target);
    yield* assertDelegatedTaskTargetAllowed(resolveDelegatedTaskClass(input), target);
    for (const parent of [
      { instanceId: astra.providerInstanceId, model: "gpt-5.4" },
      { instanceId: ProviderInstanceId.make("claude"), model: "claude-fable-5-2" },
    ]) {
      expect(
        yield* resolveDelegationTarget({ task: "Check", role: "implementation" }, parent, noLookup),
      ).toBeUndefined();
    }
  }),
);

it.effect("rejects high-effort Neon worker options and model suffixes", () =>
  Effect.gen(function* () {
    for (const target of [
      neon,
      { model: "gemini-4-neon-xhigh" },
      { model: neon.model, options: [{ id: "thinkingLevel", value: "xhigh" }] },
    ]) {
      const failure = yield* Effect.flip(
        assertDelegatedTaskTargetAllowed("hard_code_debug", target),
      );
      expect(failure.code).toBe("invalid_request");
    }
  }),
);
