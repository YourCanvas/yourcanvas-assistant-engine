import assert from "node:assert/strict";
import { test } from "node:test";
import { data, refused, withCanvas } from "./support/canvas.ts";
import { inZone, testEngine } from "./support/engine.ts";
import { list, object, withSteps } from "./support/steps.ts";
import { MAIL, read, REDDIT } from "./support/task.ts";

const NIGHTS = [
  { change: "spring, 28 March 2027 (+1 to +2)", now: "2027-03-29T00:30:00Z", today: "2027-03-28T22:30:00Z", yesterday: "2027-03-28T21:30:00Z" },
  { change: "autumn, 25 October 2026 (+2 to +1)", now: "2026-10-26T00:30:00Z", today: "2026-10-25T23:15:00Z", yesterday: "2026-10-25T22:30:00Z" },
];
const EVENTS = { ...read("reddit", "events.list", [REDDIT]), title: "List events", output: object({ events: list({ name: { type: "string" }, at: { type: "string", format: "date-time" }, n: { type: "integer" } }) }) };
const TODAY = { id: "today", list: { from: [{ $from: "events", items: "events" }], where: [{ field: "at", day: "today" }], limit: 5 } };

function withEvents(e: Awaited<ReturnType<typeof withSteps>>, night: (typeof NIGHTS)[number]) {
  e.connectionEngine.operations.push(structuredClone(EVENTS));
  const before = e.connectionEngine.answerRead;
  e.connectionEngine.answerRead = (call) => (call.operation === "events.list"
    ? { outcome: "verified", output: { events: [{ name: "yesterday", at: night.yesterday, n: 1 }, { name: "today", at: night.today, n: 2 }] } }
    : before(call));
}

test("zone.set keeps one IANA zone for the person: refuses an alias or an offset, ifUnset never overwrites one, and a change says so", async (t) => {
  inZone(t, "UTC");
  const e = await testEngine(t);
  assert.deepEqual(data(await e.call("zone.get")), { zone: null });
  for (const zone of ["PST", "+01:00", "Europe/Nowhere", ""]) assert.equal(refused(await e.call("zone.set", { zone })).code, "zone invalid", zone);
  assert.deepEqual(data(await e.call("zone.set", { zone: "europe/amsterdam", ifUnset: true })), { zone: "Europe/Amsterdam" });
  assert.deepEqual(data(await e.call("zone.set", { zone: "America/New_York", ifUnset: true })), { zone: "Europe/Amsterdam" }, "a second device never moves it");
  assert.deepEqual(data(await e.call("zone.get")), { zone: "Europe/Amsterdam" });
  assert.deepEqual(data(await e.call("zone.set", { zone: "America/New_York" })), { zone: "America/New_York" });
  assert.deepEqual(data(await e.call("zone.get")), { zone: "America/New_York" });
});

for (const night of NIGHTS) {
  test(`a task run by hand judges "today" in the person's zone after the clock change in ${night.change}; a scheduled one in its own; its reads count days there too`, async (t) => {
    inZone(t, "UTC");
    const e = await withSteps(t, { startAt: Date.parse(night.now) });
    withEvents(e, night);
    const names = async (task: string) => (assert.equal((await e.command("task", "run", task)).ok, true), (await e.result(task)).json.steps.today.items.map((i: { name: string }) => i.name));
    assert.equal((await e.save({ name: "by hand", kind: "fixed run", what: { steps: [{ id: "events", account: REDDIT, operation: "events.list" }, TODAY] }, accounts: [REDDIT], when: "by hand" })).ok, true);
    assert.equal((await e.save({ name: "in New York", kind: "fixed run", what: { steps: [{ id: "events", account: REDDIT, operation: "events.list" }, TODAY] }, accounts: [REDDIT], when: { rrule: "FREQ=DAILY;BYHOUR=7", timeZone: "America/New_York" } })).ok, true);

    assert.deepEqual(await names("by hand"), [], "no zone set: the engine's own, UTC, where both were yesterday");
    data(await e.call("zone.set", { zone: "Europe/Amsterdam" }));
    assert.deepEqual(await names("by hand"), ["today"]);
    assert.deepEqual(await names("in New York"), ["yesterday", "today"], "New York's today: both are its evening before");
    assert.deepEqual(e.connectionEngine.tokens.slice(-3).map((token) => token.timeZone), ["UTC", "Europe/Amsterdam", "America/New_York"]);
  });

  test(`a widget of a task run by hand draws "today" in the person's zone after the clock change in ${night.change}`, async (t) => {
    inZone(t, "UTC");
    const e = await withCanvas(t, { startAt: Date.parse(night.now) });
    withEvents(e, night);
    assert.equal((await e.save({ name: "events", kind: "fixed run", what: { steps: [{ id: "events", account: REDDIT, operation: "events.list" }] }, accounts: [REDDIT], when: "by hand" })).ok, true);
    const c = await e.canvas();
    const view = { type: "bars", items: { $from: "events", path: "events" }, value: { $item: "n", as: "number" }, label: { $item: "name" }, tone: { hi: { field: "at", day: "today" } } };
    await e.place(c.id, (await e.tile({ task: "events", view })).id);
    const tones = async () => (await e.drawn(c.id))[0].view.bars.map((b: { tone: string | null }) => b.tone);
    assert.deepEqual(await tones(), [null, null], "no zone set: UTC");
    data(await e.call("zone.set", { zone: "Europe/Amsterdam" }));
    assert.deepEqual(await tones(), [null, "hi"]);
  });
}

test("a schedule in an offset such as +05:30, which Temporal takes, still runs: its reads count the engine's own days, as no IANA zone is named", async (t) => {
  inZone(t, "UTC");
  const e = await withSteps(t);
  const saved = await e.save({ name: "offset", kind: "fixed run", what: { steps: [{ id: "feed", account: REDDIT, operation: "feed.list", input: { subreddit: "nederland" } }] }, accounts: [REDDIT], when: { rrule: "FREQ=DAILY;BYHOUR=7", timeZone: "+05:30" } });
  assert.equal(saved.ok, true, saved.output);
  assert.equal((await e.command("task", "run", "offset")).ok, true);
  assert.equal(e.connectionEngine.tokens.at(-1)!.timeZone, undefined);
});
