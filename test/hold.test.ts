import assert from "node:assert/strict";
import { test } from "node:test";
import { until } from "./support/engine.ts";
import { TASK, withTask } from "./support/task.ts";

const HOUR = 3_600_000;
const DAILY = { ...TASK, when: { rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", timeZone: "UTC" } };

type E = Awaited<ReturnType<typeof withTask>>;

const hold = async (e: E, on: boolean): Promise<number> => {
  const said = await e.call("runs.hold", { on });
  assert.equal(said.ok, true, JSON.stringify(said));
  return (said.data as { running: number }).running;
};

const runCount = async (e: E) => ((await e.call("run.list", { limit: 50 })) as { data: { runs: unknown[] } }).data.runs.length;

test("held before a restart, the engine says how many runs go on and starts no scheduled run until it is let go", async (t) => {
  const e = await withTask(t, DAILY);
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const answer = e.connectionEngine.answerRead;
  e.connectionEngine.answerRead = async (call) => (await gate, answer(call));
  e.clock.advance(HOUR);
  await until(async () => (await runCount(e)) === 1, "the run at 9:00");
  assert.equal(await hold(e, true), 1, "the run at 9:00 goes on");
  open();
  await until(async () => (await hold(e, true)) === 0, "the run to end");

  e.clock.advance(24 * HOUR);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await runCount(e), 1, "no new run while held");
  await hold(e, false);
  await until(async () => (await runCount(e)) === 2, "the run held back, once let go");
});

test("held, a run by hand and a try are refused with their own code; let go, they run again", async (t) => {
  const e = await withTask(t);
  await hold(e, true);
  const refused = await e.call("task.run", { name: "morning" });
  assert.deepEqual(refused, { ok: false, error: { kind: "refused", code: "home restarting" } });
  const tried = await e.call("task.try", { name: "morning", values: { count: 3 } });
  assert.equal((tried as any).error?.code, "home restarting");
  assert.equal(await runCount(e), 0);
  await hold(e, false);
  assert.equal((await e.call("task.run", { name: "morning" })).ok, true);
});

test("a hold ends with the engine: started again, it runs as before", async (t) => {
  const e = await withTask(t);
  await hold(e, true);
  await e.restart();
  assert.equal((await e.call("task.run", { name: "morning" })).ok, true);
});
