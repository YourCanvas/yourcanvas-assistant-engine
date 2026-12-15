import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { AGENT_TASK, withAgentTask } from "./support/agent-task.ts";
import { until } from "./support/engine.ts";
import { MAIL, TASK, withTask } from "./support/task.ts";

const HOUR = 3_600_000;
const DAILY = { ...TASK, when: { rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", timeZone: "UTC" } };

type E = Awaited<ReturnType<typeof withTask>>;

async function runs(e: E): Promise<string[]> {
  const { output } = await e.command("log");
  return output === "No run yet." ? [] : output.split("\n\n");
}

async function ended(e: E, n: number): Promise<string[]> {
  let blocks: string[] = [];
  await until(async () => {
    blocks = await runs(e);
    return blocks.length === n && blocks.every((b) => !b.includes("still running"));
  }, `${n} ended runs in the log`);
  return blocks;
}

async function advanceWithRealTime(e: { clock: { advance(ms: number): void } }, minutes: number) {
  for (let i = 0; i < minutes; i++) {
    e.clock.advance(60_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function saveFile(e: E, task: object): Promise<string> {
  const file = path.join(e.home, "task.json");
  writeFileSync(file, JSON.stringify(task));
  return file;
}

test("a saved task runs at its time when the clock passes it, and the log says the schedule started it", async (t) => {
  const e = await withTask(t, DAILY);
  e.clock.advance(HOUR - 1);
  assert.deepEqual(await runs(e), [], "not before its time");
  e.clock.advance(1);
  const [run] = await ended(e, 1);
  assert.match(run, /^Run 1 of "morning", 2026-11-22 09:00:00 UTC, /);
  assert.match(run, /\n  started by: the schedule\n/);
  assert.match(run, /\n  outcome: done$/);
  assert.doesNotMatch(run, /late/, "a run at its time is not late");
  assert.equal(e.connectionEngine.tokens.length, 1);
});

test("after a restart the task is still there and runs at its next time", async (t) => {
  const e = await withTask(t, DAILY);
  e.clock.advance(HOUR);
  await ended(e, 1);
  await e.restart();
  e.clock.advance(24 * HOUR - 1);
  assert.equal((await runs(e)).length, 1);
  e.clock.advance(1);
  const [, second] = await ended(e, 2);
  assert.match(second, /^Run 2 of "morning", 2026-11-23 09:00:00 UTC, /);
  assert.match(second, /\n  started by: the schedule\n/);
  assert.doesNotMatch(second, /late/);
});

test("times missed while the engine was down fold into one run when it is back, late, with how many were missed", async (t) => {
  const e = await withTask(t, DAILY);
  await e.stop();
  e.clock.advance(3 * 24 * HOUR);
  await e.start();
  const [run] = await ended(e, 1);
  assert.match(run, /^Run 1 of "morning", 2026-11-25 08:00:00 UTC, /);
  assert.match(run, /\n  started by: the schedule\n  kind: fixed run\n  late: due at 2026-11-22 09:00:00 UTC, missed 3 times\n/);
  assert.match(run, /\n  outcome: done$/);
  assert.equal(e.connectionEngine.tokens.length, 1, "one run, not three");
  e.clock.advance(HOUR);
  const [, next] = await ended(e, 2);
  assert.match(next, /^Run 2 of "morning", 2026-11-25 09:00:00 UTC, /);
  assert.doesNotMatch(next, /late/, "the next time is on time again");
});

function holdReads(e: E) {
  const held: Array<() => void> = [];
  e.connectionEngine.answerRead = () => new Promise((resolve) => held.push(() => resolve({ outcome: "verified", output: {} })));
  return held;
}

test("a run still marked as running at start-up is closed as cut off by a restart and is not run again; its next time runs as usual (owner, 10 December 2026)", async (t) => {
  const e = await withTask(t, DAILY);
  holdReads(e);
  e.clock.advance(HOUR);
  await until(() => e.connectionEngine.mcpCalls.length === 1, "the first read");
  e.connectionEngine.answerRead = () => ({ outcome: "verified", output: {} });
  await e.stop();
  e.clock.advance(10 * 60_000);
  await e.start();
  const [cut] = await ended(e, 1);
  assert.match(cut, /^Run 1 of "morning", 2026-11-22 09:00:00 UTC, /);
  assert.match(cut, /\n  outcome: cut off by a restart \(of engine\)$/);
  e.clock.advance(HOUR);
  assert.equal((await runs(e)).length, 1, "a run that may have acted halfway is not run again");
  e.clock.advance(23 * HOUR);
  const [, next] = await ended(e, 2);
  assert.match(next, /^Run 2 of "morning", 2026-11-23 09:00:00 UTC, /);
  assert.doesNotMatch(next, /late/);
});

test("a run by hand that a restart cut off is not run again", async (t) => {
  const e = await withTask(t);
  holdReads(e);
  const pending = e.command("task", "run", "morning").catch(() => undefined);
  await until(() => e.connectionEngine.mcpCalls.length === 1, "the first read");
  e.connectionEngine.answerRead = () => ({ outcome: "verified", output: {} });
  await e.stop();
  await pending;
  e.clock.advance(60_000);
  await e.start();
  const [cut] = await ended(e, 1);
  assert.match(cut, /\n  started by: the person\n[^]*\n  outcome: cut off by a restart \(of engine\)$/);
  await advanceWithRealTime(e, 5);
  assert.equal((await runs(e)).length, 1);
});

test("a run the connection engine's restart cut off ends there and is not run again when it answers", async (t) => {
  const e = await withTask(t, DAILY);
  const ce = e.connectionEngine;
  holdReads(e);
  e.clock.advance(HOUR);
  await until(() => ce.mcpCalls.length === 1, "the first read");
  ce.down = true;
  await ce.restart();
  const [cut] = await ended(e, 1);
  assert.match(cut, /\n  operations: newest-mails on [^ ]+ \(no answer\)\n  approvals: none\n  turns: 0\n  outcome: cut off by a restart \(of connection engine\)$/);
  ce.down = false;
  ce.answerRead = () => ({ outcome: "verified", output: {} });
  await advanceWithRealTime(e, 5);
  assert.equal((await runs(e)).length, 1);
  assert.equal(ce.tokens.length, 1);
});

test("an owed run asks the connection engine again a minute after its last ask began, also when the time moved on while it waited for an answer", async (t) => {
  const e = await withAgentTask(t, { ...AGENT_TASK, when: DAILY.when });
  const ce = e.connectionEngine;
  e.starter.script = [{ turn: "done" }];
  e.vendor.limited["claude code"] = { resetsAt: Date.parse("2026-11-22T10:00:00Z") };
  e.clock.advance(HOUR);
  await until(async () => (await e.log()).some((b) => b.includes("waiting for limit")), "the run to wait for the limit");
  delete e.vendor.limited["claude code"];
  ce.down = true;
  await ce.restart();
  ce.holdCuts = true;
  e.clock.advance(HOUR);
  await until(() => ce.held.size === 1, "an ask that waits");
  e.clock.advance(60_000);
  ce.down = false;
  ce.cutHeld();
  await until(async () => (await e.log()).length === 2 && (await e.log()).every((b) => !b.includes("still running")), "the owed run");
  assert.match((await e.log())[1], /\n  outcome: done$/);
});

test("a task that is off does not run on its schedule; on again, it runs from its next time, not the ones it was off for", async (t) => {
  const e = await withTask(t, DAILY);
  assert.deepEqual(await e.command("task", "off", "morning"), { ok: true, output: 'The task "morning" is off: it runs only by hand, until: task on "morning"' });
  e.clock.advance(2 * 24 * HOUR);
  assert.deepEqual(await runs(e), []);
  await e.restart();
  assert.deepEqual(await runs(e), [], "still off after a restart");
  assert.deepEqual(await e.command("task", "on", "morning"), { ok: true, output: 'The task "morning" is on. It runs next at 2026-11-24 09:00:00 UTC.' });
  assert.deepEqual(await runs(e), [], "the times it was off for are not missed");
  e.clock.advance(HOUR);
  const [run] = await ended(e, 1);
  assert.match(run, /^Run 1 of "morning", 2026-11-24 09:00:00 UTC, /);
  assert.doesNotMatch(run, /late/);
});

test("task edit changes the task and its schedule; task remove ends it, and its runs stay in the log", async (t) => {
  const e = await withTask(t, DAILY);
  const edited = await e.command("task", "edit", await saveFile(e, { ...DAILY, when: { rrule: "FREQ=DAILY;BYHOUR=10;BYMINUTE=30", timeZone: "Europe/Amsterdam" } }));
  assert.deepEqual(edited, { ok: true, output: 'Changed the task "morning". It runs next at 2026-11-22 09:30:00 UTC.' });
  e.clock.advance(HOUR);
  assert.deepEqual(await runs(e), [], "not at its old time");
  e.clock.advance(HOUR / 2);
  const [run] = await ended(e, 1);
  assert.match(run, /^Run 1 of "morning", 2026-11-22 09:30:00 UTC, /);

  const byHand = await e.command("task", "edit", await saveFile(e, { ...DAILY, when: "by hand" }));
  assert.deepEqual(byHand, { ok: true, output: 'Changed the task "morning".' });
  e.clock.advance(2 * 24 * HOUR);
  assert.equal((await runs(e)).length, 1, "a task by hand does not run on a schedule");

  assert.deepEqual(await e.command("task", "edit", await saveFile(e, { ...DAILY, name: "evening" })), { ok: false, output: "no such task (task evening)" });
  assert.deepEqual(await e.command("task", "remove", "morning"), { ok: true, output: 'Removed the task "morning". Its runs stay in the log.' });
  assert.deepEqual(await e.command("task", "run", "morning"), { ok: false, output: "no such task (task morning)" });
  assert.deepEqual(await e.command("result", "morning"), { ok: false, output: "no such task (task morning)" });
  assert.equal((await runs(e)).length, 1);
  const again = await e.command("task", "add", await saveFile(e, DAILY));
  assert.deepEqual(again, { ok: true, output: 'Saved the task "morning". It runs next at 2026-11-25 09:00:00 UTC. Run it with: task run "morning"' });
  assert.deepEqual(await e.command("result", "morning"), { ok: false, output: 'The task "morning" has no result yet.' }, "a removed task's result went with it");
});

test("a removed task does not run on its old schedule", async (t) => {
  const e = await withTask(t, DAILY);
  await e.command("task", "remove", "morning");
  e.clock.advance(2 * 24 * HOUR);
  assert.deepEqual(await runs(e), []);
});

test("a task is not removed while its run goes on", async (t) => {
  const e = await withTask(t, DAILY);
  const held = holdReads(e);
  e.clock.advance(HOUR);
  await until(() => e.connectionEngine.mcpCalls.length === 1, "the first read");
  assert.deepEqual(await e.command("task", "remove", "morning"), { ok: false, output: "task running (task morning)" });
  e.connectionEngine.answerRead = () => ({ outcome: "verified", output: {} });
  held[0]();
  await ended(e, 1);
  assert.equal((await e.command("task", "remove", "morning")).ok, true);
});

test("a read the connection engine does not answer stops when the person cancels the run, and at the run's own limit, not after the call's minute", async (t) => {
  const e = await withTask(t, { ...TASK, limits: { seconds: 1 } });
  const ce = e.connectionEngine;
  ce.answerRead = () => new Promise(() => {});
  const started = Date.now();
  assert.deepEqual(await e.command("task", "run", "morning"), { ok: false, output: 'The run of "morning" ended: at limit.' });
  assert.ok(Date.now() - started < 10_000, "within the run's second, not the call's minute");

  assert.equal((await e.command("task", "edit", await saveFile(e, { ...TASK, limits: { seconds: 600 } }))).ok, true);
  const running = e.command("task", "run", "morning");
  await until(() => ce.mcpCalls.filter((c) => c.tool === "run_read").length === 2, "the second read");
  assert.equal((await e.command("run", "cancel", "2")).ok, true);
  assert.match((await running).output, /ended: cancelled\.$/);
});

test("a token the person revokes during a run is a refusal, not a restart: nothing is owed", async (t) => {
  const e = await withTask(t);
  const ce = e.connectionEngine;
  holdReads(e);
  const pending = e.command("task", "run", "morning");
  await until(() => ce.mcpCalls.length === 1, "the first read");
  await ce.revoke(ce.tokens[0].id);
  const answer = await pending;
  assert.equal(answer.ok, false);
  assert.doesNotMatch(answer.output, /restart/);
  e.clock.advance(5 * 60_000);
  assert.equal((await runs(e)).length, 1);
});

test("an agent run the connection engine's restart cut off is stopped and not run again", async (t) => {
  const e = await withAgentTask(t, { ...AGENT_TASK, when: DAILY.when });
  const ce = e.connectionEngine;
  const NEWEST = { account: MAIL, operation: "newest-mails", input: { count: 3 } };
  ce.answerRead = () => new Promise(() => {});
  e.starter.script = [{ tool: "connection-engine", name: "run_read", arguments: NEWEST }, { hang: true }];
  e.clock.advance(HOUR);
  await until(() => ce.mcpCalls.length === 1, "the agent's read");
  ce.down = true;
  await ce.restart();
  await until(async () => (await e.log()).every((b) => !b.includes("still running")), "the cut-off run to end");
  const [cut] = await e.log();
  assert.match(cut, new RegExp(`\\n  operations: newest-mails on ${MAIL} \\(no answer\\)\\n`));
  assert.match(cut, /\n  outcome: cut off by a restart \(of connection engine\)$/);
  assert.equal(e.starter.runs[0].exit?.stopped, true);

  ce.down = false;
  ce.answerRead = () => ({ outcome: "verified", output: {} });
  await advanceWithRealTime(e, 5);
  assert.equal((await e.log()).length, 1);
  assert.equal(e.starter.runs.length, 1);
});

test("an agent run whose session the connection engine lost between two tool calls, as at its restart, is cut off too", async (t) => {
  const e = await withAgentTask(t);
  const ce = e.connectionEngine;
  e.vendor.claudeReply = (body) => (JSON.stringify(body).includes("use run_read") && void ce.restart(), "ok");
  e.starter.script = [{ tool: "connection-engine", name: "list_operations" }, { tool: "connection-engine", name: "run_read", arguments: { account: MAIL, operation: "newest-mails" } }, { hang: true }];
  assert.deepEqual(await e.command("task", "run", "morning"), { ok: false, output: 'The run of "morning" ended: cut off by a restart (of connection engine).' });
  assert.equal(e.starter.runs[0].exit?.stopped, true);
});

test("a token the person revokes during an agent run is a refusal to the agent, not a restart: the run goes on", async (t) => {
  const e = await withAgentTask(t);
  const ce = e.connectionEngine;
  const NEWEST = { account: MAIL, operation: "newest-mails", input: {} };
  ce.answerRead = () => new Promise(() => {});
  e.starter.script = [{ tool: "connection-engine", name: "run_read", arguments: NEWEST }, { tool: "connection-engine", name: "run_read", arguments: NEWEST }, { turn: "Done." }];
  const pending = e.command("task", "run", "morning");
  await until(() => ce.mcpCalls.length === 1, "the agent's read");
  await ce.revoke(ce.tokens[0].id);
  assert.deepEqual(await pending, { ok: true, output: 'The run of "morning" is done.' });
  assert.match((await e.log()).at(-1)!, new RegExp(`\\n  operations: newest-mails on ${MAIL} \\(no answer\\), newest-mails on ${MAIL} \\(no answer\\)\\n`));
  e.clock.advance(5 * 60_000);
  assert.equal((await e.log()).length, 1, "nothing is owed");
});
