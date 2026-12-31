import { expect, it } from "vite-plus/test";

import {
  agentMentionItemId,
  agentMentionSnippet,
  isAgentMentionUnread,
  nextAgentMentionIndex,
} from "./agentMentions.ts";

it.each([
  ["Done. @Alex please look.", "Done. @Alex please look."],
  ["First line\n\n- **@alex** the [report](https://x.y) is up", "@alex the report is up"],
  ["Agents write `@Alex` in a message", null],
  ["```\n@Alex\n```", null],
  ["Mail me@alex.com or @alex.com", null],
  ["Ask @Alexander or @alex-bot", null],
  ["`@Alex` is the mark. @Alex, your turn.", "@Alex is the mark. @Alex, your turn."],
])("reads the mention in %j", (text, snippet) => {
  expect(agentMentionSnippet(text)).toBe(snippet);
});

it("names the item of an agent's message only", () => {
  expect(agentMentionItemId("message:provider:claudeAgent:native-item:msg_1%3Atext%3A0")).toBe(
    "turn-item:provider:claudeAgent:native-item:msg_1%3Atext%3A0",
  );
  expect(agentMentionItemId("message:mcp:1:thread-send:2")).toBeNull();
  expect(agentMentionItemId("dc59710c-dd7c-430c-8308-b35bb59ae630")).toBeNull();
});

it("walks every hit of a thread that names 17 messages a page", () => {
  const page = (...ranges: ReadonlyArray<readonly [number, number]>) => ({
    totalMatches: 40,
    navigation: ranges.map(([startIndex, count]) => ({
      entryId: `message-${startIndex}`,
      runId: null,
      startIndex,
      count,
    })),
  });
  // A page wraps around, so the newest one also names the oldest messages.
  expect(nextAgentMentionIndex([page([30, 5], [35, 5], [0, 2])])).toBe(29);
  expect(nextAgentMentionIndex([page([30, 10], [0, 2]), page([2, 28])])).toBeNull();
});

it("reads a mention once its thread was opened after it", () => {
  const mention = { createdAt: "2026-01-01T00:02:00.000Z" };
  expect(isAgentMentionUnread(mention, undefined)).toBe(true);
  expect(isAgentMentionUnread(mention, "2026-01-01T00:01:00.000Z")).toBe(true);
  expect(isAgentMentionUnread(mention, "2026-01-01T00:02:00.000Z")).toBe(false);
});
