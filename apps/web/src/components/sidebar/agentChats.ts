import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";

const AGENT_FOLDER = /[\\/]agents[\\/][^\\/]+[\\/]*$/i;

/**
 * An agent's main chat: its project is a folder directly inside one named `agents`, and the chat
 * carries the agent's name. Its other chats, pinned or not, are ordinary threads.
 */
function isAgentMainChat(
  thread: Pick<EnvironmentThreadShell, "title" | "group">,
  project: Pick<EnvironmentProject, "title" | "workspaceRoot"> | undefined,
): boolean {
  return (
    project !== undefined &&
    !thread.group &&
    AGENT_FOLDER.test(project.workspaceRoot) &&
    thread.title.trim().toLowerCase() === project.title.trim().toLowerCase()
  );
}

/** Splits pinned threads into the agents shown as icons and the rows below them, both in pin order. */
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
      isAgentMainChat(thread, projectByKey.get(projectKey));
    if (isIcon) seen.add(projectKey);
    (isIcon ? agents : rows).push(thread);
  }
  return { agents, rows };
}
