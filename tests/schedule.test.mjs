import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { scheduleOf, scheduleCron } from "../shared/schedule.mjs";

// Existing schedules must survive the visual editor without being replaced by a default daily task.
test("existing simple and advanced schedules retain their execution pattern", () => {
  for (const cron of [
    "0 9 * * *",
    "15 8 * * 5",
    "30 10 31 * *",
    "45 * * * *",
    "0 9 * * 1-5",
    "*/10 9-18 * * 1-5",
  ]) {
    const fields = scheduleOf({ when: { cron } });
    assert.equal(scheduleCron({ ...fields, schedule: fields.mode }), cron);
  }
  const sunday = scheduleOf({ when: { cron: "0 9 * * 7" } });
  assert.equal(sunday.weekday, "0");
  assert.equal(scheduleCron({ ...sunday, schedule: sunday.mode }), "0 9 * * 0");
});

test("invalid picker values fail instead of silently choosing another day", () => {
  for (const input of [
    { schedule: "weekly", time: "09:00", weekday: "7" },
    { schedule: "monthly", time: "09:00", monthday: "0" },
    { schedule: "monthly", time: "09:00", monthday: "32" },
    { schedule: "daily", time: "25:00" },
    { schedule: "hourly", minute: "60" },
  ])
    assert.throws(() => scheduleCron(input), /请选择/);
});

const core = process.env.AUTOLOOP_DESK_CORE || path.resolve(import.meta.dirname, "../core");
test(
  "picked times reach the intended day in the actual scheduler, including short months",
  { skip: !existsSync(path.join(core, "kernel/cron.ts")) },
  async () => {
    const { parseCron, nextRun } = await import(
      pathToFileURL(path.join(core, "kernel/cron.ts")).href
    );
    const now = Date.parse("2026-11-15T00:00:00+08:00");
    const cases = [
      [{ schedule: "daily", time: "09:15" }, "2026-11-15T09:15:00+08:00"],
      [
        { schedule: "weekly", time: "09:15", weekday: "1" },
        "2026-11-16T09:15:00+08:00",
      ],
      [
        { schedule: "monthly", time: "08:30", monthday: "31" },
        "2026-12-31T08:30:00+08:00",
      ],
      [{ schedule: "hourly", minute: "15" }, "2026-11-15T00:15:00+08:00"],
    ];
    for (const [input, expected] of cases)
      assert.equal(
        nextRun(parseCron(scheduleCron(input)), now, "Asia/Shanghai"),
        Date.parse(expected),
      );
  },
);
