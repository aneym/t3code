import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";

/**
 * A project's main chat: the agent or coordinator that carries the project's name, alone or with
 * "coordinator" after it. Its other chats, pinned or not, are ordinary threads.
 */
function isProjectMainChat(
  thread: Pick<EnvironmentThreadShell, "title" | "group">,
  project: Pick<EnvironmentProject, "title"> | undefined,
): boolean {
  if (project === undefined || thread.group) return false;
  const name = project.title.trim().toLowerCase();
  const title = thread.title.trim().toLowerCase();
  return title === name || title === `${name} coordinator`;
}

/** Splits pinned threads into the agents and projects shown as icons and the rows below them, both in pin order. */
export function splitPinnedAgents(
  pinnedThreads: readonly EnvironmentThreadShell[],
  projectByKey: ReadonlyMap<string, EnvironmentProject>,
  /** A chat being renamed needs its row, which holds the title field. */
  renamingThreadKey: string | null,
  threadKeyOf: (thread: EnvironmentThreadShell) => string,
): { agents: EnvironmentThreadShell[]; rows: EnvironmentThreadShell[] } {
  const agents: EnvironmentThreadShell[] = [];
  const rows: EnvironmentThreadShell[] = [];
  const seen = new Set<string>();
  for (const thread of pinnedThreads) {
    const projectKey = `${thread.environmentId}:${thread.projectId}`;
    const isIcon =
      !seen.has(projectKey) &&
      threadKeyOf(thread) !== renamingThreadKey &&
      isProjectMainChat(thread, projectByKey.get(projectKey));
    if (isIcon) seen.add(projectKey);
    (isIcon ? agents : rows).push(thread);
  }
  return { agents, rows };
}
