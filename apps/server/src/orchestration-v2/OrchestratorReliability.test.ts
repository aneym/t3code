import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import {
  activeQuotaFallbackModelSelection,
  isCodexPoolHealthy,
  isQuotaFallbackMessageId,
  loadQuotaFallbackContext,
  QUOTA_FALLBACK_MESSAGE_PREFIX,
  resolveQuotaFallbackModelSelection,
} from "./QuotaFallback.ts";
import {
  ClaudeAgentSdkQueryRunnerError,
  claudeTurnStartUsageLimitError,
} from "./Adapters/ClaudeAdapterV2.ts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { preserveRunRecordedFields } from "./RecordedRunFields.ts";
import {
  classifyFailureStopReason,
  classifyInterruptStopReason,
  isQuotaErrorText,
} from "./RunStopReason.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

describe("RunStopReason", () => {
  it("classifies interrupt reasons into structured stopReason values", () => {
    assert.equal(classifyInterruptStopReason("server_restart"), "server_restart");
    assert.equal(classifyInterruptStopReason("Cancelled by user"), "user_cancel");
    assert.equal(classifyInterruptStopReason("Task cancelled by parent"), "task_cancel");
    assert.equal(classifyInterruptStopReason("Run timed out after 300s"), "timeout");
    assert.equal(classifyInterruptStopReason("quota exceeded 429"), "quota_exceeded");
    assert.equal(classifyInterruptStopReason("Replacing unaccepted run"), "steer_replace");
    assert.equal(classifyInterruptStopReason("Thread archived"), "thread_archived");
    assert.equal(classifyInterruptStopReason("Thread deleted"), "thread_deleted");
    assert.equal(
      classifyInterruptStopReason("Workspace preparation failed"),
      "workspace_preparation_failed",
    );
    assert.equal(classifyInterruptStopReason("Provider interrupted turn"), "provider_interrupt");
    assert.equal(classifyInterruptStopReason("Stopped by an agent"), "task_cancel");
    assert.equal(
      classifyInterruptStopReason(
        'Stopped by an agent: Rails closed lane "staging audit" (b92a6051f772), and it stays closed until the person reopens it. This turn stops.',
      ),
      "task_cancel",
    );
    assert.equal(
      classifyInterruptStopReason('Rails closed lane "staging audit" (b92a6051f772)'),
      "task_cancel",
    );
    assert.equal(classifyInterruptStopReason("Stopped from Rails"), "user_cancel");
    assert.equal(classifyInterruptStopReason("Stopped by user"), "user_cancel");
    assert.equal(classifyInterruptStopReason(undefined, "user_cancel"), "user_cancel");
  });

  it("classifies provider failures and quota errors", () => {
    assert.isTrue(isQuotaErrorText("RESOURCE_EXHAUSTED: quota exceeded"));
    assert.isTrue(isQuotaErrorText("HTTP 429 rate limit exceeded"));
    assert.isFalse(isQuotaErrorText("Connection reset by peer"));
    assert.isFalse(isQuotaErrorText("HTTP 429 Runaway loop breaker triggered"));
    assert.isFalse(isQuotaErrorText("You have exhausted your capacity on this model"));
    assert.isFalse(isQuotaErrorText("MODEL_CAPACITY_EXHAUSTED: capacity exhausted"));
    assert.equal(
      classifyFailureStopReason({
        class: "usage_limit",
        code: "429",
        message: "Runaway loop breaker triggered",
      }),
      "provider_error",
    );
    assert.equal(
      classifyFailureStopReason({
        class: "provider_error",
        code: "429",
        message: "You have exhausted your capacity on this model",
      }),
      "provider_error",
    );
    assert.equal(
      classifyFailureStopReason({ class: "usage_limit", code: null, message: "Quota exhausted" }),
      "quota_exceeded",
    );
    const setModel429 = new ClaudeAgentSdkQueryRunnerError({
      method: "setModel",
      cause: new Error(
        "API error: 429 10 Anthropic accounts exist, but none are selectable for claude-fable-5-2/anthropic_top; Limits reset at 2026-12-09T12:00:28+00:00 · model not changed",
      ),
    });
    const turnStartError = new ProviderAdapter.ProviderAdapterTurnStartError({
      driver: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread:set-model-429"),
      providerThreadId: ProviderThreadId.make("provider-thread:set-model-429"),
      runId: RunId.make("run:set-model-429"),
      cause: claudeTurnStartUsageLimitError(setModel429) ?? setModel429,
    });
    const turnStartFailure = makeProviderFailure({
      cause: turnStartError,
      class: "provider_error",
    });
    assert.equal(turnStartFailure.class, "usage_limit");
    assert.equal(turnStartFailure.code, "api_error_429");
    assert.equal(turnStartFailure.resetAt, "2026-12-09T12:00:28.000Z");
    assert.equal(classifyFailureStopReason(turnStartFailure), "quota_exceeded");
    assert.equal(
      classifyFailureStopReason({
        class: "provider_error",
        code: "429",
        message: "429 too many requests",
      }),
      "quota_exceeded",
    );
    assert.equal(
      classifyFailureStopReason({
        class: "transport_error",
        code: null,
        message: "Request timed out",
      }),
      "timeout",
    );
    assert.equal(
      classifyFailureStopReason({
        class: "provider_error",
        code: null,
        message: "Process exited with code 1",
      }),
      "provider_error",
    );
    assert.equal(classifyFailureStopReason(undefined), "provider_error");
  });

  it("preserves stopReason across subsequent run updates", () => {
    const now = DateTime.makeUnsafe(0);
    const current: OrchestrationV2Run = {
      id: RunId.make("run:stop-reason-preserve"),
      threadId: ThreadId.make("thread:stop-reason-preserve"),
      ordinal: 1,
      providerInstanceId: defaultInstanceId,
      modelSelection: defaultModelSelection,
      userMessageId: MessageId.make("message:stop-reason-preserve"),
      rootNodeId: NodeId.make("node:stop-reason-preserve"),
      providerThreadId: null,
      activeAttemptId: null,
      status: "interrupted",
      cancellationReason: "user_interrupt",
      stopReason: "timeout",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
    };
    const next: OrchestrationV2Run = {
      ...current,
      stopReason: undefined,
    };
    assert.equal(preserveRunRecordedFields(current, next).stopReason, "timeout");
  });
});

