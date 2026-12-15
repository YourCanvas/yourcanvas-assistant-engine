import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AGENT_TASK, withAgentTask } from "./support/agent-task.ts";
import { until } from "./support/engine.ts";
import { MAIL, TASK } from "./support/task.ts";

const HOUR = 3_600_000;
const AT_TEN = Date.parse("2026-11-22T10:00:00Z");

type Line = { step?: string; status?: number; [key: string]: unknown };
const steps = (run: { events: { stream: string; line: string }[] }): Line[] =>
  run.events.filter((e) => e.stream === "stdout").map((e) => JSON.parse(e.line) as Line).filter((l) => l.step !== undefined);

test("Claude's refusal at a used-up limit ends the run as waiting for the limit, with the vendor's time; the forwarder refuses the next call itself", async (t) => {
  const e = await withAgentTask(t);
  e.vendor.limited["claude code"] = { resetsAt: AT_TEN };
  e.starter.script = [{ model: "one" }, { model: "two" }];

  const answer = await e.command("task", "run", "morning");
  assert.deepEqual(answer, { ok: false, output: 'The run of "morning" ended: waiting for limit (until 2026-11-22T10:00:00.000Z).' });

  assert.deepEqual(steps(e.starter.runs[0]).map((s) => [s.step, s.status]), [["model", 429], ["model", 429]]);
  assert.deepEqual(e.vendor.calls.map((c) => c.path), ["/v1/messages"], "the second call never reached the vendor");
  assert.match((await e.log()).at(-1)!, /\n {2}outcome: waiting for limit \(until 2026-11-22T10:00:00.000Z\)$/);
});

async function withCodexTask(t: TestContext, options?: Parameters<typeof withAgentTask>[2]) {
  const e = await withAgentTask(t, undefined, options);
  const file = path.join(e.home, "auth.json");
  writeFileSync(file, JSON.stringify(e.vendor.codexSignIn()));
  assert.equal((await e.command("sign-in", "take", "codex", file)).ok, true);
  await e.useHarness("codex");
  e.vendor.calls.length = 0;
  return e;
}

async function onClaude(e: Awaited<ReturnType<typeof withCodexTask>>) {
  assert.equal((await e.command("task", "add", e.save({ ...AGENT_TASK, name: "claude" }))).ok, true);
  assert.equal((await e.call("task.pin", { name: "claude", pin: { harness: "claude code" } })).ok, true);
}

test("Codex's refusal at a used-up limit, a 429 usage_limit_reached with resets_at, ends the run as waiting for the limit", async (t) => {
  const e = await withCodexTask(t);
  e.vendor.limited.codex = { resetsAt: AT_TEN };
  e.starter.script = [{ model: "one" }, { model: "two" }];

  const answer = await e.command("task", "run", "morning");
  assert.deepEqual(answer, { ok: false, output: 'The run of "morning" ended: waiting for limit (until 2026-11-22T10:00:00.000Z).' });
  assert.deepEqual(steps(e.starter.runs[0]).filter((s) => s.step === "model").map((s) => s.status), [429, 429]);
  assert.deepEqual(e.vendor.calls.filter((c) => c.method === "POST").map((c) => c.path), ["/backend-api/codex/responses"], "the second call never reached the vendor");
});

test("Codex's refusal inside its WebSocket is recognised too; with no time given the engine waits an hour", async (t) => {
  const e = await withCodexTask(t);
  e.vendor.limited.codex = {};
  e.vendor.webSocket = "answer";
  e.starter.script = [{ model: "one" }];

  const answer = await e.command("task", "run", "morning");
  assert.deepEqual(answer, { ok: false, output: 'The run of "morning" ended: waiting for limit (until 2026-11-22T09:00:00.000Z).' });
  assert.deepEqual(steps(e.starter.runs[0]).filter((s) => s.step !== "workspace").map((s) => [s.step, s.status]), [["websocket", 101], ["model", 429]]);
  assert.deepEqual(e.vendor.calls.map((c) => [c.method, c.path, c.upgrade ?? false]), [
    ["GET", "/backend-api/wham/accounts/check", false],
    ["GET", "/backend-api/codex/responses", true],
  ], "after the WebSocket's error event no model call reached the vendor");
});

