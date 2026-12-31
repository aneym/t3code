import {
  type ProviderInstanceId,
  type ProviderSessionId,
  RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { AgentMemoryReader } from "../process/agentMemory.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

/** Starts wait from here on, which leaves room for what the running turns still launch. */
const MEMORY_FULL = 0.8;
/** Memory can stay full for as long as one long turn runs; from then on one start at a time goes. */
const MEMORY_HOLD_LIMIT = Duration.minutes(5);
/** A start keeps its slot this long after Codex took the turn, while its helpers load. */
const SETTLE = Duration.seconds(10);
const CHECK_INTERVAL = Duration.seconds(1);
const IDLE_INTERVAL = Duration.seconds(30);
/** A delegate waiting longer than this for its provider's allowance gives its slot back. */
const PARK_AFTER = Duration.seconds(1);

export class CodexStartGateError extends Schema.TaggedError<CodexStartGateError>()(
  "CodexStartGateError",
  { runId: RunId, cause: Schema.Defect() },
) {
  override get message() {
    return `Could not end the wait of the Codex start for run ${this.runId}.`;
  }
}

type Claimed = Option.Option<EffectOutbox.OrchestrationEffectV2>;

/**
 * All Codex threads of a server share one app-server and one memory limit, so a burst of starts can
 * stall every one of them. Starts over the limit stay in the effect outbox: they keep their
 * order, hold no worker, and never delay a steer. Restart continuations share these slots across providers.
 */
export class CodexStartGate extends Context.Service<
  CodexStartGate,
  {
    /**
     * Runs one claim, telling it whose starts to leave in the outbox. A claimed start holds a slot
     * until the scope closes.
     */
    readonly claim: <E>(
      claim: (
        heldInstances: ReadonlyArray<ProviderInstanceId> | undefined,
      ) => Effect.Effect<Claimed, E>,
    ) => Effect.Effect<Claimed, E, Scope.Scope>;
    /**
     * Ends the waiting mark of a claimed start. The start must not run when this fails: a restart
     * sends a marked one again, even if Codex already has its prompt.
     */
    readonly begin: (threadId: ThreadId, runId: RunId) => Effect.Effect<void, CodexStartGateError>;
    /** The instances whose starts this gate wakes itself. */
    readonly instances: Effect.Effect<ReadonlyArray<ProviderInstanceId>>;
    /** Gives the slot back while a claimed start waits for something else, then queues for a new one. */
    readonly park: <A, E>(effectId: string, wait: Effect.Effect<A, E>) => Effect.Effect<A, E>;
    /** Wakes waiting starts when the gate opens and marks them as waiting until then. */
    readonly run: Effect.Effect<never>;
  }
>()("t3/orchestration-v2/CodexStartGate") {}

/**
 * Turns the agents work on or are starting, with the provider session that runs each. One that waits
 * for a thread it asked for work, or for the user, is left out: it would keep the start it waits for
 * out. So is one whose provider turns all ended, which nothing would end any more.
 */
export const activeTurnsQuery = (
  sql: SqlClient.SqlClient,
  codex: ReadonlyArray<ProviderInstanceId>,
  starting: ReadonlyArray<RunId>,
) => {
  // SQLite needs the partial index's own WHERE term to use it; a narrower one does not count.
  const indexed = (run: "r" | "c") =>
    sql`${sql(run)}.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')`;
  return sql<{ readonly run_id: RunId; readonly session_id: ProviderSessionId | null }>`
    SELECT r.run_id, s.provider_session_id AS session_id
    FROM orchestration_v2_projection_runs r
    LEFT JOIN orchestration_v2_projection_provider_threads s
      ON s.provider_thread_id = r.provider_thread_id
    WHERE ${indexed("r")}
      AND r.status IN ('starting', 'running')
      AND r.provider_instance_id IN ${sql.in(codex)}
      AND (r.status = 'running' OR r.run_id IN (
        SELECT value FROM json_each(${JSON.stringify(starting)})
      ))
      AND (
        NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_provider_turns p
          WHERE p.run_attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_provider_turns p
          WHERE p.run_attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
            AND p.status IN ('pending', 'running')
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runtime_requests q
        WHERE q.thread_id = r.thread_id AND q.status = 'pending'
      )
      AND r.thread_id NOT IN (
        SELECT requester FROM (
          SELECT c.thread_id, COALESCE(
            json_extract(t.payload_json, '$.delegatedFrom.threadId'),
            CASE WHEN json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
              THEN json_extract(t.payload_json, '$.lineage.parentThreadId') END,
            json_extract(m.payload_json, '$.senderThreadId')
          ) AS requester
          FROM orchestration_v2_projection_runs c
          JOIN orchestration_v2_projection_threads t ON t.thread_id = c.thread_id
          LEFT JOIN orchestration_v2_projection_messages m
            ON m.message_id = json_extract(c.payload_json, '$.userMessageId')
          WHERE ${indexed("c")} AND c.status IN ('preparing', 'starting', 'running')
        ) WHERE requester IS NOT NULL AND requester <> thread_id
      )
  `;
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const memory = (yield* AgentMemoryReader)("codex").pipe(
    Effect.provideService(FileSystem.FileSystem, yield* FileSystem.FileSystem),
    Effect.provideService(AgentScope, yield* AgentScope),
  );
  const lock = yield* Semaphore.make(1);
  const wake = yield* Queue.sliding<void>(1);
  /** Claimed starts by effect, until they finish and settle. */
  const starting = new Map<string, { readonly runId: RunId; until: number }>();

  let memoryFullSince: number | undefined;

  const instances = registry.listInstances.pipe(
    Effect.map((all) =>
      all.flatMap(({ driverKind, instanceId }) => (driverKind === "codex" ? [instanceId] : [])),
    ),
  );

  const pendingStarts = (codex: ReadonlyArray<ProviderInstanceId>) =>
    sql<{
      readonly run_id: RunId;
      readonly thread_id: ThreadId;
      readonly available_at: string;
      readonly unmarked: 0 | 1;
    }>`
      SELECT r.run_id, r.thread_id, e.available_at,
        r.status = 'starting' AND (
          json_type(r.payload_json, '$.startWait') IS NULL
          OR json_type(r.payload_json, '$.startWait.ended') IS NOT NULL
        ) AS unmarked
      FROM orchestration_v2_effect_outbox e
      JOIN orchestration_v2_projection_runs r ON r.run_id = json_extract(e.payload_json, '$.runId')
      WHERE e.status = 'pending' AND e.effect_type = 'provider-turn.start'
        AND (r.provider_instance_id IN ${sql.in(codex)}
          OR json_extract(r.payload_json, '$.restartContinuationOfRunId') IS NOT NULL)
      ORDER BY e.available_at, e.created_at, e.effect_id
    `.pipe(NodeSqliteClient.readOnly, Effect.withTracerEnabled(false));

  /** A run left as running after its session ended counts for nothing. */
  const activeTurns = Effect.fnUntraced(function* (codex: ReadonlyArray<ProviderInstanceId>) {
    const claimed = new Set([...starting.values()].map((start) => start.runId));
    const rows = yield* activeTurnsQuery(sql, codex, [...claimed]).pipe(
      NodeSqliteClient.readOnly,
      Effect.withTracerEnabled(false),
    );
    const live = yield* Effect.filter(rows, ({ run_id, session_id }) =>
      claimed.has(run_id)
        ? Effect.succeed(true)
        : session_id === null
          ? Effect.succeed(false)
          : sessions.isLive(session_id),
    );
    return live.length;
  });

  const isOpen = Effect.fnUntraced(function* (codex: ReadonlyArray<ProviderInstanceId>) {
    const now = yield* Clock.currentTimeMillis;
    for (const [effectId, start] of starting) if (start.until <= now) starting.delete(effectId);
    // Read even while a limit closes the gate, so the hold counts one unbroken squeeze.
    const reading = yield* memory;
    const full = reading !== undefined && (reading.used >= MEMORY_FULL || reading.stalled);
    memoryFullSince = full ? (memoryFullSince ?? now) : undefined;
    const { codexStartLimits: limits } = yield* settings.getSettings;
    if (starting.size >= limits.startsAtOnce) return false;
    if (codex.length === 0) return true;
    const active = yield* activeTurns(codex);
    if (active >= limits.activeTurns) return false;
    // With no turn left to free memory, waiting would never end.
    if (active === 0 || memoryFullSince === undefined) return true;
    return starting.size === 0 && now - memoryFullSince >= Duration.toMillis(MEMORY_HOLD_LIMIT);
  });
  // A gate that cannot read its state must not stop every start; the limits return with the next read.
  const openOrUnknown = (codex: ReadonlyArray<ProviderInstanceId>) =>
    isOpen(codex).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not check the Codex start limits", cause).pipe(Effect.as(true)),
      ),
    );

  /** Shows a start as waiting, or as no longer waiting, for the gate. */
  const setWaiting = Effect.fn("CodexStartGate.setWaiting")(function* (
    threadId: ThreadId,
    runId: RunId,
    waiting: boolean,
  ) {
    const run = yield* projections.getRun(threadId, runId);
    const shown = run?.startWait !== undefined && run.startWait.ended !== true;
    if (run?.status !== "starting" || run.activeAttemptId === null || shown === waiting)
      return true;
    const retries = run.startWait?.retries ?? 0;
    const { committed } = yield* eventSink.writeIfRunCurrent({
      threadId,
      runId,
      activeAttemptId: run.activeAttemptId,
      expectedStatus: "starting",
      events: [
        {
          id: yield* ids.allocate.event({ threadId }),
          type: "run.updated",
          threadId,
          runId,
          providerInstanceId: run.providerInstanceId,
          occurredAt: yield* DateTime.now,
          payload: { ...run, startWait: waiting ? { retries } : { retries, ended: true } },
        },
      ],
    });
    return committed;
  });

  const claim: CodexStartGate["Service"]["claim"] = Effect.fnUntraced(function* (run) {
    const codex = yield* instances;
    return yield* lock.withPermits(1)(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const pending = yield* pendingStarts(codex).pipe(Effect.orElseSucceed(() => []));
          const open = pending.length > 0 && (yield* restore(openOrUnknown(codex)));
          if (pending.length > 0) yield* Queue.offer(wake, undefined);
          const claimed = yield* restore(run(open ? undefined : codex));
          if (
            !open ||
            Option.isNone(claimed) ||
            claimed.value.request.type !== "provider-turn.start"
          )
            return claimed;
          const { id, threadId, request } = claimed.value;
          const gated =
            pending.some((start) => start.run_id === request.runId) ||
            (yield* projections.getRun(threadId, request.runId).pipe(
              Effect.map(
                (found) =>
                  found !== undefined &&
                  (codex.includes(found.providerInstanceId) ||
                    found.restartContinuationOfRunId !== undefined),
              ),
              Effect.orElseSucceed(() => true),
            ));
          if (!gated) return claimed;
          starting.set(id, { runId: request.runId, until: Infinity });
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              const start = starting.get(id);
              if (start !== undefined)
                start.until = (yield* Clock.currentTimeMillis) + Duration.toMillis(SETTLE);
            }),
          );
          return claimed;
        }),
      ),
    );
  });

  const check = Effect.gen(function* () {
    const codex = yield* instances;
    // Under the lock, so a start claimed meanwhile is not marked as waiting again.
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const pending = yield* pendingStarts(codex);
        if (pending.length === 0) {
          memoryFullSince = undefined;
          return false;
        }
        const now = DateTime.formatIso(yield* DateTime.now);
        const due = pending.filter((start) => start.available_at <= now);
        if (due.length === 0) return true;
        if (yield* openOrUnknown(codex)) yield* outbox.notifyAvailable(["turns"]);
        else
          yield* Effect.forEach(
            due.filter((start) => start.unmarked === 1),
            (start) => setWaiting(start.thread_id, start.run_id, true),
            { discard: true },
          );
        return true;
      }),
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not wake waiting Codex starts", cause).pipe(Effect.as(true)),
    ),
  );

  const park: CodexStartGate["Service"]["park"] = (effectId, wait) =>
    Effect.suspend(() => {
      const start = starting.get(effectId);
      if (start === undefined) return wait;
      const reenter = Effect.gen(function* () {
        while (!starting.has(effectId)) {
          const codex = yield* instances;
          yield* lock.withPermits(1)(
            Effect.gen(function* () {
              if (yield* openOrUnknown(codex)) starting.set(effectId, start);
            }),
          );
          if (!starting.has(effectId)) yield* Effect.sleep(CHECK_INTERVAL);
        }
      });
      return Effect.gen(function* () {
        yield* Effect.sleep(PARK_AFTER).pipe(
          Effect.andThen(Effect.sync(() => starting.delete(effectId))),
          Effect.forkScoped,
        );
        return yield* wait;
      }).pipe(
        Effect.scoped,
        Effect.tap(() => reenter),
      );
    });

  const begin: CodexStartGate["Service"]["begin"] = Effect.fn("CodexStartGate.begin")(
    function* (threadId, runId) {
      if (!(yield* setWaiting(threadId, runId, false)))
        return yield* Effect.fail("The run changed while its wait ended.");
    },
    (effect, _threadId, runId) =>
      effect.pipe(Effect.mapError((cause) => new CodexStartGateError({ runId, cause }))),
  );

  return CodexStartGate.of({
    claim,
    begin,
    instances,
    park,
    run: check.pipe(
      Effect.flatMap((pending) =>
        pending
          ? Effect.sleep(CHECK_INTERVAL)
          : Queue.take(wake).pipe(Effect.timeoutOption(IDLE_INTERVAL)),
      ),
      Effect.forever,
    ),
  });
});

export const layer = Layer.effect(CodexStartGate, make);
