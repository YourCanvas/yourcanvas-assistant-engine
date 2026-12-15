import assert from "node:assert/strict";
import { test } from "node:test";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import { checkSchedule, scheduleTimes } from "@yourcanvas/protocol/widget/rrule";

const SAVED = Date.parse("2026-11-22T08:13:42Z");
const at = (iso: string) => Date.parse(iso);
const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());

function first(rrule: string, timeZone: string, n: number, from = SAVED): string[] {
  const out: string[] = [];
  for (const time of scheduleTimes({ rrule, timeZone }, Math.min(from, SAVED)).after(from)) {
    out.push(iso(time)!);
    if (out.length === n) break;
  }
  return out;
}

test("a daily, weekly and monthly rule give their times in the task's time zone", () => {
  assert.deepEqual(first("FREQ=DAILY;BYHOUR=7;BYMINUTE=0", "Europe/Amsterdam", 2), ["2026-11-23T06:00:00.000Z", "2026-11-24T06:00:00.000Z"]);
  assert.deepEqual(first("RRULE:FREQ=WEEKLY;BYDAY=MO,FR;BYHOUR=7", "Europe/Amsterdam", 3),
    ["2026-11-23T06:00:00.000Z", "2026-11-27T06:00:00.000Z", "2026-11-30T06:00:00.000Z"]);
  assert.deepEqual(first("FREQ=MONTHLY;BYDAY=-1FR;BYHOUR=9;BYMINUTE=30", "America/New_York", 2), ["2026-11-27T14:30:00.000Z", "2026-12-25T14:30:00.000Z"]);
  assert.deepEqual(first("FREQ=YEARLY;BYMONTH=1;BYDAY=1MO;BYHOUR=8", "UTC", 2), ["2027-01-04T08:00:00.000Z", "2028-01-03T08:00:00.000Z"]);
  assert.deepEqual(first("FREQ=MONTHLY;BYMONTHDAY=-1", "UTC", 3), ["2026-11-30T00:00:00.000Z", "2026-12-31T00:00:00.000Z", "2027-01-31T00:00:00.000Z"]);
  assert.deepEqual(first("FREQ=MONTHLY;BYMONTHDAY=31", "UTC", 2), ["2026-12-31T00:00:00.000Z", "2027-01-31T00:00:00.000Z"], "a month without the day is skipped");
});

test("an interval counts from the start of the day the schedule was saved on", () => {
  assert.deepEqual(first("FREQ=HOURLY;INTERVAL=5", "UTC", 2), ["2026-11-22T10:00:00.000Z", "2026-11-22T15:00:00.000Z"]);
  assert.deepEqual(first("FREQ=WEEKLY;INTERVAL=2;BYDAY=TU", "UTC", 2), ["2026-12-01T00:00:00.000Z", "2026-12-15T00:00:00.000Z"], "the week of the save (from Monday) is the first of every two");
  assert.deepEqual(first("FREQ=MINUTELY;INTERVAL=10;BYHOUR=9;BYMINUTE=0,10,20", "UTC", 4),
    ["2026-11-22T09:00:00.000Z", "2026-11-22T09:10:00.000Z", "2026-11-22T09:20:00.000Z", "2026-11-23T09:00:00.000Z"]);
});

test("a time the clock skips runs after the gap; a time the clock passes twice runs once", () => {
  // Europe/Amsterdam: 2027-03-28 02:00 jumps to 03:00; 2026-10-25 03:00 goes back to 02:00.
  assert.deepEqual(first("FREQ=DAILY;BYHOUR=2;BYMINUTE=30", "Europe/Amsterdam", 3, at("2027-03-27T00:00:00Z")),
    ["2027-03-27T01:30:00.000Z", "2027-03-28T01:30:00.000Z", "2027-03-29T00:30:00.000Z"]);
  assert.deepEqual(first("FREQ=DAILY;BYHOUR=2;BYMINUTE=30", "Europe/Amsterdam", 3, at("2026-10-24T00:00:00Z")),
    ["2026-10-24T00:30:00.000Z", "2026-10-25T00:30:00.000Z", "2026-10-26T01:30:00.000Z"]);
  assert.deepEqual(first("FREQ=DAILY;BYHOUR=2,3;BYMINUTE=30", "Europe/Amsterdam", 2, at("2027-03-28T00:00:00Z")),
    ["2027-03-28T01:30:00.000Z", "2027-03-29T00:30:00.000Z"], "02:30 and 03:30 on the day of the gap are one time");
});

