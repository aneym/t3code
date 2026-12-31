import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

const CGROUP_ROOT = "/sys/fs/cgroup";
/** Share of the last 10 seconds in which every task of the group waited for memory. */
const STALLED_PERCENT = 10;

export interface AgentMemory {
  /** Memory the kernel cannot reclaim, as a share of MemoryHigh. File cache fills any scope, so it is left out. */
  readonly used: number;
  /** The kernel is throttling the group, so a silent agent in it is slow rather than dead. */
  readonly stalled: boolean;
}

const counter = (stat: string, name: string) =>
  Number(new RegExp(`^${name} (\\d+)$`, "m").exec(stat)?.[1] ?? 0);

/** The fullest group with a MemoryHigh among this agent's scopes and the slices above them. */
const readAgentMemory = Effect.fn("agentMemory.read")(function* (agent: string) {
  const groups = yield* (yield* AgentScope).controlGroups;
  if (groups === undefined) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const paths = new Set(
    groups.scopes.flatMap((scope) =>
      scope.agent === agent
        ? [scope.path, scope.path.slice(0, scope.path.lastIndexOf("/")), groups.slice]
        : [],
    ),
  );
  const readings = yield* Effect.forEach(paths, (group) => {
    const read = (file: string) => fileSystem.readFileString(`${CGROUP_ROOT}${group}/${file}`);
    return Effect.gen(function* () {
      const high = Number(yield* read("memory.high"));
      // "max" means no limit, and pressure there comes from outside this group.
      if (!(high > 0)) return undefined;
      const stat = yield* read("memory.stat");
      const pressure = yield* read("memory.pressure").pipe(Effect.orElseSucceed(() => ""));
      const unreclaimable =
        counter(stat, "anon") +
        counter(stat, "shmem") +
        counter(stat, "kernel") -
        counter(stat, "slab_reclaimable");
      return {
        used: unreclaimable / high,
        stalled: Number(/^full avg10=([\d.]+)/m.exec(pressure)?.[1] ?? 0) >= STALLED_PERCENT,
      } satisfies AgentMemory;
    }).pipe(Effect.orElseSucceed(() => undefined));
  });
  return readings.reduce<AgentMemory | undefined>(
    (worst, reading) =>
      reading === undefined
        ? worst
        : {
            used: Math.max(worst?.used ?? 0, reading.used),
            stalled: reading.stalled || worst?.stalled === true,
          },
    undefined,
  );
});

/** Undefined where agents run without scopes or without a limit. Replaced in tests. */
export const AgentMemoryReader = Context.Reference<typeof readAgentMemory>(
  "t3/process/agentMemory/AgentMemoryReader",
  { defaultValue: () => readAgentMemory },
);
