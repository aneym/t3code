import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

const MAX_DELAY = Duration.minutes(15);

interface FailedCheck {
  readonly failures: number;
  readonly delay: Duration.Duration;
  readonly retryAt: number;
}

/** Spaces out checks of a project path that keep failing, such as one on a hung drive. */
export const make = (baseDelay: Duration.Duration) => {
  const failed = new Map<string, FailedCheck>();

  const reset = (path: string) => Effect.sync(() => void failed.delete(path));

  const recordFailure = Effect.fnUntraced(function* (path: string) {
    const failures = (failed.get(path)?.failures ?? 0) + 1;
    const delay = Duration.min(
      Duration.times(baseDelay, 2 ** Math.min(failures - 1, 16)),
      MAX_DELAY,
    );
    failed.set(path, {
      failures,
      delay,
      retryAt: (yield* Clock.currentTimeMillis) + Duration.toMillis(delay),
    });
    return delay;
  });

  const isWaiting = (path: string) =>
    Effect.map(Clock.currentTimeMillis, (now) => now < (failed.get(path)?.retryAt ?? 0));

  return {
    recordFailure,
    reset,
    isWaiting,
    currentDelay: (path: string) => failed.get(path)?.delay ?? baseDelay,
  };
};
