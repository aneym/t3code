import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { calmHiddenCount, calmInboxItems, calmListedThreads } from "./calmSidebar.logic";

const environmentId = EnvironmentId.make("server");
const visited = "2026-12-31T10:00:00.000Z";
const thread = (id: string, overrides: Partial<EnvironmentThreadShell> = {}) =>
  makeThreadFixture({
    environmentId,
    id: ThreadId.make(id),
    projectId: ProjectId.make("project"),
    title: id,
    lastVisitedAt: visited,
    ...overrides,
  });
const inbox = (
  threads: EnvironmentThreadShell[],
  input: { openKey?: string; dismissed?: Record<string, string> } = {},
) =>
  calmInboxItems({
    threads,
    openKey: input.openKey ?? null,
    delegatedUnderParent: new Set(),
    localVisits: {},
    dismissed: input.dismissed ?? {},
  });

it("lists waiting threads once, pinned or not, and a dismissed request stays away until the next", () => {
  const quiet = thread("quiet");
  const asks = thread("asks", {
    hasPendingUserInput: true,
    pendingUserInputAt: "2026-12-31T11:00:00.000Z",
  });
  const pinnedAsks = thread("pinned", {
    hasPendingApprovals: true,
    pinnedAt: visited,
  });
  const settled = thread("settled", { hasPendingUserInput: true, settledOverride: "settled" });
  const items = inbox([quiet, asks, pinnedAsks, settled]);
  expect(items.map((item) => item.thread.title).toSorted()).toEqual(["asks", "pinned"]);

  const dismissed = Object.fromEntries(items.map((item) => [item.key, item.signature]));
  expect(inbox([asks, pinnedAsks], { dismissed })).toEqual([]);
  const asksAgain = { ...asks, pendingUserInputAt: "2026-12-31T12:00:00.000Z" };
  expect(inbox([asksAgain], { dismissed })).toHaveLength(1);
  expect(inbox([asks], { openKey: items.find((item) => item.thread === asks)!.key })).toEqual([]);
});

it("keeps only pinned and open threads, and counts the rest", () => {
  const threads = [thread("pinned", { pinnedAt: visited }), thread("open"), thread("other")];
  const listed = calmListedThreads({
    threads,
    keepKeys: ["server:open"],
    drawerProjects: [],
  });
  expect(listed.map((item) => item.title)).toEqual(["pinned", "open"]);
  expect(calmHiddenCount(threads, listed, new Set())).toBe(1);
});
