import { MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { agentMentionSnippet, agentMentionThread, isAgentMentionUnread } from "./agentMentions.ts";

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

it("lists every mention an agent wrote, also when a person's message is the search hit", () => {
  const match = {
    threadId: ThreadId.make("thread"),
    projectId: ProjectId.make("project"),
    messageId: MessageId.make("person"),
    source: "user" as const,
    snippet: "I saw the @Alex note",
    messageCreatedAt: "2026-01-01T00:03:00.000Z",
    hits: 3,
  };
  const message = (id: string, role: "user" | "assistant", text: string, streaming = false) => ({
    id: MessageId.make(id),
    role,
    text,
    streaming,
    createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
  });
  const read = agentMentionThread(match, [
    message("first", "assistant", "@Alex approve the plan?"),
    message("person", "user", "I saw the @Alex note"),
    message("second", "assistant", "@Alex it is live", true),
    message("other", "assistant", "Nothing to see"),
  ]);
  expect(read.mentions.map((mention) => mention.messageId)).toEqual(["first", "second"]);
  expect(read.streaming).toBe(true);
});

it("reads a mention once its thread was opened after it", () => {
  const mention = { createdAt: "2026-01-01T00:02:00.000Z" };
  expect(isAgentMentionUnread(mention, undefined)).toBe(true);
  expect(isAgentMentionUnread(mention, "2026-01-01T00:01:00.000Z")).toBe(true);
  expect(isAgentMentionUnread(mention, "2026-01-01T00:02:00.000Z")).toBe(false);
});
