import type {
  EnvironmentId,
  MessageId,
  OrchestrationThreadSearchMatch,
  OrchestrationV2SearchThreadResult,
  OrchestrationV2TurnItem,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { TurnItemId } from "@t3tools/contracts";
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

/** One searched thread, kept until the search says its hits changed. */
export interface AgentMentionThread {
  readonly threadId: ThreadId;
  readonly signature: string;
  /** Each hit's mention by message, or null when no agent mentions the person there. */
  readonly entries: ReadonlyMap<string, AgentMention | null>;
  /** A hit was still being written, so the thread must be read again. */
  readonly streaming: boolean;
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

const PROVIDER_MESSAGE = /^message:(?=provider:)/;

/**
 * The turn item of an agent's message. Every adapter derives both ids from the same native item;
 * messages from people and other agents have no such id.
 */
export function agentMentionItemId(entryId: string): TurnItemId | null {
  return PROVIDER_MESSAGE.test(entryId)
    ? TurnItemId.make(entryId.replace(PROVIDER_MESSAGE, "turn-item:"))
    : null;
}

export function agentMentionOfItem(
  thread: Pick<AgentMention, "threadId" | "projectId">,
  item: OrchestrationV2TurnItem | null,
): AgentMention | null {
  if (item?.type !== "assistant_message") return null;
  const snippet = agentMentionSnippet(item.text);
  if (snippet === null) return null;
  return {
    threadId: thread.threadId,
    projectId: thread.projectId,
    messageId: item.messageId,
    createdAt: DateTime.formatIso(item.completedAt ?? item.startedAt ?? item.updatedAt),
    snippet,
  };
}

/** The newest hit that `pages` leave out, or null once they cover the thread. A page names 17 messages at most. */
export function nextAgentMentionIndex(
  pages: ReadonlyArray<Pick<OrchestrationV2SearchThreadResult, "totalMatches" | "navigation">>,
): number | null {
  const ranges = pages
    .flatMap((page) => page.navigation ?? [])
    .sort((left, right) => right.startIndex - left.startIndex);
  let index = (pages[0]?.totalMatches ?? 0) - 1;
  for (const range of ranges) {
    if (range.startIndex + range.count - 1 < index) break;
    index = Math.min(index, range.startIndex - 1);
  }
  return index < 0 ? null : index;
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
