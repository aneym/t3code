import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  type OrchestrationV2Run,
  NodeId,
  ThreadId,
  EventId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { AgentMemoryReader, type AgentMemory } from "../process/agentMemory.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexStartGate from "./CodexStartGate.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import {
  makeMessage,
  makePersistenceLayers,
  makeProviderThread,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const threadIdOf = (name: string) => ThreadId.make(`thread:${name}`);
const runIdOf = (name: string) => RunId.make(`run:${name}`);
const sessionIdOf = (name: string) => ProviderSessionId.make(`session:${name}`);

const nameOf = (effect: { readonly threadId: ThreadId }) => effect.threadId.slice("thread:".length);

/** A server whose agents take every turn at once and work until the test ends them. */
const makeServer = Effect.fnUntraced(function* (
  limits: { readonly startsAtOnce: number; readonly activeTurns: number },
  options: { readonly manual?: boolean; readonly claudeOnly?: boolean } = {},
) {
  const sink = yield* EventSink.EventSinkV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const memory: { reading: AgentMemory | undefined } = { reading: undefined };
  const executed: Array<string> = [];
  const holds = new Map<string, Deferred.Deferred<void>>();
  const endedSessions = new Set<string>();
  /** What happens to a start between its claim and its run. */
  const beforeRun = new Map<string, "cancel" | "interrupt">();
  /** Starts whose waiting mark cannot be ended once. */
  const stuckMarks = new Set<string>();
  const marksAtRun = new Map<string, OrchestrationV2Run["startWait"]>();
  let gateRunReads = 0;
  let events = 0;
  let mostStarting = 0;
  let startingNow = 0;

  const run = Effect.fnUntraced(function* (name: string) {
    const stored = yield* projections.getRun(threadIdOf(name), runIdOf(name));
    assert.isDefined(stored);
    return stored as OrchestrationV2Run;
  });
  const update = Effect.fnUntraced(function* (name: string, change: Partial<OrchestrationV2Run>) {
    const next = { ...(yield* run(name)), ...change };
    yield* sink.write({ events: [runEvent(`update:${++events}`, "run.updated", next)] });
  });
  const add = Effect.fnUntraced(function* (
    name: string,
    options: {
      readonly status?: "running";
      readonly parent?: string;
      readonly sender?: string;
      readonly instanceId?: ProviderInstanceId;
      readonly continuation?: boolean;
    } = {},
  ) {
    const now = yield* DateTime.now;
    const threadId = threadIdOf(name);
    const status = options.status ?? "starting";
    const messageId = MessageId.make(`message:${name}`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${name}`);
    yield* sink.writeWithEffects({
      events: [
        threadCreatedEvent(
          `thread:${name}`,
          makeThread(threadId, now, {
            ...(options.parent && {
              lineage: {
                parentThreadId: threadIdOf(options.parent),
                relationshipToParent: "subagent",
                rootThreadId: threadIdOf(options.parent),
              },
            }),
          }),
        ),
        messageUpdatedEvent(
          `message:${name}`,
          makeMessage(threadId, messageId, now, {
            ...(options.sender && {
              createdBy: "agent",
              senderThreadId: threadIdOf(options.sender),
            }),
          }),
        ),
        providerThreadUpdatedEvent(
          `provider-thread:${name}`,
          makeProviderThread(threadId, providerThreadId, now, {
            providerSessionId: sessionIdOf(name),
          }),
        ),
        runEvent(
          `run:${name}`,
          "run.created",
          makeRun(threadId, runIdOf(name), now, {
            status,
            providerThreadId,
            userMessageId: messageId,
            activeAttemptId: RunAttemptId.make(`attempt:${name}`),
            providerInstanceId: options.instanceId ?? TEST_PROVIDER_INSTANCE_ID,
            ...(options.continuation && { restartContinuationOfRunId: runIdOf("source") }),
          }),
        ),
      ],
      effects:
        status === "running"
          ? []
          : [
              {
                id: `effect:${name}`,
                commandId: CommandId.make(`command:${name}`),
                threadId,
                request: { type: "provider-turn.start", runId: runIdOf(name) },
              },
            ],
    });
    // Separate arrival times, so the queue order is the order of arrival.
    yield* TestClock.adjust(1);
  });

  const layerGate = CodexStartGate.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(ProjectionStore.ProjectionStoreV2, {
          ...projections,
          getRun: (...args) => {
            gateRunReads++;
            return projections.getRun(...args);
          },
        }),
        Layer.succeed(EventSink.EventSinkV2, {
          ...sink,
          writeIfRunCurrent: (input) =>
            input.events.some(
              (event) => event.type === "run.updated" && event.payload.startWait?.ended === true,
            ) && stuckMarks.delete(nameOf(input))
              ? Effect.succeed({ committed: false, storedEvents: [] })
              : sink.writeIfRunCurrent(input),
        }),
        ServerSettings.layerTest({ codexStartLimits: limits }),
        Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
          isLive: (id: ProviderSessionId) => Effect.sync(() => !endedSessions.has(id)),
        } as never),
        Layer.succeed(AgentMemoryReader, () => Effect.sync(() => memory.reading)),
        Layer.effect(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          Effect.gen(function* () {
            const empty = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
            return ProviderInstanceRegistry.ProviderInstanceRegistry.of({
              ...empty,
              listInstances: Effect.succeed([
                ...(options.claudeOnly
                  ? []
                  : [{ instanceId: TEST_PROVIDER_INSTANCE_ID, driverKind: "codex" }]),
                { instanceId: claude, driverKind: "claudeAgent" },
              ] as never),
            });
          }),
        ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
    ),
  );
  const layerOutbox = Layer.succeed(EffectOutbox.EffectOutboxV2, {
    ...outbox,
    claimNext: (input) =>
      outbox.claimNext(input).pipe(
        Effect.tap((claimed) =>
          Option.isSome(claimed) && beforeRun.get(nameOf(claimed.value)) === "cancel"
            ? outbox.cancelUnsettled({
                threadId: claimed.value.threadId,
                effectTypes: ["provider-turn.start"],
                reason: "stopped by the test",
              })
            : Effect.void,
        ),
      ),
    // The worker reads the effect once more before it runs it.
    get: (effectId) =>
      beforeRun.get(effectId.slice("effect:".length)) === "interrupt"
        ? Effect.interrupt
        : outbox.get(effectId),
  });
  const layerWorker = EffectWorker.layerWithOptions({ workerId: "gate" }).pipe(
    Layer.provideMerge(layerGate),
    Layer.provide(
      Layer.succeed(
        EffectWorker.OrchestrationEffectExecutorV2,
        EffectWorker.OrchestrationEffectExecutorV2.of({
          execute: Effect.fnUntraced(function* (effect, options) {
            const name = nameOf(effect);
            executed.push(effect.request.type === "provider-turn.start" ? name : `steer ${name}`);
            if (effect.request.type !== "provider-turn.start") return;
            marksAtRun.set(name, (yield* run(name).pipe(Effect.orDie)).startWait);
            mostStarting = Math.max(mostStarting, ++startingNow);
            const hold = holds.get(name);
            if (hold) {
              const parked = Deferred.await(hold);
              yield* options?.launchSlot?.park?.(parked) ?? parked;
            }
            yield* update(name, { status: "running" }).pipe(Effect.orDie);
            startingNow--;
          }),
        }),
      ),
    ),
  );
  const worker = yield* Layer.build(layerWorker.pipe(Layer.provide(layerOutbox)));
  if (!options.manual)
    yield* EffectWorker.runDaemonWithOptions().pipe(Effect.provide(worker), Effect.forkScoped);
  return {
    runOnce: EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((service) => service.runOnce({ lane: "turns" })),
      Effect.provide(worker),
    ),
    endedSessions,
    beforeRun,
    stuckMarks,
    marksAtRun,
    gateRunReads: () => gateRunReads,
    outbox,
    memory,
    executed,
    holds,
    add,
    run,
    end: (name: string) => update(name, { status: "completed" }),
    mostStarting: () => mostStarting,
  };
});

const { layerAll } = makePersistenceLayers();
const test = <E>(name: string, body: Effect.Effect<void, E>) => it.effect(name, () => body);
const isolated = <A, E>(
  body: Effect.Effect<
    A,
    E,
    | EventSink.EventSinkV2
    | EffectOutbox.EffectOutboxV2
    | ProjectionStore.ProjectionStoreV2
    | Layer.Success<typeof layerAll>
    | import("effect/Scope").Scope
  >,
) => body.pipe(Effect.scoped, Effect.provide(Layer.fresh(layerAll)));

const names = (count: number) => Array.from({ length: count }, (_, index) => `t${index}`);

test(
  "a burst starts in order, a few at a time, and the rest wait until turns end",
  isolated(
    Effect.gen(function* () {
      const server = yield* makeServer({ startsAtOnce: 3, activeTurns: 5 });
      const burst = names(12);
      for (const name of burst) yield* server.add(name);
      yield* TestClock.adjust("2 seconds");
      assert.deepEqual(server.executed, burst.slice(0, 3));
      assert.deepEqual((yield* server.run("t5")).startWait, { retries: 0 });
      assert.equal((yield* server.run("t5")).status, "starting");
      assert.isUndefined((yield* server.run("t0")).startWait);

      // The first starts settle; the limit on working turns holds the others for good.
      yield* TestClock.adjust("5 minutes");
      assert.deepEqual(server.executed, burst.slice(0, 5));
      assert.deepEqual((yield* server.run("t4")).startWait, { retries: 0, ended: true });

      for (const name of burst) {
        yield* server.end(name);
        yield* TestClock.adjust("30 seconds");
      }
      assert.deepEqual(server.executed, burst);
      assert.isAtMost(server.mostStarting(), 3);
    }),
  ),
);

it.effect.each(["Claude only", "mixed providers"] as const)(
  "restart continuations share start slots and ordinary Claude turns bypass them (%s)",
  (providers) =>
    isolated(
      Effect.gen(function* () {
        const claudeOnly = providers === "Claude only";
        const server = yield* makeServer({ startsAtOnce: 1, activeTurns: 30 }, { claudeOnly });
        yield* server.add("first", {
          continuation: true,
          instanceId: claudeOnly ? claude : TEST_PROVIDER_INSTANCE_ID,
        });
        yield* server.add("restarting", { instanceId: claude, continuation: true });
        yield* server.add("ordinary", { instanceId: claude });
        yield* TestClock.adjust("2 seconds");
        assert.deepEqual(server.executed, ["first", "ordinary"]);
        yield* TestClock.adjust("12 seconds");
        assert.deepEqual(server.executed, ["first", "ordinary", "restarting"]);
      }),
    ),
);

test(
  "a turn that waits for its helper or a thread it asked leaves room for them",
  isolated(
    Effect.gen(function* () {
      const server = yield* makeServer({ startsAtOnce: 4, activeTurns: 2 });
      server.memory.reading = { used: 0.95, stalled: true };
      yield* server.add("parent", { status: "running" });
      yield* server.add("asker", { status: "running" });
      yield* TestClock.adjust("1 minute");
      yield* server.add("helper", { parent: "parent" });
      yield* TestClock.adjust("1 minute");
      // The asker can still end by itself, so memory it frees is worth waiting for.
      assert.deepEqual(server.executed, []);
      yield* server.add("asked", { sender: "asker" });
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(server.executed, ["helper"]);
      yield* server.end("helper");
      yield* server.end("parent");
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(server.executed, ["helper", "asked"]);
    }),
  ),
);

test(
  "low memory holds Codex starts while turns work, and nothing else",
  isolated(
    Effect.gen(function* () {
      const server = yield* makeServer({ startsAtOnce: 4, activeTurns: 30 });
      server.memory.reading = { used: 0.9, stalled: false };
      yield* server.add("only");
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(server.executed, ["only"], "nothing would free memory by waiting");

      yield* server.add("next");
      yield* server.add("claude", { instanceId: claude });
      yield* server.outbox.enqueue([
        {
          id: "effect:steer",
          commandId: CommandId.make("command:steer"),
          threadId: threadIdOf("only"),
          request: {
            type: "provider-turn.steer",
            providerSessionId: ProviderSessionId.make("session"),
            providerThreadId: ProviderThreadId.make("provider-thread"),
            providerTurnId: ProviderTurnId.make("turn"),
            messageId: MessageId.make("message:steer"),
          },
        },
      ]);
      yield* server.outbox.notifyAvailable(["turns"]);
      yield* TestClock.adjust(1);
      assert.deepEqual(server.executed, ["only", "claude", "steer only"]);
      yield* TestClock.adjust("4 minutes");
      assert.notInclude(server.executed, "next");

      server.memory.reading = { used: 0.5, stalled: true };
      yield* TestClock.adjust("30 seconds");
      assert.notInclude(server.executed, "next");
      server.memory.reading = { used: 0.5, stalled: false };
      yield* TestClock.adjust("2 seconds");
      assert.include(server.executed, "next");
    }),
  ),
);

test(
  "a delegate waiting for its account's allowance gives its slot to another start",
  isolated(
    Effect.gen(function* () {
      const server = yield* makeServer({ startsAtOnce: 1, activeTurns: 30 });
      const allowance = yield* Deferred.make<void>();
      server.holds.set("limited", allowance);
      yield* server.add("limited");
      yield* server.add("other");
      yield* TestClock.adjust("3 seconds");
      assert.deepEqual(server.executed, ["limited", "other"]);
      yield* Deferred.succeed(allowance, undefined);
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* server.run("limited")).status, "starting", "it queues for a new slot");
      yield* TestClock.adjust("30 seconds");
      assert.equal((yield* server.run("limited")).status, "running");
    }),
  ),
);

test(
  "memory that stays full lets one start at a time through after a while",
  isolated(
    Effect.gen(function* () {
      const server = yield* makeServer({ startsAtOnce: 4, activeTurns: 30 });
      server.memory.reading = { used: 0.95, stalled: true };
      yield* server.add("long", { status: "running" });
      for (const name of ["a", "b", "c"]) yield* server.add(name);
      yield* TestClock.adjust("4 minutes");
      assert.deepEqual(server.executed, []);
      yield* TestClock.adjust("62 seconds");
      assert.deepEqual(server.executed, ["a"]);
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(server.executed, ["a"], "the first still settles");
      yield* TestClock.adjust("8 seconds");
      assert.deepEqual(server.executed, ["a", "b"]);
    }),
  ),
);

test(
  "a run left as running takes no room from new starts",
  isolated(
    Effect.gen(function* () {
      const server = yield* makeServer({ startsAtOnce: 4, activeTurns: 1 });
      const sink = yield* EventSink.EventSinkV2;
      yield* server.add("session-gone", { status: "running" });
      server.endedSessions.add(sessionIdOf("session-gone"));
      yield* server.add("turn-over", { status: "running" });
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("turn-over"),
            type: "provider-turn.updated",
            threadId: threadIdOf("turn-over"),
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make("turn-over"),
              providerThreadId: ProviderThreadId.make("provider-thread:turn-over"),
              nodeId: NodeId.make("node"),
              runAttemptId: RunAttemptId.make("attempt:turn-over"),
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          },
        ],
      });
      yield* server.add("new");
      yield* server.add("next");
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(server.executed, ["new"], "a turn that works still takes room");
    }),
  ),
);

test(
  "a start runs only once its waiting mark has ended, as a restart resends a marked one",
  isolated(
    Effect.gen(function* () {
      const server = yield* makeServer({ startsAtOnce: 1, activeTurns: 1 });
      yield* server.add("working");
      yield* server.add("held");
      yield* TestClock.adjust("15 seconds");
      assert.deepEqual((yield* server.run("held")).startWait, { retries: 0 });

      server.stuckMarks.add("held");
      yield* server.end("working");
      yield* TestClock.adjust("2 seconds");
      assert.isFalse(server.stuckMarks.has("held"), "the start was claimed");
      assert.deepEqual(server.executed, ["working"]);
      assert.deepEqual((yield* server.run("held")).startWait, { retries: 0 });

      yield* TestClock.adjust("15 seconds");
      assert.deepEqual(server.executed, ["working", "held"]);
      assert.deepEqual(server.marksAtRun.get("held"), { retries: 0, ended: true });
    }),
  ),
);

test(
  "waiting starts that are marked are not read again while they wait",
  isolated(
    Effect.gen(function* () {
      const server = yield* makeServer({ startsAtOnce: 1, activeTurns: 1 });
      yield* server.add("working");
      for (const name of ["a", "b"]) yield* server.add(name);
      yield* TestClock.adjust("15 seconds");
      const reads = server.gateRunReads();
      yield* TestClock.adjust("1 minute");
      assert.equal(server.gateRunReads(), reads);
    }),
  ),
);

test(
  "a squeeze that ended while a limit held the starts does not shorten the next one",
  isolated(
    Effect.gen(function* () {
      const server = yield* makeServer({ startsAtOnce: 4, activeTurns: 2 });
      server.memory.reading = { used: 0.95, stalled: false };
      yield* server.add("long", { status: "running" });
      yield* server.add("a");
      yield* TestClock.adjust("1 minute");
      yield* server.add("other", { status: "running" });
      yield* TestClock.adjust("5 seconds");
      server.memory.reading = { used: 0.5, stalled: false };
      yield* TestClock.adjust("10 minutes");
      server.memory.reading = { used: 0.95, stalled: false };
      yield* TestClock.adjust("5 seconds");
      yield* server.end("other");
      yield* TestClock.adjust("4 minutes");
      assert.deepEqual(server.executed, []);
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(server.executed, ["a"]);
    }),
  ),
);

it.effect.each(["cancel", "interrupt"] as const)(
  "a start's slot is free again after a %s between its claim and its run",
  (reason) =>
    isolated(
      Effect.gen(function* () {
        const server = yield* makeServer({ startsAtOnce: 1, activeTurns: 30 }, { manual: true });
        server.beforeRun.set("a", reason);
        yield* server.add("a");
        yield* Effect.exit(server.runOnce);
        assert.deepEqual(server.executed, []);
        yield* server.outbox.cancelUnsettled({
          threadId: threadIdOf("a"),
          effectTypes: ["provider-turn.start"],
          reason: "only its slot matters",
        });
        yield* server.add("b");
        yield* TestClock.adjust("11 seconds");
        yield* server.runOnce;
        assert.deepEqual(server.executed, ["b"]);
      }),
    ),
);

test(
  "counting the active turns reads only the active runs",
  isolated(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [query, params] = CodexStartGate.activeTurnsQuery(
        sql,
        [TEST_PROVIDER_INSTANCE_ID],
        [runIdOf("a")],
      ).compile();
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${query}`,
        params,
      );
      const steps = plan.map((row) => row.detail);
      for (const table of ["r", "c"])
        assert.isTrue(
          steps.some((step) =>
            step.startsWith(
              `SEARCH ${table} USING INDEX orchestration_v2_projection_runs_recovery_idx`,
            ),
          ),
          steps.join("\n"),
        );
      assert.notMatch(steps.join("\n"), /^SCAN (r|c|t|m|p|s)\b/m);
    }),
  ),
);
