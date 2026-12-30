// oxlint-disable effecttsgo/node-builtin-import -- runs the generated launch command with spawnSync to check its real quoting
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";

import {
  AGENT_OOM_SCORE_ADJ,
  agentScopeCommand,
  agentScopeLauncherScript,
  SHARED_AGENT_OOM_SCORE_ADJ,
} from "./AgentScope.ts";
import * as HostProcess from "./HostProcess.ts";

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("agentScopeCommand", () => {
  it("raises the OOM score and execs the command with its arguments in the same process", () => {
    const launch = agentScopeCommand({
      command: "/bin/sh",
      args: [
        "-c",
        'printf "%s\\n" "$$" "$(cat /proc/self/oom_score_adj)" "$@"',
        "agent",
        "a b",
        "$HOME",
      ],
    });
    const child = NodeChildProcess.spawnSync(launch.command, [...launch.args], {
      encoding: "utf8",
    });
    const [pid, score, ...args] = child.stdout.trimEnd().split("\n");
    expect(Number(pid)).toBe(child.pid);
    expect(Number(score)).toBe(AGENT_OOM_SCORE_ADJ);
    expect(args).toEqual(["a b", "$HOME"]);

    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-launcher-"));
    try {
      const launcher = NodePath.join(directory, "launch's");
      NodeFS.writeFileSync(launcher, agentScopeLauncherScript(launch), { mode: 0o700 });
      const launched = NodeChildProcess.spawnSync(launcher, ["--flag", "it's"], {
        encoding: "utf8",
      });
      const [launchedPid, launchedScore, ...launchedArgs] = launched.stdout.trimEnd().split("\n");
      expect(Number(launchedPid)).toBe(launched.pid);
      expect(Number(launchedScore)).toBe(AGENT_OOM_SCORE_ADJ);
      expect(launchedArgs).toEqual(["a b", "$HOME", "--flag", "it's"]);
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("gives a scoped agent the score its scope asks for, or T3's own where that is refused", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-"));
    try {
      const systemdRun = NodePath.join(directory, "systemd-run");
      NodeFS.writeFileSync(systemdRun, "#!/bin/sh\ncat /proc/self/oom_score_adj\n", {
        mode: 0o700,
      });
      const scoreOf = (oomScoreAdj?: number) => {
        const launch = agentScopeCommand({
          command: "agent",
          args: [],
          scope: {
            systemdRun,
            slice: "s",
            unit: "u",
            runtimeDir: "/run",
            options: [],
            oomScoreAdj,
          },
        });
        return Number(
          NodeChildProcess.spawnSync(launch.command, [...launch.args], { encoding: "utf8" }).stdout,
        );
      };
      const own = Number(NodeFS.readFileSync("/proc/self/oom_score_adj", "utf8"));
      expect(scoreOf()).toBe(AGENT_OOM_SCORE_ADJ);
      expect(scoreOf(SHARED_AGENT_OOM_SCORE_ADJ)).toBeLessThanOrEqual(
        Math.max(own, SHARED_AGENT_OOM_SCORE_ADJ),
      );
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });
});