type E = Awaited<ReturnType<typeof withAgentTask>>;
async function moveTo(e: E, time: number) {
  e.clock.advance(time - e.clock.now());
  await new Promise((resolve) => setTimeout(resolve, 20));
  await until(async () => (await e.log()).every((b) => !b.includes("still running")), "the runs to end");
}
const hourly = (minute: number) => ({ rrule: `FREQ=HOURLY;BYMINUTE=${minute}`, timeZone: "UTC" });
const at = (hhmm: string) => Date.parse(`2026-11-22T${hhmm}:00Z`);
async function vmOrder(e: E): Promise<string[]> {
  const tasks = new Map((await e.log()).map((b) => /^Run (\d+) of "([^"]+)"/.exec(b)!.slice(1, 3) as [string, string]));
  return e.starter.runs.map((r) => tasks.get(/runs\/(\d+)\/project$/.exec(r.run.project)![1])!);
}
const summary = (blocks: string[]) => blocks.map((b) => [
  /^Run \d+ of "([^"]+)"/.exec(b)![1],
  /\n {2}late: (.+)/.exec(b)?.[1] ?? "on time",
  /\n {2}outcome: (.+)$/.exec(b)![1],
]);

test("while a harness waits for its limit its tasks are held, fixed runs go on, and the runs due meanwhile fold into one per task when it is back", async (t) => {
  const e = await withAgentTask(t, { ...AGENT_TASK, name: "z", when: hourly(0) });
  for (const task of [
    { ...AGENT_TASK, name: "b", when: hourly(30) },
    { ...TASK, name: "fixed", when: hourly(15) },
  ]) assert.equal((await e.command("task", "add", e.save(task))).ok, true);
  e.starter.script = [{ turn: "done" }];
  await moveTo(e, at("08:15"));
  await moveTo(e, at("08:30"));
  e.vendor.limited["claude code"] = { resetsAt: at("12:00") };
  for (const time of ["09:00", "09:15", "09:30", "10:00", "10:15", "10:30", "11:00", "11:15", "11:30"]) await moveTo(e, at(time));
  assert.equal(e.starter.runs.length, 2, "no agent VM started while the harness waited");
  delete e.vendor.limited["claude code"];
  await moveTo(e, at("12:00"));
  await until(async () => (await e.log()).length === 8, "the two runs when the limit is back");
  await moveTo(e, at("12:00"));

  assert.deepEqual(summary(await e.log()), [
    ["fixed", "on time", "done"],
    ["b", "on time", "done"],
    ["z", "on time", "waiting for limit (until 2026-11-22T12:00:00.000Z)"],
    ["fixed", "on time", "done"],
    ["fixed", "on time", "done"],
    ["fixed", "on time", "done"],
    ["z", "due at 2026-11-22 09:00:00 UTC, missed 3 times", "done"],
    ["b", "due at 2026-11-22 09:30:00 UTC, missed 3 times", "done"],
  ]);
  assert.equal(e.vendor.calls.length, 4, "b at 08:30, z refused at 09:00, z and b once each at 12:00");
  assert.deepEqual(await vmOrder(e), ["b", "z", "z", "b"], "at 12:00 one agent VM at a time, in the order the runs fell due");
});

test("with no time given the next due run tries once after an hour, and again an hour later: no loop", async (t) => {
  const e = await withAgentTask(t, { ...AGENT_TASK, when: hourly(0) });
  e.starter.script = [{ turn: "done" }];
  e.vendor.limited["claude code"] = {};

  await moveTo(e, at("09:00"));
  await moveTo(e, at("09:59"));
  assert.equal(e.vendor.calls.length, 1);
  await moveTo(e, at("10:00"));
  await moveTo(e, at("10:30"));
  assert.equal(e.vendor.calls.length, 2, "one try when the hour is over");
  assert.deepEqual(summary(await e.log()).map((s) => s[2]), [
    "waiting for limit (until 2026-11-22T10:00:00.000Z)",
    "waiting for limit (until 2026-11-22T11:00:00.000Z)",
  ]);
});

