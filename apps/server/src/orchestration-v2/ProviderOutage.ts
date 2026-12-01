import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";

type Item = OrchestrationV2ThreadProjection["turnItems"][number];

const QUOTA_NOTICE = new RegExp(
  [
    "^\\W{0,4}(?:",
    [
      "individual quota reached",
      "rate limit exceeded until",
      "you have reached your [\\w\\s]{0,40}quota",
      "you have exhausted your quota",
      "resource[_ ]exhausted",
      "claude ai usage limit reached",
      "you've hit your (?:[\\w-]+ )?limit",
      "you've reached your (?:[\\w-]+ )?(?:usage )?limit",
      "\\d+-hour limit reached",
      "weekly limit reached",
      "usage limit reached",
    ].join("|"),
    ")",
  ].join(""),
  "i",
);
const QUOTA_TAIL =
  /\n\W{0,4}(individual quota reached\.[^\n]{0,200}resets in (\d+[hms])+\.?|rate limit exceeded until \S+ \(in \d+s\)|you have exhausted your quota on this model\.?)\s*$/i;
const MAX_NOTICE_CHARS = 600;

const DISCONNECT =
  /stream disconnected before completion|HTTP bridge retired the upstream websocket|error decoding response body|remote compact(?:ion)? (?:task|stream)|compaction stream (?:disconnected|dropped|closed)|Responses stream ended before a terminal event|Provider event stream ended without a root terminal|process terminated by signal|process exited unexpectedly/i;

/** A reply that is only a provider quota notice, or ends in one. */
export function quotaNoticeReply(text: string): boolean {
  const trimmed = text.trim();
  return (
    (trimmed.length <= MAX_NOTICE_CHARS && QUOTA_NOTICE.test(trimmed)) || QUOTA_TAIL.test(text)
  );
}

const isTransientDisconnectText = (text: string): boolean => DISCONNECT.test(text.slice(0, 8_192));

const WORK_ITEM_TYPES = new Set<string>([
  "dynamic_tool",
  "mcp_tool_call",
  "command_execution",
  "file_change",
  "subagent",
  "web_search",
]);

/** True when the run did work a blind replay could repeat: tool calls, commands, edits or subagents. */
export function runDidWork(runId: string, items: ReadonlyArray<Item>): boolean {
  return items.some((item) => item.runId === runId && WORK_ITEM_TYPES.has(item.type));
}

/** The run's last failure item reads as a dropped provider stream. */
export function runDisconnected(runId: string, items: ReadonlyArray<Item>): boolean {
  return items.some(
    (item) =>
      item.runId === runId &&
      item.type === "error" &&
      item.failure.class !== "usage_limit" &&
      isTransientDisconnectText(`${item.failure.message}\n${item.failure.code ?? ""}`),
  );
}
