import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { isSameSchedule, nextScheduledRunAt } from "./Schedule.ts";

describe("scheduled task schedule calculation", () => {
  it("skips to the next matching fixed-time weekday", () => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
      DateTime.makeZonedUnsafe(
        {
          year: 2026,
          month: 7,
          day: 3,
          hour: 10,
          minute: 0,
          second: 0,
          millisecond: 0,
        },
        { timeZone: "America/Los_Angeles", adjustForTimeZone: true },
      ),
    );
    const parts = next ? DateTime.toParts(next) : null;
    expect(parts?.weekDay).toBe(1);
    expect(parts?.hour).toBe(9);
    expect(parts?.minute).toBe(0);
  });

  it.each(["2026-07-01T08:00:00.000Z", "2026-07-01T10:00:00.000Z"])(
    "keeps a one-shot due time before or after %s",
    (from) => {
      const next = nextScheduledRunAt(
        { type: "once", at: "2026-07-01T09:00:00.000Z" },
        DateTime.makeUnsafe(from),
      );
      expect(next && DateTime.formatIso(next)).toBe("2026-07-01T09:00:00.000Z");
    },
  );

  it("honors explicit IANA tz without drifting into server local zone", () => {
    const berlinFrom = DateTime.makeZonedUnsafe("2026-07-01T10:00:00.000Z", {
      timeZone: "Europe/Berlin",
    });
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "09:00", tz: "America/New_York" },
      berlinFrom,
    );
    expect(next && DateTime.formatIso(DateTime.toUtc(next))).toBe("2026-07-01T13:00:00.000Z");
  });

  it("adjusts UTC instant across DST transitions for explicit IANA tz", () => {
    const beforeSpringForward = DateTime.makeZonedUnsafe("2026-03-07T15:00:00.000Z", {
      timeZone: "Europe/Berlin",
    });
    const nextEdt = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "09:00", tz: "America/New_York" },
      beforeSpringForward,
    );
    expect(nextEdt && DateTime.formatIso(DateTime.toUtc(nextEdt))).toBe("2026-03-08T13:00:00.000Z");

    const beforeFallBack = DateTime.makeZonedUnsafe("2026-10-31T15:00:00.000Z", {
      timeZone: "Europe/Berlin",
    });
    const nextEst = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "09:00", tz: "America/New_York" },
      beforeFallBack,
    );
    expect(nextEst && DateTime.formatIso(DateTime.toUtc(nextEst))).toBe("2026-11-01T14:00:00.000Z");
  });

  it("compares schedules structurally", () => {
    expect(
      isSameSchedule(
        { type: "once", at: "2026-07-01T09:00:00.000Z" },
        { type: "once", at: "2026-07-01T09:00:00.000Z" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "once", at: "2026-07-01T09:00:00.000Z" },
        { type: "once", at: "2026-07-02T09:00:00.000Z" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 60_000 }),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 30_000 }),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [5, 1] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 5, 5] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [] },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:30" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", tz: "America/New_York" },
        { type: "fixed_time", timeOfDay: "09:00", tz: "America/New_York" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", tz: "America/New_York" },
        { type: "fixed_time", timeOfDay: "09:00", tz: "Europe/Berlin" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", tz: "America/New_York" },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "interval", everyMs: 60_000 },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(false);
  });
});
