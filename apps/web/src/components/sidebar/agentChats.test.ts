import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { splitPinnedAgents } from "./agentChats";

const environmentId = EnvironmentId.make("server");
const project = (title: string, workspaceRoot: string): EnvironmentProject => ({
  id: ProjectId.make(title),
  environmentId,
  title,
  workspaceRoot,
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
});
const chat = (id: string, projectTitle: string, title: string): EnvironmentThreadShell =>
  makeThreadFixture({
    environmentId,
    id: ThreadId.make(id),
    projectId: ProjectId.make(projectTitle),
    title,
  });

it("makes only the chat named after its agent or project an icon", () => {
  const projects = [
    project("Bot", "/home/me/.rails/agents/bot"),
    project("Glovie", "C:\\agents\\glovie\\"),
    project("app", "/home/me/work/app"),
    project("AOS", "/home/me/work/aos"),
  ];
  const { agents, rows } = splitPinnedAgents(
    [
      chat("glovie", "Glovie", "glovie "),
      chat("work", "Bot", "Plan the week"),
      chat("bot", "Bot", "Bot"),
      chat("second", "Bot", "Bot"),
      chat("app", "app", "app"),
      chat("aos-work", "AOS", "Ask the AOS coordinator"),
      chat("aos", "AOS", "AOS coordinator"),
      chat("unloaded", "missing", "missing"),
    ],
    new Map(projects.map((item) => [`${environmentId}:${item.id}`, item])),
    null,
    (thread) => thread.id,
  );
  expect(agents.map((thread) => thread.id)).toEqual(["glovie", "bot", "app", "aos"]);
  expect(rows.map((thread) => thread.id)).toEqual(["work", "second", "aos-work", "unloaded"]);
});
