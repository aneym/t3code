import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const driver = ProviderDriverKind.make("codex");
const threadId = ThreadId.make("thread:unsent-start");

/** Sends one message to a Codex whose first app-servers stop answering while the turn starts. */
const sendThroughLostAppServers = Effect.fnUntraced(function* (input: {
  readonly lost: number;
  readonly promptSent: boolean;
}) {
  const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  let starts = 0;
  const base = makeCapturingCodexAdapter(captured, { response: "Done.", modelSelection });
  const adapter = {
    ...base,
    openSession: (session) =>
      Effect.gen(function* () {
        const runtime = yield* base.openSession(session);
        const ended = yield* Deferred.make<
          never,
          ProviderAdapter.ProviderAdapterEventStreamError
        >();
        return {
          ...runtime,
          events: Stream.merge(runtime.events, Stream.fromEffect(Deferred.await(ended))),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              starts += 1;
              if (starts > input.lost) return yield* runtime.startTurn(turnInput);
              // Every thread of a retired app-server sees its stream fail before its own start does.
              yield* Deferred.fail(
                ended,
                new ProviderAdapter.ProviderAdapterEventStreamError({
                  driver,
                  providerSessionId: session.providerSessionId,
                  cause: "the app-server did not answer",
                }),
              );
              yield* Effect.sleep("1 second");
              return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                driver,
                threadId: turnInput.threadId,
                providerThreadId: turnInput.providerThread.id,
                runId: turnInput.runId,
                cause: "the app-server did not answer",
                ...(!input.promptSent && { refusedBeforePrompt: true, runtimeLost: true }),
              });
            }),
        } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
      }),
  } satisfies ProviderAdapter.ProviderAdapter["Service"];

  return yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make("project:unsent-start"),
      title: "Unsent start",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("send"),
      threadId,
      messageId: MessageId.make("message:unsent-start"),
      text: "Do it once",
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
    });
    for (let minute = 0; minute < 15; minute++) yield* TestClock.adjust("1 minute");
    const projection = yield* orchestrator.getThreadProjection(threadId);
    return {
      starts,
      retries: projection.runs[0]?.startWait?.retries,
      prompts: (yield* Ref.get(captured)).map((turn) => turn.text),
      runs: projection.runs.map((run) => run.status),
      errors: projection.turnItems.filter((item) => item.type === "error").length,
    };
  }).pipe(
    Effect.provide(
      ProviderReplayHarness.layerWithRegistry(
        { name: "unsent-start" },
        ProviderAdapterRegistry.layerSingle(adapter),
        { databaseLayer: SqlitePersistence.layerMemory },
      ).pipe(Layer.provide(NodeServices.layer)),
    ),
  );
}, Effect.scoped);

it.effect("starts a turn again after app-servers were lost before its prompt, once each", () =>
  Effect.gen(function* () {
    const result = yield* sendThroughLostAppServers({ lost: 2, promptSent: false });
    assert.deepEqual(result, {
      starts: 3,
      retries: 2,
      prompts: ["Do it once"],
      runs: ["completed"],
      errors: 0,
    });
  }),
);

it.effect("gives up on a turn whose app-server never answers", () =>
  Effect.gen(function* () {
    const result = yield* sendThroughLostAppServers({ lost: Infinity, promptSent: false });
    assert.deepEqual(result.runs, ["failed"]);
    assert.equal(result.starts, 6);
    assert.equal(result.errors, 1);
  }),
);

it.effect("never sends a prompt again that the app-server may have taken", () =>
  Effect.gen(function* () {
    const result = yield* sendThroughLostAppServers({ lost: 1, promptSent: true });
    assert.deepEqual(result.runs, ["failed"]);
    assert.equal(result.starts, 1);
  }),
);
