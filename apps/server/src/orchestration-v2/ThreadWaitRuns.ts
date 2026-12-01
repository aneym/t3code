import type { OrchestrationV2Run, RunId } from "@t3tools/contracts";

import { runWindow } from "./CommandRunWindow.ts";
import type { ProjectionRecordFilter } from "./ProjectionStore.ts";
import { fallbackMessageId } from "./runLocalModelSelection.ts";

export const waitRunsFilter = (runId?: RunId): ProjectionRecordFilter => ({
  recentRuns: runWindow([runId]),
});

/** The run that carries `run` on: its restart continuation or quota fallback resend, transitively. */
export function latestContinuation(
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
): OrchestrationV2Run {
  let current = run;
  for (let hops = 0; hops < runs.length; hops++) {
    const next = runs.find(
      (candidate) =>
        candidate.restartContinuationOfRunId === current.id ||
        candidate.userMessageId === fallbackMessageId(current.id),
    );
    if (next === undefined) break;
    current = next;
  }
  return current;
}
