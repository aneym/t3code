import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { assertNotClosedChildFollowup } from "./closedChildGuard.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";

const ENV_ID = EnvironmentId.make("env:local");
const PARENT_THREAD_ID = ThreadId.make("thread:parent");
const CHILD_THREAD_ID = ThreadId.make("thread:child");
const TOP_LEVEL_THREAD_ID = ThreadId.make("thread:worker");

function makeTarget(
  overrides: Partial<
    Pick<
      OrchestrationV2ThreadProjection["thread"],
      "id" | "title" | "lineage" | "settledOverride" | "unsettledAt"
    >
  > = {},
): Pick<
  OrchestrationV2ThreadProjection["thread"],
  "id" | "title" | "lineage" | "settledOverride" | "unsettledAt"
> {
  return {
    id: CHILD_THREAD_ID,
    title: "Closed audit child",
    lineage: {
      rootThreadId: PARENT_THREAD_ID,
      parentThreadId: PARENT_THREAD_ID,
      relationshipToParent: "subagent",
    },
    settledOverride: null,
    unsettledAt: null,
    ...overrides,
  };
}

function makeAgentScope(): McpInvocationScope {
  return {
    environmentId: ENV_ID,
    requestNamespace: "agent:parent",
    issuedAt: 0,
    capabilities: new Set(["orchestration"]),
    client: undefined,
    thread: {
      threadId: PARENT_THREAD_ID,
      providerSessionId: "provider-session:test",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
  };
}

function makeLinkedAgentScope(): McpInvocationScope {
  return {
    environmentId: ENV_ID,
    requestNamespace: "linked:remote",
    issuedAt: 0,
    capabilities: new Set(["orchestration"]),
    thread: undefined,
    client: {
      sessionId: "session:peer-1",
      label: "remote-peer",
      access: "full-access",
      linked: true,
      sender: {
        threadId: PARENT_THREAD_ID,
        environmentId: EnvironmentId.make("env:remote"),
        environmentLabel: "remote",
      },
    },
  };
}

function makeBridgeScope(): McpInvocationScope {
  return {
    environmentId: ENV_ID,
    requestNamespace: "oauth:rails-bridge",
    issuedAt: 0,
    capabilities: new Set(["orchestration"]),
    thread: undefined,
    client: {
      sessionId: "session:rails-bridge",
      label: "rails-bridge",
      access: "full-access",
      linked: false,
    },
  };
}

describe("assertNotClosedChildFollowup", () => {
  it.effect(
    "rejects local agent follow-up when host rails-closed-lanes marks the thread closed with open parent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-closed-child-" });
        const closedDir = path.join(dir, "rails-closed-lanes");
        yield* fs.makeDirectory(closedDir, { recursive: true });
        const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
        yield* fs.writeFileString(
          path.join(closedDir, "agent-main.json"),
          JSON.stringify({
            updated_at: "2026-12-22T11:59:00.000Z",
            threads: {
              [TOP_LEVEL_THREAD_ID]: {
                lane: "ln_worker_closed",
                title: "Finished worker lane",
                state: "done",
                closed_at: "2026-12-22T11:55:00.000Z",
                parent_lane: "ln_parent_open",
                parent_title: "Open parent project",
                parent_open: true,
              },
            },
          }),
        );

        const exit = yield* Effect.exit(
          assertNotClosedChildFollowup({
            scope: makeAgentScope(),
            target: makeTarget({
              id: TOP_LEVEL_THREAD_ID,
              title: "Finished worker lane",
              lineage: {
                rootThreadId: TOP_LEVEL_THREAD_ID,
                parentThreadId: null,
                relationshipToParent: null,
              },
            }),
            stateDir: dir,
            nowMs,
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const failure = exit.cause.reasons[0];
          expect(failure?._tag).toBe("Fail");
          if (failure?._tag === "Fail") {
            expect(failure.error.code).toBe("thread_not_sendable");
            expect(failure.error.message).toContain("ln_worker_closed");
            expect(failure.error.message).toContain("ln_parent_open");
            expect(failure.error.message).toContain("Open parent project");
          }
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects remote linked agent follow-up to a settled subagent thread even without local rails-closed-lanes file",
    () =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          assertNotClosedChildFollowup({
            scope: makeLinkedAgentScope(),
            target: makeTarget({ settledOverride: "settled" }),
            stateDir: "/nonexistent/state-dir",
            nowMs: Date.parse("2026-12-22T12:00:00.000Z"),
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const failure = exit.cause.reasons[0];
          expect(failure?._tag).toBe("Fail");
          if (failure?._tag === "Fail") {
            expect(failure.error.code).toBe("thread_not_sendable");
            expect(failure.error.message).toContain(PARENT_THREAD_ID);
          }
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows open active subagent follow-ups (control)", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        assertNotClosedChildFollowup({
          scope: makeAgentScope(),
          target: makeTarget({ settledOverride: null }),
          stateDir: "/nonexistent/state-dir",
          nowMs: Date.parse("2026-12-22T12:00:00.000Z"),
        }),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "allows non-agent bridge / owner OAuth sends even when thread is closed or settled (control)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-closed-bridge-" });
        const closedDir = path.join(dir, "rails-closed-lanes");
        yield* fs.makeDirectory(closedDir, { recursive: true });
        const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
        yield* fs.writeFileString(
          path.join(closedDir, "agent-main.json"),
          JSON.stringify({
            threads: {
              [CHILD_THREAD_ID]: {
                lane: "ln_child",
                title: "Closed child",
                state: "done",
                closed_at: "2026-12-22T11:55:00.000Z",
                parent_lane: "ln_parent",
                parent_open: true,
              },
            },
          }),
        );
        const exit = yield* Effect.exit(
          assertNotClosedChildFollowup({
            scope: makeBridgeScope(),
            target: makeTarget({ settledOverride: "settled" }),
            stateDir: dir,
            nowMs,
          }),
        );
        expect(Exit.isSuccess(exit)).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows agent follow-up after person explicitly unsettled the thread after close", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-closed-reopen-" });
      const closedDir = path.join(dir, "rails-closed-lanes");
      yield* fs.makeDirectory(closedDir, { recursive: true });
      const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
      yield* fs.writeFileString(
        path.join(closedDir, "agent-main.json"),
        JSON.stringify({
          threads: {
            [CHILD_THREAD_ID]: {
              lane: "ln_child",
              title: "Reopened child",
              state: "done",
              closed_at: "2026-12-22T11:50:00.000Z",
              parent_lane: "ln_parent",
              parent_open: true,
            },
          },
        }),
      );
      const exit = yield* Effect.exit(
        assertNotClosedChildFollowup({
          scope: makeAgentScope(),
          target: makeTarget({
            settledOverride: "active",
            unsettledAt: DateTime.makeUnsafe("2026-12-22T11:55:00.000Z"),
          }),
          stateDir: dir,
          nowMs,
        }),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores expired closed-lane entries older than 24 hours", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-closed-expired-" });
      const closedDir = path.join(dir, "rails-closed-lanes");
      yield* fs.makeDirectory(closedDir, { recursive: true });
      const nowMs = Date.parse("2026-12-23T12:00:00.000Z");
      yield* fs.writeFileString(
        path.join(closedDir, "agent-main.json"),
        JSON.stringify({
          threads: {
            [TOP_LEVEL_THREAD_ID]: {
              lane: "ln_old",
              title: "Old closed lane",
              state: "done",
              closed_at: "2026-12-22T11:00:00.000Z",
              parent_lane: "ln_parent",
              parent_open: true,
            },
          },
        }),
      );
      const exit = yield* Effect.exit(
        assertNotClosedChildFollowup({
          scope: makeAgentScope(),
          target: makeTarget({
            id: TOP_LEVEL_THREAD_ID,
            lineage: {
              rootThreadId: TOP_LEVEL_THREAD_ID,
              parentThreadId: null,
              relationshipToParent: null,
            },
          }),
          stateDir: dir,
          nowMs,
        }),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