test("one agent VM per harness at a time: a second run waits in the queue, and its seconds count from its own start", async (t) => {
  const e = await withAgentTask(t);
  assert.equal((await e.command("task", "add", e.save({ ...AGENT_TASK, name: "second" }))).ok, true);
  e.starter.script = [{ hang: true }];

  const first = e.command("task", "run", "morning");
  await until(() => e.starter.runs.length === 1, "the first agent VM");
  const second = e.command("task", "run", "second");
  await until(async () => (await e.log()).length === 2, "the second run in the log");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(e.starter.runs.length, 1, "the second run waits for the first's agent VM");

  e.clock.advance(600_000);
  assert.deepEqual(await first, { ok: false, output: 'The run of "morning" ended: at limit.' });
  await until(() => e.starter.runs.length === 2 && e.starter.runs[1].events.length > 0, "the second agent VM");
  e.clock.advance(599_000);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.match((await e.log())[1], /outcome: running$/, "its 600 seconds began when its agent VM did");
  e.clock.advance(1000);
  assert.deepEqual(await second, { ok: false, output: 'The run of "second" ended: at limit.' });
  assert.match((await e.log())[1], /\n {2}queued: 600\.0 seconds\n/);
});

test("runs that start a harness count towards the task's runs per day; a check that starts none and fixed runs do not", async (t) => {
  const NEWEST = { account: MAIL, operation: "newest-mails", input: {} };
  const e = await withAgentTask(t, { ...AGENT_TASK, limits: { harnessRunsPerDay: 2 }, check: { read: NEWEST, items: "mails", id: "id", wake: ["new"] } });
  assert.equal((await e.command("task", "add", e.save({ ...TASK, name: "fixed", accounts: [MAIL], what: { steps: [{ id: "newest", ...NEWEST }] }, limits: { harnessRunsPerDay: 1 } }))).ok, true);
  assert.equal((await e.command("task", "add", e.save({ ...AGENT_TASK, name: "unlimited", limits: { harnessRunsPerDay: "off" } }))).ok, true);
  e.starter.script = [{ turn: "done" }];
  let mails = 1;
  e.connectionEngine.answerRead = () => ({ outcome: "verified", output: { mails: Array.from({ length: mails }, (_, i) => ({ id: `m${i}` })) } });
  const run = async (task = "morning") => (await e.command("task", "run", task)).output;

  assert.equal(await run(), 'The run of "morning" ended: first look (count 1).');
  assert.equal(await run(), 'The run of "morning" ended: nothing new.');
  for (const _ of [1, 2]) {
    mails++;
    assert.equal(await run(), 'The run of "morning" is done.');
  }
  mails++;
  assert.equal(await run(), 'The run of "morning" ended: day limit (runs 2).');
  assert.equal((await e.log()).at(-1)!.includes("check: 4 items, 1 new"), true);
  assert.equal(e.starter.runs.length, 2);
  for (const _ of [1, 2, 3]) assert.match(await run("fixed"), /is done/);
  for (const _ of [1, 2, 3]) assert.match(await run("unlimited"), /is done/);

  e.clock.advance(24 * HOUR);
  assert.equal(await run(), 'The run of "morning" is done.', "a day later it counts again");
  assert.match((await e.log()).at(-1)!, /\n {2}check: 4 items, 1 new\n/, "the mail the held-back run's check saw still wakes this run");
});

test("a warning that the limit is nearly used up goes into the log: Claude's warning status, a Codex window nearly used", async (t) => {
  const e = await withCodexTask(t);
  e.starter.script = [{ turn: "done" }];
  assert.match(await e.command("task", "run", "morning").then((a) => a.output), /is done/);
  e.vendor.webSocket = "answer";
  e.vendor.nearly.add("codex");
  assert.match(await e.command("task", "run", "morning").then((a) => a.output), /is done/);
  e.vendor.webSocket = "refuse";
  assert.match(await e.command("task", "run", "morning").then((a) => a.output), /is done/);
  await onClaude(e);
  e.vendor.nearly.add("claude code");
  assert.match(await e.command("task", "run", "claude").then((a) => a.output), /is done/);

  const warnings = (await e.log()).map((b) => /\n {2}warning: (.+)/.exec(b)?.[1] ?? null);
  assert.deepEqual(warnings, [
    null,
    "the limit of Codex is nearly used up",
    "the limit of Codex is nearly used up",
    "the limit of Claude Code is nearly used up",
  ]);
});

