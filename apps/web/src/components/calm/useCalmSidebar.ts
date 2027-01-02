import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import {
  calmHiddenCount,
  calmInboxItems,
  calmListedThreads,
  type CalmInboxItem,
} from "./calmSidebar.logic";

export const CALM_SHOW_ALL_KEY = "t3code:calm:show-all-threads";
const DRAWER_KEY = "t3code:calm:projects-drawer";
const OPEN_PROJECTS_KEY = "t3code:calm:open-projects";
const DISMISSED_KEY = "t3code:calm:inbox-dismissed";
const ProjectKeys = Schema.Array(Schema.String);
const Dismissed = Schema.Record(Schema.String, Schema.String);
const NO_KEYS: readonly string[] = [];
const NO_DISMISSED: Readonly<Record<string, string>> = {};
/** Enough to cover every open request; the oldest dismissals drop off. */
const DISMISSED_LIMIT = 200;

/**
 * State of the calm sidebar: what the Inbox holds, which pinned projects are pulled in, and
 * whether the other threads are tucked away. Nothing here changes a thread.
 */
export function useCalmSidebar(input: {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly inboxThreads: readonly EnvironmentThreadShell[];
  readonly projectGroups: readonly SidebarProjectSnapshot[];
  readonly openKey: string | null;
  readonly renamingKey: string | null;
  readonly delegatedUnderParent: ReadonlySet<string>;
  /** Search and an explicit project filter always reach every thread. */
  readonly suspended: boolean;
}) {
  const [showAll, setShowAll] = useLocalStorage(CALM_SHOW_ALL_KEY, false, Schema.Boolean);
  const [drawerOpen, setDrawerOpen] = useLocalStorage(DRAWER_KEY, true, Schema.Boolean);
  const [openProjects, setOpenProjects] = useLocalStorage(OPEN_PROJECTS_KEY, NO_KEYS, ProjectKeys);
  const [dismissed, setDismissed] = useLocalStorage(DISMISSED_KEY, NO_DISMISSED, Dismissed);
  const localVisits = useUiStateStore((state) => state.threadLastVisitedAtById);

  const active = !showAll && !input.suspended;
  const pinnedProjects = input.projectGroups.filter((group) => group.pinned && !group.archived);
  const drawerProjects = drawerOpen ? pinnedProjects : [];
  const listed = active
    ? calmListedThreads({
        threads: input.threads,
        keepKeys: [input.openKey, input.renamingKey],
        drawerProjects,
      })
    : input.threads;
  const inbox = calmInboxItems({
    threads: input.inboxThreads,
    openKey: input.openKey,
    delegatedUnderParent: input.delegatedUnderParent,
    localVisits,
    dismissed,
  });
  return {
    active,
    showAll,
    toggleShowAll: () => setShowAll((value) => !value),
    drawerOpen,
    toggleDrawer: () => setDrawerOpen((value) => !value),
    drawerProjects,
    openProjects: new Set(openProjects),
    toggleProject: (group: SidebarProjectSnapshot) =>
      setOpenProjects((keys) =>
        keys.includes(group.projectKey)
          ? keys.filter((key) => key !== group.projectKey)
          : [...keys, group.projectKey],
      ),
    listed,
    hiddenCount: active ? calmHiddenCount(input.threads, listed, input.delegatedUnderParent) : 0,
    inbox,
    dismissRequest: (item: CalmInboxItem) =>
      setDismissed((current) =>
        Object.fromEntries([
          ...Object.entries(current)
            .filter(([key]) => key !== item.key)
            .slice(1 - DISMISSED_LIMIT),
          [item.key, item.signature],
        ]),
      ),
  };
}
