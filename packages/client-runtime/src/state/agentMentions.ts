import type {
  EnvironmentId,
  MessageId,
  OrchestrationThreadSearchMatch,
  OrchestrationV2ConversationMessage,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/** The person this build belongs to: agents write this to reach them. */
export const AGENT_MENTION_QUERY = "@Alex";

const MENTION = /(?<![\p{L}\p{N}_.@/-])@alex(?![\p{L}\p{N}_-]|\.\p{L})/iu;
const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
const SNIPPET_LENGTH = 240;

export interface AgentMention {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly messageId: MessageId;
  readonly createdAt: string;
  readonly snippet: string;
}

export interface EnvironmentAgentMention extends AgentMention {
  readonly environmentId: EnvironmentId;
}

/** One searched thread's mentions, kept until the search says the thread changed. */
export interface AgentMentionThread {
  readonly threadId: ThreadId;
  readonly signature: string;
  /** A matching message was still being written, so its text must be read again. */
  readonly streaming: boolean;
  readonly mentions: ReadonlyArray<AgentMention>;
}

/** The text from the line that mentions the person, or null when only code or an address does. */
export function agentMentionSnippet(text: string): string | null {
  const prose = text.replace(CODE, (code) => " ".repeat(code.length));
  const found = MENTION.exec(prose);
  if (found === null) return null;
  const lineStart = text.lastIndexOf("\n", found.index) + 1;
  // A mention deep in a long line still shows.
  const start = found.index - lineStart > SNIPPET_LENGTH / 2 ? found.index : lineStart;
  const plain = text
    .slice(start, start + SNIPPET_LENGTH * 4)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]*(?:#{1,6}|[-*+]|>|\d+\.)[ \t]+/gm, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > SNIPPET_LENGTH ? `${plain.slice(0, SNIPPET_LENGTH - 1).trimEnd()}…` : plain;
}

export function agentMentionSignature(
  match: Pick<OrchestrationThreadSearchMatch, "messageId" | "messageCreatedAt" | "hits">,
): string {
  return JSON.stringify([match.messageId, match.messageCreatedAt, match.hits]);
}

/** Every message an agent wrote that mentions the person; what people and other agents sent is left out. */
export function agentMentionThread(
  match: OrchestrationThreadSearchMatch,
  messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "id" | "role" | "text" | "streaming" | "createdAt">
  >,
): AgentMentionThread {
  let streaming = false;
  const mentions: AgentMention[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    if (message.streaming) streaming = true;
    const snippet = agentMentionSnippet(message.text);
    if (snippet === null) continue;
    mentions.push({
      threadId: match.threadId,
      projectId: match.projectId,
      messageId: message.id,
      createdAt: DateTime.formatIso(message.createdAt),
      snippet,
    });
  }
  return {
    threadId: match.threadId,
    signature: agentMentionSignature(match),
    streaming,
    mentions,
  };
}

/** Newest first across machines. */
export function sortAgentMentions(
  mentions: ReadonlyArray<EnvironmentAgentMention>,
): ReadonlyArray<EnvironmentAgentMention> {
  return [...mentions].sort(
    (left, right) =>
      Date.parse(right.createdAt) - Date.parse(left.createdAt) ||
      left.messageId.localeCompare(right.messageId),
  );
}

/** Opening a thread reads its mentions, on every device. */
export function isAgentMentionUnread(
  mention: Pick<AgentMention, "createdAt">,
  lastVisitedAt: string | undefined,
): boolean {
  return lastVisitedAt === undefined || Date.parse(mention.createdAt) > Date.parse(lastVisitedAt);
}
