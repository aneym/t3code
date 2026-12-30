import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { partitionThreadList, sidebarThreads } from "./threadList.ts";

function shell(id: string, snoozedUntil: string | null): EnvironmentThreadShell {
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    snoozedUntil,
  };
  return thread as EnvironmentThreadShell;
}

it("keeps personal threads, pins and requests visible while hiding agent messages", () => {
  const now = "2026-04-10T12:00:00.000Z";
  const worker = {
    ...shell("worker", null),
    source: { createdBy: "agent" } as EnvironmentThreadShell["source"],
    latestUserMessageAt: now,
    latestUserAuthoredMessageAt: null,
  };
  const failed = {
    ...worker,
    latestRun: {
      runId: RunId.make("failure"),
      status: "failed" as const,
      requestedAt: null,
      startedAt: null,
      completedAt: now,
      assistantMessageId: null,
    },
  };
  const installed = "2026-04-10T11:00:00.000Z";
  expect(
    sidebarThreads(
      [
        failed,
        { ...failed, lastVisitedAt: now },
        { ...failed, settledOverride: "settled" },
        { ...failed, latestRun: { ...failed.latestRun, completedAt: installed } },
        { ...failed, latestRun: { ...failed.latestRun, status: "running" } },
      ],
      false,
      null,
      installed,
    ),
  ).toEqual([failed]);
  const visible = [
    { ...worker, source: { ...worker.source, createdBy: "user" as const } },
    { ...worker, latestUserAuthoredMessageAt: now },
    { ...worker, pinnedAt: now },
    { ...worker, hasPendingUserInput: true },
    { ...worker, hasPendingApprovals: true },
    { ...worker, pendingGuestMessageCount: 1 },
    { ...worker, interactionMode: "plan" as const, hasActionableProposedPlan: true },
    shell("legacy", null),
  ];
  const all = [worker, { ...worker, latestUserMessageAt: null }, ...visible];
  const remote = { ...worker, environmentId: EnvironmentId.make("env-b") };
  const openKey = scopedThreadKey(scopeThreadRef(remote.environmentId, remote.id));
  expect(sidebarThreads([worker, remote], false, openKey)).toEqual([remote]);
  expect(sidebarThreads(all, false)).toEqual(visible);
  expect(sidebarThreads(all, true)).toBe(all);
});

describe("partitionThreadList", () => {
  it("orders snoozed threads by wake time, missing or invalid wakes first, ties in input order", () => {
    const partition = partitionThreadList({
      threads: [
        shell("late", "2026-04-12T09:00:00.000Z"),
        shell("tie-a", "2026-04-11T09:00:00.000Z"),
        shell("invalid", "not a date"),
        shell("early", "2026-04-10T13:00:00.000Z"),
        shell("tie-b", "2026-04-11T09:00:00.000Z"),
        shell("missing", null),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "invalid",
      "missing",
      "early",
      "tie-a",
      "tie-b",
      "late",
    ]);
  });
});
