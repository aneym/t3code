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
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { AgentMemoryReader, type AgentMemory } from "../process/agentMemory.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexStartGate from "./CodexStartGate.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  makeMessage,
  makePersistenceLayers,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const threadIdOf = (name: string) => ThreadId.make(`thread:${name}`);
const runIdOf = (name: string) => RunId.make(`run:${name}`);

/** A server whose agents take every turn at once and work until the test ends them. */
const makeServer = Effect.fnUntraced(function* (limits: {
  readonly startsAtOnce: number;
  readonly activeTurns: number;
}) {
  const sink = yield* EventSink.EventSinkV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const memory: { reading: AgentMemory | undefined } = { reading: undefined };
  const executed: Array<string> = [];
  const holds = new Map<string, Deferred.Deferred<void>>();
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
    } = {},
  ) {
    const now = yield* DateTime.now;
    const threadId = threadIdOf(name);
    const status = options.status ?? "starting";
    const messageId = MessageId.make(`message:${name}`);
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
        runEvent(
          `run:${name}`,
          "run.created",
          makeRun(threadId, runIdOf(name), now, {
            status,
            userMessageId: messageId,
            activeAttemptId: RunAttemptId.make(`attempt:${name}`),
            providerInstanceId: options.instanceId ?? TEST_PROVIDER_INSTANCE_ID,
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
        ServerSettings.layerTest({ codexStartLimits: limits }),
        Layer.succeed(AgentMemoryReader, () => Effect.sync(() => memory.reading)),
        Layer.effect(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          Effect.gen(function* () {
            const empty = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
            return ProviderInstanceRegistry.ProviderInstanceRegistry.of({
              ...empty,
              listInstances: Effect.succeed([
                { instanceId: TEST_PROVIDER_INSTANCE_ID, driverKind: "codex" },
                { instanceId: claude, driverKind: "claudeAgent" },
              ] as never),
            });
          }),
        ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
    ),
  );
  const layerWorker = EffectWorker.layerWithOptions({ workerId: "gate" }).pipe(
    Layer.provideMerge(layerGate),
    Layer.provide(
      Layer.succeed(
        EffectWorker.OrchestrationEffectExecutorV2,
        EffectWorker.OrchestrationEffectExecutorV2.of({
          execute: Effect.fnUntraced(function* (effect, options) {
            const name = effect.threadId.slice("thread:".length);
            executed.push(effect.request.type === "provider-turn.start" ? name : `steer ${name}`);
            if (effect.request.type !== "provider-turn.start") return;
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
  yield* EffectWorker.runDaemonWithOptions().pipe(
    Effect.provide(yield* Layer.build(layerWorker)),
    Effect.forkScoped,
  );
  return {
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

      // The first starts settle; the limit on working turns holds the others for good.
      yield* TestClock.adjust("5 minutes");
      assert.deepEqual(server.executed, burst.slice(0, 5));

      for (const name of burst) {
        yield* server.end(name);
        yield* TestClock.adjust("30 seconds");
      }
      assert.deepEqual(server.executed, burst);
      assert.isAtMost(server.mostStarting(), 3);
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
      yield* TestClock.adjust("5 minutes");
      assert.notInclude(server.executed, "next");

      server.memory.reading = { used: 0.5, stalled: true };
      yield* TestClock.adjust("1 minute");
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
