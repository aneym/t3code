import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  resolveThreadRequest,
} from "@t3tools/client-runtime/state/thread-status";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";

const keyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
const projectKeyOf = (thread: EnvironmentThreadShell) =>
  `${thread.environmentId}:${thread.projectId}`;

export interface CalmInboxItem {
  readonly key: string;
  readonly thread: EnvironmentThreadShell;
  /** `needs`: the agent waits for an answer. `update`: a result nobody has read yet. */
  readonly kind: "needs" | "update";
  /** Names this exact request, so a dismissed one stays away and the next one shows. */
  readonly signature: string;
  readonly at: number;
  readonly lastVisitedAt: string | undefined;
  readonly wokeAt: string | null;
}

function needOf(thread: EnvironmentThreadShell): string | null {
  const request = resolveThreadRequest(thread);
  if (request !== null) {
    return [
      request,
      thread.source.pendingRuntimeRequest?.id ?? thread.pendingUserInputAt ?? "",
      thread.pendingGuestMessageCount ?? 0,
      thread.latestRun?.runId ?? "",
    ].join(":");
  }
  return thread.interactionMode === "plan" && thread.hasActionableProposedPlan
    ? `plan:${thread.latestRun?.runId ?? ""}`
    : null;
}

/**
 * The threads that need the user, questions first and then unread results, newest first. The open
 * thread is already in view, and a pinned thread shows its own unread mark, so neither repeats
 * here; a pinned thread that waits for an answer does.
 */
export function calmInboxItems(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly openKey: string | null;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly localVisits: Readonly<Record<string, string>>;
  readonly dismissed: Readonly<Record<string, string>>;
}): CalmInboxItem[] {
  const now = new Date().toISOString();
  const items: CalmInboxItem[] = [];
  for (const thread of filterVisibleThreadListThreads(input.threads, {
    delegatedUnderParent: input.delegatedUnderParent,
  })) {
    const key = keyOf(thread);
    if (key === input.openKey || thread.settledOverride === "settled") continue;
    if (thread.snoozedUntil != null && Date.parse(thread.snoozedUntil) > Date.parse(now)) {
      continue;
    }
    const at = Date.parse(thread.latestRun?.completedAt ?? thread.updatedAt);
    const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, input.localVisits[key]);
    const wokeAt = threadWokeAt(thread, { now });
    const common = { key, thread, at, lastVisitedAt, wokeAt };
    const need = needOf(thread);
    if (need !== null) {
      if (input.dismissed[key] !== need) items.push({ ...common, kind: "needs", signature: need });
      continue;
    }
    if (thread.pinnedAt != null) continue;
    const seen = { ...thread, lastVisitedAt };
    const status = resolveThreadListRowStatus(seen);
    const unread =
      status === "failed" ||
      status === "limited" ||
      (status === "ready" &&
        (hasUnseenCompletion(seen) ||
          (wokeAt !== null &&
            (lastVisitedAt === undefined || Date.parse(lastVisitedAt) < Date.parse(wokeAt)))));
    if (unread) items.push({ ...common, kind: "update", signature: status });
  }
  return items.sort((left, right) =>
    left.kind === right.kind ? right.at - left.at : left.kind === "needs" ? -1 : 1,
  );
}

/** What the calm list shows: pinned threads, the open one, and the projects in the drawer. */
export function calmListedThreads(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly keepKeys: readonly (string | null)[];
  readonly drawerProjects: readonly SidebarProjectSnapshot[];
}): readonly EnvironmentThreadShell[] {
  const drawer = new Set(
    input.drawerProjects.flatMap((group) =>
      group.memberProjectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`),
    ),
  );
  // One pinned member holds its whole group in Pinned.
  const pinnedGroups = new Set(
    input.threads.flatMap((thread) =>
      thread.pinnedAt != null && thread.group ? [thread.group.id] : [],
    ),
  );
  return input.threads.filter(
    (thread) =>
      thread.pinnedAt != null ||
      (thread.group != null && pinnedGroups.has(thread.group.id)) ||
      drawer.has(projectKeyOf(thread)) ||
      input.keepKeys.includes(keyOf(thread)),
  );
}

/** How many live threads the calm list leaves to "All threads". */
export function calmHiddenCount(
  threads: readonly EnvironmentThreadShell[],
  listed: readonly EnvironmentThreadShell[],
  delegatedUnderParent: ReadonlySet<string>,
): number {
  const shown = new Set(listed.map(keyOf));
  return filterVisibleThreadListThreads(threads, { delegatedUnderParent }).filter(
    (thread) =>
      !shown.has(keyOf(thread)) &&
      thread.settledOverride !== "settled" &&
      thread.snoozedUntil == null,
  ).length;
}
