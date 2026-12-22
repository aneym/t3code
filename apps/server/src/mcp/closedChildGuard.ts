import { type OrchestrationV2ThreadProjection, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { mcpMessageSender } from "./messageSender.ts";

const CLOSED_LANES_DIR = "rails-closed-lanes";
const CLOSED_LANE_TTL_MS = 24 * 60 * 60 * 1_000;

interface ClosedLaneEntry {
  readonly lane: string;
  readonly title: string | null;
  readonly state: string | null;
  readonly closedAtMs: number;
  readonly parentLane: string | null;
  readonly parentTitle: string | null;
  readonly parentOpen: boolean;
}

function parseClosedLaneEntry(raw: unknown): ClosedLaneEntry | null {
  if (raw === null || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.lane !== "string" || record.lane.trim().length === 0) return null;
  if (typeof record.closed_at !== "string") return null;
  const closedAtMs = Date.parse(record.closed_at);
  if (!Number.isFinite(closedAtMs)) return null;
  return {
    lane: record.lane.trim(),
    title: typeof record.title === "string" && record.title.trim() ? record.title.trim() : null,
    state: typeof record.state === "string" && record.state.trim() ? record.state.trim() : null,
    closedAtMs,
    parentLane:
      typeof record.parent_lane === "string" && record.parent_lane.trim()
        ? record.parent_lane.trim()
        : null,
    parentTitle:
      typeof record.parent_title === "string" && record.parent_title.trim()
        ? record.parent_title.trim()
        : null,
    parentOpen: record.parent_open === true,
  };
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const readClosedLaneForThread = Effect.fn("Mcp.readClosedLaneForThread")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stateDir: string,
  threadId: string,
  nowMs: number,
) {
  const dir = path.join(stateDir, CLOSED_LANES_DIR);
  const names = yield* fs
    .readDirectory(dir)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  let newest: ClosedLaneEntry | null = null;
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const rawText = yield* fs
      .readFileString(path.join(dir, name))
      .pipe(Effect.orElseSucceed(() => null));
    if (rawText === null) continue;
    const decoded = decodeJson(rawText);
    if (Option.isNone(decoded)) continue;
    const parsed = decoded.value;
    if (parsed === null || typeof parsed !== "object") continue;
    const threads = (parsed as { readonly threads?: unknown }).threads;
    if (threads === null || typeof threads !== "object") continue;
    const entry = parseClosedLaneEntry((threads as Record<string, unknown>)[threadId]);
    if (entry === null) continue;
    if (nowMs - entry.closedAtMs > CLOSED_LANE_TTL_MS) continue;
    if (newest === null || entry.closedAtMs > newest.closedAtMs) newest = entry;
  }
  return newest;
});

function closedLaneMessage(entry: ClosedLaneEntry, fallbackTitle: string): string {
  const title = entry.title ?? fallbackTitle;
  const state = entry.state ?? "closed";
  if (entry.parentOpen && entry.parentLane !== null) {
    const parentLabel = entry.parentTitle ? ` "${entry.parentTitle}"` : "";
    return `Rails lane "${title}" (${entry.lane}) is already closed (${state}) and stays closed until reopened by the person. Do not send follow-ups to this closed child thread; continue on open parent lane${parentLabel} (${entry.parentLane}) or start a new child thread if more work is needed.`;
  }
  return `Rails lane "${title}" (${entry.lane}) is already closed (${state}) and stays closed until reopened by the person. Do not send follow-ups to this closed thread; start a new thread or lane if more work is needed.`;
}

function settledSubagentMessage(
  target: Pick<OrchestrationV2ThreadProjection["thread"], "id" | "title" | "lineage">,
): string {
  const parentHint =
    target.lineage.parentThreadId !== null
      ? `parent thread ${target.lineage.parentThreadId}`
      : "the open parent thread";
  return `Child thread "${target.title}" (${target.id}) is already settled/closed and stays closed until reopened by the person. Do not send follow-ups to a settled child thread; continue on ${parentHint} or delegate a new task if more work is needed.`;
}

export const assertNotClosedChildFollowup = Effect.fn("Mcp.assertNotClosedChildFollowup")(
  function* (input: {
    readonly scope: McpInvocationScope;
    readonly target: Pick<
      OrchestrationV2ThreadProjection["thread"],
      "id" | "title" | "lineage" | "settledOverride" | "unsettledAt"
    >;
    readonly stateDir?: string | undefined;
    readonly nowMs?: number | undefined;
  }) {
    const sender = mcpMessageSender(input.scope);
    if (sender.senderThreadId === undefined) return;

    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const stateDir =
      input.stateDir !== undefined
        ? input.stateDir
        : Option.getOrUndefined(
            Option.map(yield* Effect.serviceOption(ServerConfig.ServerConfig), (c) => c.stateDir),
          );
    const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
    const path = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));

    if (stateDir !== undefined && fs !== undefined && path !== undefined) {
      const closed = yield* readClosedLaneForThread(fs, path, stateDir, input.target.id, nowMs);
      if (closed !== null) {
        const unsettledAtMs =
          input.target.unsettledAt != null
            ? DateTime.toEpochMillis(input.target.unsettledAt)
            : null;
        const reopenedAfterClose =
          input.target.settledOverride !== "settled" &&
          unsettledAtMs !== null &&
          unsettledAtMs > closed.closedAtMs;
        if (!reopenedAfterClose) {
          return yield* new OrchestratorMcpFailure({
            code: "thread_not_sendable",
            message: closedLaneMessage(closed, input.target.title),
          });
        }
      }
    }

    if (
      input.target.lineage.relationshipToParent === "subagent" &&
      input.target.settledOverride === "settled"
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "thread_not_sendable",
        message: settledSubagentMessage(input.target),
      });
    }
  },
);