test("UNTIL ends the times, and the times far after the save come as fast as the first", () => {
  assert.deepEqual(first("FREQ=DAILY;BYHOUR=7;UNTIL=20261124", "UTC", 5), ["2026-11-23T07:00:00.000Z", "2026-11-24T07:00:00.000Z"]);
  assert.deepEqual(first("FREQ=DAILY;BYHOUR=7;UNTIL=20261124T070000Z", "UTC", 5), ["2026-11-23T07:00:00.000Z", "2026-11-24T07:00:00.000Z"]);
  const start = performance.now();
  assert.deepEqual(first("FREQ=MINUTELY;INTERVAL=5", "Europe/Amsterdam", 2, at("2036-06-01T12:01:00Z")), ["2036-06-01T12:05:00.000Z", "2036-06-01T12:10:00.000Z"]);
  assert.deepEqual(first("FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29", "UTC", 1), ["2028-02-29T00:00:00.000Z"]);
  assert.ok(performance.now() - start < 200, "no walk from the save to ten years later");
});

test("a schedule is refused in plain words when it is not one the engine reads", () => {
  const refusals: Array<[string, string, string]> = [
    ["FREQ=DAILY;BYHOUR=25", "UTC", "when.rrule has BYHOUR=25: BYHOUR takes whole numbers from 0 to 23."],
    ["FREQ=DAILY;COUNT=3", "UTC", "when.rrule has COUNT, which the engine does not read. It reads FREQ, INTERVAL, UNTIL, BYMONTH, BYMONTHDAY, BYDAY, BYHOUR, BYMINUTE and WKST."],
    ["FREQ=DAILY;X-FOO=1", "UTC", "when.rrule has X-FOO, which the engine does not read. It reads FREQ, INTERVAL, UNTIL, BYMONTH, BYMONTHDAY, BYDAY, BYHOUR, BYMINUTE and WKST."],
    ["BYHOUR=7", "UTC", "when.rrule needs FREQ: MINUTELY, HOURLY, DAILY, WEEKLY, MONTHLY or YEARLY."],
    ["FREQ=FOO", "UTC", "when.rrule needs FREQ: MINUTELY, HOURLY, DAILY, WEEKLY, MONTHLY or YEARLY."],
    ["FREQ=DAILY;BYHOUR=7;BYHOUR=8", "UTC", "when.rrule has BYHOUR twice."],
    ["FREQ=DAILY;BYDAY=1MO", "UTC", "when.rrule has BYDAY=1MO: a number before a day goes only with FREQ=MONTHLY or YEARLY."],
    ["FREQ=DAILY;UNTIL=tomorrow", "UTC", "when.rrule has UNTIL=tomorrow: UNTIL takes a date, 20261231, or a time, 20261231T070000Z."],
    ["FREQ=DAILY;BYHOUR=7", "Mars/Olympus", "when.timeZone is not a time zone the engine knows; use one such as Europe/Amsterdam."],
    ["FREQ=SECONDLY", "UTC", "A schedule may run at most every 5 minutes; this one runs 1 second apart."],
    ["FREQ=MINUTELY;INTERVAL=2", "UTC", "A schedule may run at most every 5 minutes; this one runs 2 minutes apart."],
    ["FREQ=HOURLY;BYMINUTE=0,3", "UTC", "A schedule may run at most every 5 minutes; this one runs 3 minutes apart."],
    ["FREQ=DAILY;BYHOUR=23,0;BYMINUTE=58,1", "UTC", "A schedule may run at most every 5 minutes; this one runs 3 minutes apart."],
    ["FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30", "UTC", "when.rrule gives no time after now."],
    ["FREQ=DAILY;UNTIL=20261001", "UTC", "when.rrule gives no time after now."],
  ];
  for (const [rrule, timeZone, words] of refusals) {
    assert.throws(() => checkSchedule({ rrule, timeZone }, SAVED), (e: unknown) => e instanceof Plain && e.message === words, `${rrule} ${timeZone}`);
  }
  checkSchedule({ rrule: "FREQ=MINUTELY;INTERVAL=5", timeZone: "UTC" }, SAVED);
  checkSchedule({ rrule: "freq=weekly;byday=mo", timeZone: "Europe/Amsterdam" }, SAVED);
});
