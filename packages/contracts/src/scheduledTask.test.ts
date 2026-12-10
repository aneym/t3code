import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  ScheduledTaskSchedule,
  ScheduledTaskUpsertSchedule,
} from "./scheduledTask.ts";

const encodeUpsertSchedule = Schema.encodeSync(ScheduledTaskUpsertSchedule);
const decodeSchedule = Schema.decodeUnknownSync(ScheduledTaskSchedule);
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);

describe("ScheduledTaskSchedule", () => {
  it("round-trips one-shot schedules and rejects missing or ambiguous times", () => {
    const once = { type: "once", at: "2026-07-01T09:00:00.000Z" } as const;
    expect(decodeSchedule(encodeUpsertSchedule(once))).toEqual(once);
    for (const at of [undefined, "", "tomorrow", "2026-07-01T09:00:00", "2026-99-01T09:00:00Z"]) {
      expect(() => decodeUpsertSchedule({ type: "once", at })).toThrow();
    }
  });

  it("validates optional IANA tz on fixed_time schedules", () => {
    const withTz = {
      type: "fixed_time",
      timeOfDay: "09:00",
      weekdays: [1, 2, 3, 4, 5],
      tz: "America/New_York",
    } as const;
    expect(decodeSchedule(encodeUpsertSchedule(withTz))).toEqual(withTz);
    expect(
      decodeUpsertSchedule({ type: "fixed_time", timeOfDay: "08:30", tz: "Europe/Berlin" }),
    ).toEqual({ type: "fixed_time", timeOfDay: "08:30", tz: "Europe/Berlin" });
    expect(decodeUpsertSchedule({ type: "fixed_time", timeOfDay: "08:30", tz: "UTC" })).toEqual({
      type: "fixed_time",
      timeOfDay: "08:30",
      tz: "UTC",
    });
    for (const tz of ["", "   ", "Mars/Phobos", "EST+99"]) {
      expect(() => decodeUpsertSchedule({ type: "fixed_time", timeOfDay: "09:00", tz })).toThrow();
    }
  });

  it("keeps legacy sub-minute persisted schedules readable", () => {
    expect(
      decodeSchedule({
        type: "interval",
        everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS - 1,
      }),
    ).toEqual({
      type: "interval",
      everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS - 1,
    });
  });
});

it.each(["literal", " ", "\t\n", "{{body.bad", "{{unknown.field}}"])(
  "rejects invalid dedupe template %s",
  (replayKey) => {
    expect(() => decodeUpsertSchedule({ type: "webhook", dedupe: { replayKey } })).toThrow();
    expect(() =>
      decodeUpsertSchedule({ type: "webhook", dedupe: { coalesceKey: replayKey } }),
    ).toThrow();
  },
);
describe("webhook filters", () => {
  const accepts = (filters: unknown) => {
    try {
      decodeUpsertSchedule({ type: "webhook", filters });
      return true;
    } catch {
      return false;
    }
  };

  it("rejects empty or unknown paths, unknown ops, and values that do not fit the op", () => {
    expect(accepts([{ path: "", op: "exists" }])).toBe(false);
    expect(accepts([{ path: "  ", op: "exists" }])).toBe(false);
    expect(accepts([{ path: "request", op: "exists" }])).toBe(false);
    expect(accepts([{ path: "header.x-github-event", op: "exists" }])).toBe(false);
    expect(accepts([{ path: "body.action", op: "in", value: "opened" }])).toBe(false);
    expect(accepts([{ path: "body.action", op: "in", value: [] }])).toBe(false);
    for (const value of ["", " opened", "opened ", "a,b"]) {
      expect(accepts([{ path: "body.action", op: "in", value: [value] }])).toBe(false);
    }
    expect(accepts([{ path: "body.label.name", op: "in", value: ["needs review"] }])).toBe(true);
    expect(accepts([{ path: "body.action", op: "equals" }])).toBe(false);
    expect(accepts([{ path: "body.action", op: "matches", value: "^opened$" }])).toBe(false);
  });
});