test("the wait for the limit is kept over a restart: the owed run runs when the limit is back, not before", async (t) => {
  const e = await withAgentTask(t, { ...AGENT_TASK, when: { rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", timeZone: "UTC" } });
  e.starter.script = [{ turn: "done" }];
  e.vendor.limited["claude code"] = { resetsAt: AT_TEN };
  await moveTo(e, at("09:00"));
  delete e.vendor.limited["claude code"];
  await e.restart();
  await moveTo(e, at("09:59"));
  assert.equal(e.starter.runs.length, 1);
  await moveTo(e, at("10:00"));
  await until(async () => (await e.log()).length === 2, "the owed run");
  await moveTo(e, at("10:00"));
  assert.deepEqual(summary(await e.log()), [
    ["morning", "on time", "waiting for limit (until 2026-11-22T10:00:00.000Z)"],
    ["morning", "due at 2026-11-22 09:00:00 UTC, missed 1 time", "done"],
  ]);
});

const NEWEST = { account: MAIL, operation: "newest-mails", input: {} };
function mailbox(e: E) {
  const ids = ["m0"];
  e.connectionEngine.answerRead = () => ({ outcome: "verified", output: { mails: ids.map((id) => ({ id })) } });
  return ids;
}
const CHECKED = { ...AGENT_TASK, check: { read: NEWEST, items: "mails", id: "id", wake: ["new"] } };

test("the items that woke a run the vendor refused at its limit still wake the run when the limit is back", async (t) => {
  const e = await withAgentTask(t, CHECKED);
  const ids = mailbox(e);
  e.starter.script = [{ turn: "done" }];
  assert.match((await e.command("task", "run", "morning")).output, /first look/);
  ids.push("m1");
  e.vendor.limited["claude code"] = { resetsAt: AT_TEN };
  assert.match((await e.command("task", "run", "morning")).output, /waiting for limit/);
  delete e.vendor.limited["claude code"];
  await moveTo(e, AT_TEN);
  await until(async () => (await e.log()).length === 3, "the owed run");
  await moveTo(e, AT_TEN);
  assert.match((await e.log())[2], /\n {2}check: 2 items, 1 new\n[^]*\n {2}outcome: done$/);
});

test("a task's check goes on at its times while its harness waits; what it finds waits for the limit, folded into one run", async (t) => {
  const e = await withAgentTask(t, { ...CHECKED, when: hourly(0) });
  const ids = mailbox(e);
  e.starter.script = [{ turn: "done" }];
  await moveTo(e, at("09:00"));
  e.vendor.limited["claude code"] = { resetsAt: at("12:00") };
  ids.push("m1");
  await moveTo(e, at("10:00"));
  await moveTo(e, at("11:00"));
  delete e.vendor.limited["claude code"];
  await moveTo(e, at("12:00"));
  await until(async () => (await e.log()).length === 3, "the run when the limit is back");
  await moveTo(e, at("12:00"));
  assert.deepEqual(summary(await e.log()), [
    ["morning", "on time", "first look (count 1)"],
    ["morning", "on time", "waiting for limit (until 2026-11-22T12:00:00.000Z)"],
    ["morning", "due at 2026-11-22 10:00:00 UTC, missed 2 times", "done"],
  ]);
  assert.equal(e.vendor.calls.length, 2);
});

test("a task's check that finds nothing new goes on at its times while its harness waits", async (t) => {
  const e = await withAgentTask(t, { ...CHECKED, when: hourly(0) });
  mailbox(e);
  e.starter.script = [{ turn: "done" }];
  assert.match((await e.command("task", "add", e.save({ ...AGENT_TASK, name: "other", when: "by hand" }))).output, /Saved/);
  e.vendor.limited["claude code"] = { resetsAt: at("12:00") };
  assert.match((await e.command("task", "run", "other")).output, /waiting for limit/);
  for (const time of ["09:00", "10:00", "11:00"]) await moveTo(e, at(time));
  assert.deepEqual(summary(await e.log()).map((s) => s[2]), [
    "waiting for limit (until 2026-11-22T12:00:00.000Z)",
    "first look (count 1)",
    "nothing new",
    "nothing new",
  ]);
});

test("Codex's WebSocket refused with its 429 at a used-up limit is recognised too", async (t) => {
  const e = await withCodexTask(t);
  e.vendor.limited.codex = { resetsAt: AT_TEN };
  e.vendor.webSocket = "refuse";
  e.vendor.webSocketLimit = true;
  e.starter.script = [{ model: "one" }];
  const answer = await e.command("task", "run", "morning");
  assert.deepEqual(answer, { ok: false, output: 'The run of "morning" ended: waiting for limit (until 2026-11-22T10:00:00.000Z).' });
  assert.equal(e.vendor.calls.filter((c) => c.method === "POST").length, 0, "no model call reached the vendor after the refused WebSocket");
});

test("a run's day counts from when it got its harness, not from when it was queued", async (t) => {
  const e = await withAgentTask(t, { ...AGENT_TASK, limits: { harnessRunsPerDay: 1 } });
  assert.equal((await e.command("task", "add", e.save({ ...AGENT_TASK, name: "first" }))).ok, true);
  e.starter.script = [{ hang: true }];
  const first = e.command("task", "run", "first");
  await until(() => e.starter.runs.length === 1, "the first agent VM");
  const queuedRun = e.command("task", "run", "morning");
  await until(async () => (await e.log()).length === 2, "the queued run");
  e.clock.advance(600_000);
  await first;
  await until(() => e.starter.runs.length === 2 && e.starter.runs[1].events.length > 0, "the second agent VM");
  e.clock.advance(600_000);
  await queuedRun;
  e.clock.advance(24 * HOUR - 1_200_000 + 60_000);
  assert.match((await e.command("task", "run", "morning")).output, /day limit \(runs 1\)/);
});

test("an edit of the check during a run stands: the run's end does not keep what the old check saw", async (t) => {
  const watching = { ...CHECKED, check: { ...CHECKED.check, wake: ["new", "changed"], watch: ["id"] } };
  const e = await withAgentTask(t, watching);
  const ids = mailbox(e);
  assert.match((await e.command("task", "run", "morning")).output, /first look/);
  ids.push("m1");
  e.starter.script = [{ hang: true }];
  const running = e.command("task", "run", "morning");
  await until(() => e.starter.runs.length === 1 && e.starter.runs[0].events.length > 0, "the agent VM");
  assert.match((await e.command("task", "edit", e.save({ ...watching, check: { ...watching.check, wake: ["new"] } }))).output, /Changed/);
  e.clock.advance(600_000);
  await running;
  assert.match((await e.command("task", "run", "morning")).output, /first look \(count 2\)/);
});

test("two runs at once, one per harness, keep their connections to the vendor apart, so one's end cannot cut the other's call", async (t) => {
  const e = await withCodexTask(t, { agentVms: 3 });
  await onClaude(e);
  e.starter.script = [{ turn: "one" }, { hang: true }];
  const claude = e.command("task", "run", "claude");
  await until(() => e.vendor.calls.length === 1, "Claude's model call");
  const codex = e.command("task", "run", "morning");
  await until(() => e.vendor.calls.some((c) => c.method === "POST" && c.path === "/backend-api/codex/responses"), "Codex's model call");
  assert.equal(e.starter.runs.length, 2, "one agent VM per harness, both at once");
  const used = (codex: boolean) => new Set(e.vendor.calls.filter((c) => c.path.startsWith("/backend-api") === codex).map((c) => c.connection));
  assert.deepEqual([...used(true)].filter((port) => used(false).has(port)), [], "no connection served both runs");
  e.clock.advance(600_000);
  assert.match((await claude).output, /at limit/);
  assert.match((await codex).output, /at limit/);
});

test("a run whose turn comes after the vendor refused a refresh of the sign-in ends as \"sign in again\" and starts no agent VM", async (t) => {
  const e = await withAgentTask(t);
  assert.equal((await e.command("task", "add", e.save({ ...AGENT_TASK, name: "first", limits: { seconds: 9 * 3600 } }))).ok, true);
  e.starter.script = [{ hang: true }];
  const first = e.command("task", "run", "first");
  await until(() => e.starter.runs.length === 1 && e.starter.runs[0].events.length > 0, "the first agent VM");
  const queuedRun = e.command("task", "run", "morning");
  await until(async () => (await e.log()).length === 2, "the queued run");
  e.vendor.refuseRefresh = true;
  e.clock.advance(at("15:55") - e.clock.now());
  await until(() => e.operatorLog.some((l) => /refused to refresh/.test(l)), "the refused refresh");
  e.clock.advance(at("17:00") - e.clock.now());
  await first;
  assert.deepEqual(await queuedRun, { ok: false, output: 'The run of "morning" ended: sign in again.' });
  assert.equal(e.starter.runs.length, 1);
});