describe("QuotaFallback", () => {
  const projectId = ProjectId.make("project:quota-fallback");
  const agyInstanceId = ProviderInstanceId.make("antigravity-default");
  const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
  const codexInstanceId = ProviderInstanceId.make("codex-default");
  const baseSettings = {
    fallbackModelSelection: null,
    providerInstances: {
      [agyInstanceId]: {
        driver: "antigravity",
        enabled: true,
        label: "Antigravity",
      },
      [claudeInstanceId]: {
        driver: "claudeAgent",
        enabled: true,
        label: "Claude",
      },
      [codexInstanceId]: {
        driver: "codex",
        enabled: true,
        label: "Codex",
      },
    },
    projectSettingsOverrides: {},
  } as unknown as ServerSettings;

  it("prefers an enabled configured fallbackModelSelection when pool health allows it", () => {
    const configured: ModelSelection = {
      instanceId: codexInstanceId,
      model: "gpt-5.4",
      options: [],
    };
    const resolved = resolveQuotaFallbackModelSelection(
      { ...baseSettings, fallbackModelSelection: configured },
      projectId,
      { instanceId: agyInstanceId, model: "gemini-4-neon", options: [] },
    );
    assert.deepEqual(resolved, configured);
  });

  it("never routes null fallbackModelSelection into a 0-seat or unknown-health Codex pool", () => {
    const settingsWithoutClaude = {
      ...baseSettings,
      providerInstances: {
        [agyInstanceId]: baseSettings.providerInstances[agyInstanceId],
        [codexInstanceId]: baseSettings.providerInstances[codexInstanceId],
      },
    } as unknown as ServerSettings;
    assert.isNull(
      resolveQuotaFallbackModelSelection(settingsWithoutClaude, projectId, {
        instanceId: agyInstanceId,
        model: "gemini-4-neon",
        options: [],
      }),
    );
    assert.isNull(
      resolveQuotaFallbackModelSelection(
        settingsWithoutClaude,
        projectId,
        { instanceId: agyInstanceId, model: "gemini-4-neon", options: [] },
        {
          poolHealth: {
            codex: {
              usableSeats: 0,
              usableSeatsUnderFiveHourCap: 0,
              fiveHourUsedPct: 100,
              failRate24h: 0.25,
            },
          },
        },
      ),
    );
  });

  it("falls back safely to Claude Fable 5.2 when chain file is absent and Codex is unhealthy", () => {
    const laneFallback = resolveQuotaFallbackModelSelection(
      baseSettings,
      projectId,
      { instanceId: agyInstanceId, model: "gemini-4-neon", options: [] },
      {
        isLaneThread: true,
        poolHealth: {
          codex: { usableSeats: 0, fiveHourUsedPct: 100, failRate24h: 0.2 },
          claude: { usableSeats: 4 },
        },
      },
    );
    assert.deepEqual(laneFallback, {
      instanceId: claudeInstanceId,
      model: "claude-fable-5-2",
      options: [
        { id: "effort", value: "medium" },
        { id: "fastMode", value: false },
      ],
    });

    const userFallback = resolveQuotaFallbackModelSelection(
      baseSettings,
      projectId,
      { instanceId: agyInstanceId, model: "gemini-4-neon", options: [] },
      {
        isLaneThread: false,
        poolHealth: {
          codex: { usableSeats: 0, fiveHourUsedPct: 100, failRate24h: 0.2 },
          claude: { usableSeats: 4 },
        },
      },
    );
    assert.deepEqual(userFallback, {
      instanceId: claudeInstanceId,
      model: "claude-fable-5-2",
      options: [
        { id: "effort", value: "high" },
        { id: "fastMode", value: false },
      ],
    });
  });

  it("reads compiled model-fallback-chain laneChain vs chain and enforces Codex health gate", () => {
    const chainConfig = {
      chain: [
        {
          target: false,
          modelSelection: {
            instanceId: agyInstanceId,
            model: "gemini-4-neon",
            options: [{ id: "thought_level", value: "medium" }],
          },
        },
        {
          modelSelection: {
            instanceId: codexInstanceId,
            model: "sol-latest",
            options: [{ id: "reasoningEffort", value: "high" }],
          },
        },
        {
          modelSelection: {
            instanceId: claudeInstanceId,
            model: "claude-fable-5-2",
            options: [
              { id: "effort", value: "high" },
              { id: "fastMode", value: false },
            ],
          },
        },
      ],
      laneChain: [
        {
          modelSelection: {
            instanceId: claudeInstanceId,
            model: "claude-fable-5-2",
            options: [
              { id: "effort", value: "medium" },
              { id: "fastMode", value: false },
            ],
          },
        },
      ],
    };

    // Unhealthy Codex (<2 seats) skips Codex entry and picks Claude Fable 5.2.
    assert.deepEqual(
      resolveQuotaFallbackModelSelection(
        baseSettings,
        projectId,
        { instanceId: agyInstanceId, model: "gemini-4-neon", options: [] },
        {
          isLaneThread: false,
          fallbackChain: chainConfig,
          poolHealth: {
            codex: { usableSeats: 1, fiveHourUsedPct: 40, failRate24h: 0.01 },
            claude: { usableSeats: 3 },
          },
        },
      ),
      chainConfig.chain[2]!.modelSelection,
    );

    // Healthy Codex (>=2 seats under 85% 5h cap and <5% 24h fail rate) is allowed.
    assert.isTrue(
      isCodexPoolHealthy({
        usableSeats: 3,
        usableSeatsUnderFiveHourCap: 2,
        fiveHourUsedPct: 50,
        failRate24h: 0.02,
      }),
    );
    assert.isFalse(
      isCodexPoolHealthy({
        usableSeats: 3,
        usableSeatsUnderFiveHourCap: 2,
        fiveHourUsedPct: 85,
        failRate24h: 0.02,
      }),
    );
    assert.isFalse(
      isCodexPoolHealthy({
        usableSeats: 3,
        usableSeatsUnderFiveHourCap: 2,
        fiveHourUsedPct: 40,
        failRate24h: 0.05,
      }),
    );
    assert.deepEqual(
      resolveQuotaFallbackModelSelection(
        baseSettings,
        projectId,
        { instanceId: agyInstanceId, model: "gemini-4-neon", options: [] },
        {
          isLaneThread: false,
          fallbackChain: chainConfig,
          poolHealth: {
            codex: {
              usableSeats: 2,
              usableSeatsUnderFiveHourCap: 2,
              fiveHourUsedPct: 45,
              failRate24h: 0.02,
            },
          },
        },
      ),
      chainConfig.chain[1]!.modelSelection,
    );

    // Lane threads follow laneChain.
    assert.deepEqual(
      resolveQuotaFallbackModelSelection(
        baseSettings,
        projectId,
        { instanceId: agyInstanceId, model: "gemini-4-neon", options: [] },
        {
          isLaneThread: true,
          fallbackChain: chainConfig,
          poolHealth: {
            codex: {
              usableSeats: 3,
              usableSeatsUnderFiveHourCap: 3,
              fiveHourUsedPct: 20,
              failRate24h: 0.01,
            },
            claude: { usableSeats: 3 },
          },
        },
      ),
      chainConfig.laneChain[0]!.modelSelection,
    );
  });

  it("keeps visual taskClass fallback strictly within Claude", () => {
    for (const taskClass of ["visual_docs_ui", "visual_ui"]) {
      const resolved = resolveQuotaFallbackModelSelection(
        baseSettings,
        projectId,
        {
          instanceId: claudeInstanceId,
          model: "claude-fable-5-2",
          options: [
            { id: "effort", value: "high" },
            { id: "fastMode", value: false },
          ],
        },
        {
          taskClass,
          poolHealth: {
            claude: { usableSeats: 2 },
            gemini: { usableNow: true },
            codex: {
              usableSeats: 4,
              usableSeatsUnderFiveHourCap: 4,
              fiveHourUsedPct: 10,
              failRate24h: 0,
            },
          },
        },
      );
      assert.deepEqual(resolved, {
        instanceId: claudeInstanceId,
        model: "claude-opus-5-5",
        options: [
          { id: "effort", value: "high" },
          { id: "fastMode", value: false },
        ],
      });
    }
  });

  it("falls back claude-fable-5-2 to claude-opus-5-5 at the same effort for any taskClass and never falls back to Neon or Sol", () => {
    const fallbackChain = {
      chains: {
        fable: [
          {
            modelSelection: {
              instanceId: claudeInstanceId,
              model: "claude-fable-5-2",
              options: [
                { id: "effort", value: "medium" },
                { id: "fastMode", value: false },
              ],
            },
          },
          {
            modelSelection: {
              instanceId: claudeInstanceId,
              model: "claude-opus-5-5",
              options: [
                { id: "effort", value: "high" },
                { id: "fastMode", value: false },
              ],
            },
          },
        ],
        opus: [
          {
            modelSelection: {
              instanceId: claudeInstanceId,
              model: "claude-opus-5-5",
              options: [
                { id: "effort", value: "high" },
                { id: "fastMode", value: false },
              ],
            },
          },
          {
            modelSelection: {
              instanceId: claudeInstanceId,
              model: "claude-fable-5-2",
              options: [
                { id: "effort", value: "medium" },
                { id: "fastMode", value: false },
              ],
            },
          },
          {
            modelSelection: {
              instanceId: agyInstanceId,
              model: "gemini-4-neon",
              options: [{ id: "thought_level", value: "medium" }],
            },
          },
        ],
      },
    };
    const healthyNonFablePools = {
      claude: { usableSeats: 7, fableUsableSeats: 0 },
      gemini: { usableNow: true },
      codex: {
        usableSeats: 4,
        usableSeatsUnderFiveHourCap: 4,
        fiveHourUsedPct: 10,
        failRate24h: 0,
      },
    };

    for (const [taskClass, effort] of [
      ["daily_coord_exec", "medium"],
      ["review_eval_judge", "high"],
      ["visual_docs_ui", "medium"],
      ["visual_docs_ui", "low"],
      [undefined, "medium"],
    ] as const) {
      const resolved = resolveQuotaFallbackModelSelection(
        baseSettings,
        projectId,
        {
          instanceId: claudeInstanceId,
          model: "claude-fable-5-2",
          options: [
            { id: "effort", value: effort },
            { id: "fastMode", value: false },
          ],
        },
        {
          isLaneThread: true,
          ...(taskClass === undefined ? {} : { taskClass }),
          fallbackChain,
          poolHealth: healthyNonFablePools,
        },
      );
      assert.deepEqual(resolved, {
        instanceId: claudeInstanceId,
        model: "claude-opus-5-5",
        options: [
          { id: "effort", value: effort },
          { id: "fastMode", value: false },
        ],
      });
    }

    // Even when Claude pool is completely down or settings.fallbackModelSelection is Neon,
    // claude-fable-5-2 must never fall back to Neon, Hydrogen, or Sol.
    assert.isNull(
      resolveQuotaFallbackModelSelection(
        {
          ...baseSettings,
          fallbackModelSelection: {
            instanceId: agyInstanceId,
            model: "gemini-4-neon",
            options: [{ id: "thought_level", value: "medium" }],
          },
        },
        projectId,
        {
          instanceId: claudeInstanceId,
          model: "claude-fable-5-2",
          options: [
            { id: "effort", value: "medium" },
            { id: "fastMode", value: false },
          ],
        },
        {
          isLaneThread: true,
          taskClass: "daily_coord_exec",
          fallbackChain,
          poolHealth: {
            ...healthyNonFablePools,
            claude: { usableSeats: 0, fableUsableSeats: 0 },
          },
        },
      ),
    );

    // General non-Fable fallback behavior remains intact for non-visual Opus failures.
    assert.deepEqual(
      resolveQuotaFallbackModelSelection(
        baseSettings,
        projectId,
        {
          instanceId: claudeInstanceId,
          model: "claude-opus-5-5",
          options: [
            { id: "effort", value: "high" },
            { id: "fastMode", value: false },
          ],
        },
        {
          isLaneThread: true,
          taskClass: "daily_coord_exec",
          fallbackChain,
          poolHealth: healthyNonFablePools,
        },
      ),
      {
        instanceId: agyInstanceId,
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "medium" }],
      },
    );
  });

  it.effect(
    "reads fable_weekly_headroom_pct from headroom.json so Neon skips exhausted Fable straight to Opus",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-quota-fable-headroom-" });
        const stateDir = path.join(dir, "state");
        const exportDir = path.join(dir, "exports");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.makeDirectory(exportDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(stateDir, "model-fallback-chain.json"),
          JSON.stringify({
            schema: "model-fallback-chain/1",
            chains: {
              neon: [
                {
                  providerInstanceId: agyInstanceId,
                  model: "gemini-4-neon",
                  options: [{ id: "thought_level", value: "medium" }],
                },
                {
                  providerInstanceId: claudeInstanceId,
                  model: "claude-fable-5-2",
                  options: [
                    { id: "effort", value: "medium" },
                    { id: "fastMode", value: false },
                  ],
                },
                {
                  providerInstanceId: claudeInstanceId,
                  model: "claude-opus-5-5",
                  options: [
                    { id: "effort", value: "high" },
                    { id: "fastMode", value: false },
                  ],
                },
              ],
              fable: [
                {
                  providerInstanceId: claudeInstanceId,
                  model: "claude-fable-5-2",
                  options: [
                    { id: "effort", value: "medium" },
                    { id: "fastMode", value: false },
                  ],
                },
                {
                  providerInstanceId: claudeInstanceId,
                  model: "claude-opus-5-5",
                  options: [
                    { id: "effort", value: "high" },
                    { id: "fastMode", value: false },
                  ],
                },
              ],
            },
          }),
        );
        yield* fs.writeFileString(
          path.join(exportDir, "headroom.json"),
          JSON.stringify({
            pool_summary: { usable_now: ["seat-1", "seat-2"] },
            accounts_now: [
              {
                account: "seat-1",
                usable_now: true,
                fable_weekly_used_pct: 100.0,
                fable_weekly_headroom_pct: 0.0,
                fable_resets: "2099-01-01T00:00:00Z",
              },
              {
                account: "seat-2",
                usable_now: true,
                fable_weekly_used_pct: 100.0,
                fable_weekly_headroom_pct: 0.0,
                fable_resets: "2099-01-01T00:00:00Z",
              },
            ],
          }),
        );
        yield* fs.writeFileString(
          path.join(exportDir, "gemini.json"),
          JSON.stringify({ plans: [{ usable_now: true }] }),
        );
        const loaded = yield* loadQuotaFallbackContext({ stateDir, agentLbExportDir: exportDir });
        assert.equal(loaded.poolHealth.claude?.usableSeats, 2);
        assert.equal(loaded.poolHealth.claude?.fableUsableSeats, 0);

        assert.deepEqual(
          resolveQuotaFallbackModelSelection(
            baseSettings,
            projectId,
            { instanceId: agyInstanceId, model: "gemini-4-neon", options: [] },
            { isLaneThread: true, taskClass: "daily_coord_exec", ...loaded },
          ),
          {
            instanceId: claudeInstanceId,
            model: "claude-opus-5-5",
            options: [
              { id: "effort", value: "high" },
              { id: "fastMode", value: false },
            ],
          },
        );

        assert.deepEqual(
          resolveQuotaFallbackModelSelection(
            baseSettings,
            projectId,
            {
              instanceId: claudeInstanceId,
              model: "claude-fable-5-2",
              options: [
                { id: "effort", value: "medium" },
                { id: "fastMode", value: false },
              ],
            },
            { isLaneThread: true, taskClass: "daily_coord_exec", ...loaded },
          ),
          {
            instanceId: claudeInstanceId,
            model: "claude-opus-5-5",
            options: [
              { id: "effort", value: "medium" },
              { id: "fastMode", value: false },
            ],
          },
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("loads model-fallback-chain.json and Agent LB pool health exports cleanly", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-quota-fallback-" });
      const stateDir = path.join(dir, "state");
      const exportDir = path.join(dir, "exports");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.makeDirectory(exportDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(stateDir, "model-fallback-chain.json"),
        JSON.stringify({
          laneChain: [
            {
              modelSelection: {
                instanceId: "claudeAgent",
                model: "claude-fable-5-2",
                options: [
                  { id: "effort", value: "medium" },
                  { id: "fastMode", value: false },
                ],
              },
            },
          ],
        }),
      );
      yield* fs.writeFileString(
        path.join(exportDir, "codex.json"),
        JSON.stringify({ plans: [{ status: "quota_exhausted", five_hour_used_pct: 100 }] }),
      );
      yield* fs.writeFileString(
        path.join(exportDir, "headroom.json"),
        JSON.stringify({ pool_summary: { usable_now: ["seat-1", "seat-2"] } }),
      );
      yield* fs.writeFileString(
        path.join(exportDir, "gemini.json"),
        JSON.stringify({ plans: [{ usable_now: true }] }),
      );
      const loaded = yield* loadQuotaFallbackContext({ stateDir, agentLbExportDir: exportDir });
      assert.equal(loaded.fallbackChain?.laneChain?.length, 1);
      assert.equal(loaded.poolHealth.codex?.usableSeats, 0);
      assert.equal(loaded.poolHealth.claude?.usableSeats, 2);
      assert.equal(loaded.poolHealth.gemini?.usableNow, true);

      yield* fs.writeFileString(
        path.join(stateDir, "model-fallback-chain.json"),
        JSON.stringify({
          schema: "model-fallback-chain/1",
          chains: {
            neon: [
              {
                providerInstanceId: agyInstanceId,
                model: "gemini-4-neon",
                options: [{ id: "thought_level", value: "medium" }],
              },
              {
                providerInstanceId: codexInstanceId,
                model: "sol-latest",
                options: [{ id: "reasoningEffort", value: "high" }],
              },
              {
                providerInstanceId: claudeInstanceId,
                model: "claude-fable-5-2",
                options: [
                  { id: "effort", value: "medium" },
                  { id: "fastMode", value: false },
                ],
              },
            ],
          },
        }),
      );
      yield* fs.writeFileString(
        path.join(exportDir, "codex.json"),
        JSON.stringify({
          health: { fallback_eligible: false, auth_healthy: false },
          plans: [
            { status: "active", stale: false, five_hour_used_pct: 20, weekly_used_pct: 30 },
            { status: "active", stale: false, five_hour_used_pct: 20, weekly_used_pct: 30 },
          ],
        }),
      );
      const loadedV1 = yield* loadQuotaFallbackContext({ stateDir, agentLbExportDir: exportDir });
      assert.equal(loadedV1.fallbackChain?.chains?.neon?.length, 3);
      assert.equal(loadedV1.poolHealth.codex?.fallbackEligible, false);
      assert.isFalse(isCodexPoolHealthy(loadedV1.poolHealth.codex));
      const resolvedV1 = resolveQuotaFallbackModelSelection(
        baseSettings,
        projectId,
        { instanceId: agyInstanceId, model: "gemini-4-neon", options: [] },
        loadedV1,
      );
      assert.deepEqual(resolvedV1, {
        instanceId: claudeInstanceId,
        model: "claude-fable-5-2",
        options: [
          { id: "effort", value: "medium" },
          { id: "fastMode", value: false },
        ],
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("returns null when already on the fallback selection and flags fallback message IDs", () => {
    const codexSelection: ModelSelection = {
      instanceId: codexInstanceId,
      model: "sol-latest",
      options: [{ id: "reasoningEffort", value: "high" }],
    };
    assert.isNull(
      resolveQuotaFallbackModelSelection(
        { ...baseSettings, fallbackModelSelection: codexSelection },
        projectId,
        codexSelection,
      ),
    );
    assert.isTrue(isQuotaFallbackMessageId(`${QUOTA_FALLBACK_MESSAGE_PREFIX}run:1`));
    assert.isFalse(isQuotaFallbackMessageId("message:regular"));
  });

  it("keeps follow-up turns on the active quota fallback instead of bouncing back to the rate-limited pinned model", () => {
    const fableSelection: ModelSelection = {
      instanceId: claudeInstanceId,
      model: "claude-fable-5-2",
      options: [
        { id: "effort", value: "medium" },
        { id: "fastMode", value: false },
      ],
    };
    const opusSelection: ModelSelection = {
      instanceId: claudeInstanceId,
      model: "claude-opus-5-5",
      options: [
        { id: "effort", value: "medium" },
        { id: "fastMode", value: false },
      ],
    };
    const failedFableRun = {
      ordinal: 1,
      status: "failed" as const,
      stopReason: "quota_exceeded" as const,
      userMessageId: MessageId.make("message:initial"),
      modelSelection: fableSelection,
    };
    const fallbackOpusRun = {
      ordinal: 2,
      status: "completed" as const,
      userMessageId: MessageId.make(`${QUOTA_FALLBACK_MESSAGE_PREFIX}run:1`),
      modelSelection: opusSelection,
    };
    assert.deepEqual(
      activeQuotaFallbackModelSelection([failedFableRun, fallbackOpusRun], fableSelection),
      opusSelection,
    );
    const followUpOpusRun = {
      ordinal: 3,
      status: "completed" as const,
      userMessageId: MessageId.make("message:follow-up"),
      modelSelection: opusSelection,
    };
    assert.deepEqual(
      activeQuotaFallbackModelSelection(
        [failedFableRun, fallbackOpusRun, followUpOpusRun],
        fableSelection,
      ),
      opusSelection,
    );
    assert.isNull(
      activeQuotaFallbackModelSelection(
        [
          failedFableRun,
          { ...fallbackOpusRun, status: "failed" as const, stopReason: "quota_exceeded" as const },
        ],
        fableSelection,
      ),
    );
    assert.isNull(
      activeQuotaFallbackModelSelection([failedFableRun, fallbackOpusRun], {
        instanceId: agyInstanceId,
        model: "gemini-4-neon",
        options: [],
      }),
    );
  });

  it("preserves role and taskClass in preserveRunRecordedFields", () => {
    const now = DateTime.makeUnsafe("2026-12-04T18:00:00.000Z");
    const existing = {
      id: RunId.make("run:recorded-fields"),
      threadId: ThreadId.make("thread:recorded-fields"),
      ordinal: 1,
      providerInstanceId: agyInstanceId,
      modelSelection: { instanceId: agyInstanceId, model: "gemini-4-neon" },
      providerThreadId: null,
      userMessageId: MessageId.make("msg:recorded-fields"),
      rootNodeId: null,
      activeAttemptId: null,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
      role: "review",
      taskClass: "review_judge",
    } as OrchestrationV2Run;
    const next = {
      ...existing,
      status: "completed",
      completedAt: now,
      role: undefined,
      taskClass: undefined,
    } as OrchestrationV2Run;
    const merged = preserveRunRecordedFields(existing, next);
    assert.equal(merged.role, "review");
    assert.equal(merged.taskClass, "review_judge");
  });
});

const driver = ProviderDriverKind.make("codex");
const defaultInstanceId = ProviderInstanceId.make("codex");
const defaultModelSelection = {
  instanceId: defaultInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;

const layerPlatformTest = Layer.merge(
  NodeServices.layer,
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestrator-reliability-",
});

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(
    VcsDriverRegistry.layer.pipe(
      Layer.provide(VcsProcess.layer),
      Layer.provide(layerServerConfig),
      Layer.provide(layerPlatformTest),
    ),
  ),
);

const orchestrationAdapter = {
  instanceId: defaultInstanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by reliability tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const providerInstance = {
  instanceId: defaultInstanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:reliability-test",
  },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const layerReliabilityTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provideMerge(RuntimeLayer.layerProjectService),
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(ProviderTurnStartServiceTestkit.layer),
  Layer.provide(
    Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
      peek: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      request: () => Effect.void,
      readRepositoryIdentity: () => Effect.succeed(null),
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      invalidate: () => Effect.void,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettingsService.layerTest()),
  Layer.provide(
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) =>
        Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
      listInstances: Effect.succeed([providerInstance]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(layerPlatformTest),
);

it.layer(layerReliabilityTest)("orchestrator reliability guards", (it) => {
  it.effect("delivers a completed app_owned child to the rolled-over continuation parent run", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:rollover-delivery");
      const parentThreadId = ThreadId.make("thread:rollover-parent");
      const childThreadId = ThreadId.make("thread:rollover-child");
      const stoppedParentRunId = RunId.make("run:rollover-parent-1");
      const continuationParentRunId = RunId.make("run:rollover-parent-2");
      const childRunId = RunId.make("run:rollover-child-1");
      const parentRootNodeId = NodeId.make("node:rollover-parent-root");
      const childTaskId = NodeId.make("node:rollover-child-task");
      const childRootNodeId = NodeId.make("node:rollover-child-root");

      yield* projects.create({
        commandId: CommandId.make("cmd:rollover-project"),
        projectId,
        title: "Rollover delivery",
        workspaceRoot: "/workspace/rollover-delivery",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd:rollover-parent-thread"),
        threadId: parentThreadId,
        projectId,
        title: "Parent",
        modelSelection: defaultModelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* sink.write({
        events: [
          {
            id: EventId.make("ev:rollover-child-thread"),
            type: "thread.created",
            threadId: childThreadId,
            occurredAt: now,
            payload: {
              createdBy: "agent",
              creationSource: "server",
              id: childThreadId,
              projectId,
              title: "Child",
              providerInstanceId: defaultInstanceId,
              modelSelection: defaultModelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: {
                parentThreadId,
                relationshipToParent: "subagent",
                rootThreadId: parentThreadId,
              },
              forkedFrom: { type: "node", nodeId: childTaskId },
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          },
          {
            id: EventId.make("ev:parent-run-1"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: stoppedParentRunId,
            nodeId: parentRootNodeId,
            providerInstanceId: defaultInstanceId,
            occurredAt: now,
            payload: {
              id: stoppedParentRunId,
              threadId: parentThreadId,
              ordinal: 1,
              providerInstanceId: defaultInstanceId,
              modelSelection: defaultModelSelection,
              userMessageId: MessageId.make("msg:parent-1"),
              rootNodeId: parentRootNodeId,
              providerThreadId: null,
              activeAttemptId: null,
              status: "cancelled",
              cancellationReason: "server_restart",
              stopReason: "server_restart",
              delegatedCompletion: {
                disposition: "stopped",
                nextGeneration: 1,
                delivery: null,
              },
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make("ev:parent-run-2"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: continuationParentRunId,
            nodeId: parentRootNodeId,
            providerInstanceId: defaultInstanceId,
            occurredAt: now,
            payload: {
              id: continuationParentRunId,
              threadId: parentThreadId,
              ordinal: 2,
              providerInstanceId: defaultInstanceId,
              modelSelection: defaultModelSelection,
              userMessageId: MessageId.make("msg:parent-2"),
              rootNodeId: parentRootNodeId,
              providerThreadId: null,
              activeAttemptId: null,
              status: "completed",
              restartContinuationOfRunId: stoppedParentRunId,
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make("ev:parent-subagent"),
            type: "subagent.updated",
            threadId: parentThreadId,
            runId: stoppedParentRunId,
            nodeId: childTaskId,
            driver,
            providerInstanceId: defaultInstanceId,
            occurredAt: now,
            payload: {
              id: childTaskId,
              threadId: parentThreadId,
              runId: stoppedParentRunId,
              parentNodeId: parentRootNodeId,
              origin: "app_owned",
              createdBy: "agent",
              driver,
              providerInstanceId: defaultInstanceId,
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: null,
              title: "Worker",
              model: null,
              prompt: "Do work",
              status: "running",
              completionWake: "always",
              completionDelivery: { state: "pending", observedByRunId: null },
              result: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("ev:child-run-completed"),
            type: "run.updated",
            threadId: childThreadId,
            runId: childRunId,
            nodeId: childRootNodeId,
            providerInstanceId: defaultInstanceId,
            occurredAt: now,
            payload: {
              id: childRunId,
              threadId: childThreadId,
              ordinal: 1,
              providerInstanceId: defaultInstanceId,
              modelSelection: defaultModelSelection,
              userMessageId: MessageId.make("msg:child-1"),
              rootNodeId: childRootNodeId,
              providerThreadId: null,
              activeAttemptId: null,
              status: "completed",
              delegatedTaskId: childTaskId,
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });

      yield* orchestrator.recoverDelegatedTasks;
      const projection = yield* orchestrator.getThreadProjection(parentThreadId);
      const task = projection.subagents.find((row) => row.id === childTaskId);
      const continuationRun = projection.runs.find((row) => row.id === continuationParentRunId);

      assert.equal(task?.status, "completed");
      assert.equal(task?.completionDelivery?.state, "claimed");
      assert.deepEqual(continuationRun?.delegatedCompletion?.delivery?.taskIds, [childTaskId]);
    }),
  );

  it.effect("emits structured stopReason on queued-run.cancel", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:stop-reason-cancel");
      const threadId = ThreadId.make("thread:stop-reason-cancel");
      const activeRunId = RunId.make("run:stop-reason-active");
      const queuedRunId = RunId.make("run:stop-reason-queued");

      yield* projects.create({
        commandId: CommandId.make("cmd:stop-reason-project"),
        projectId,
        title: "Cancel test",
        workspaceRoot: "/workspace/stop-reason-cancel",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("cmd:cancel-thread"),
        threadId,
        projectId,
        title: "Cancel test",
        modelSelection: defaultModelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      yield* sink.write({
        events: [
          {
            id: EventId.make("ev:cancel-active"),
            type: "run.updated",
            threadId,
            runId: activeRunId,
            nodeId: NodeId.make("node:cancel-active"),
            providerInstanceId: defaultInstanceId,
            occurredAt: now,
            payload: {
              id: activeRunId,
              threadId,
              ordinal: 1,
              providerInstanceId: defaultInstanceId,
              modelSelection: defaultModelSelection,
              userMessageId: MessageId.make("msg:cancel-active"),
              rootNodeId: NodeId.make("node:cancel-active"),
              providerThreadId: null,
              activeAttemptId: null,
              status: "running",
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make("ev:cancel-queued"),
            type: "run.updated",
            threadId,
            runId: queuedRunId,
            nodeId: NodeId.make("node:cancel-queued"),
            providerInstanceId: defaultInstanceId,
            occurredAt: now,
            payload: {
              id: queuedRunId,
              threadId,
              ordinal: 2,
              providerInstanceId: defaultInstanceId,
              modelSelection: defaultModelSelection,
              userMessageId: MessageId.make("msg:cancel-queued"),
              rootNodeId: NodeId.make("node:cancel-queued"),
              providerThreadId: null,
              activeAttemptId: null,
              status: "queued",
              queuePosition: 1,
              requestedAt: now,
              startedAt: null,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });

      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cmd:cancel-queued"),
        threadId,
        runId: queuedRunId,
      });

      const projection = yield* orchestrator.getThreadProjection(threadId);
      const cancelled = projection.runs.find((row) => row.id === queuedRunId);
      assert.equal(cancelled?.status, "cancelled");
      assert.equal(cancelled?.stopReason, "user_cancel");
    }),
  );
});
