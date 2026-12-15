import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { actions, inputDigest } from "../src/actions.ts";
import { runLog } from "../src/log.ts";
import { openStore } from "../src/store.ts";
import { refusedHere } from "../src/tool-calls.ts";
import { toolResults } from "./support/agent-task.ts";
import { testClock } from "./support/clock.ts";
import { tempHome, testEngine, until } from "./support/engine.ts";
import { account, MAIL, read } from "./support/task.ts";

const SEND = { account: MAIL, operation: "send-mail", input: { to: "INPUT-someone@example.org", text: "INPUT-the mail's text" } };
const TASK = {
  name: "replies",
  kind: "agent run",
  what: { prompt: "Answer the newest mail." },
  accounts: [MAIL],
  when: "by hand",
};

async function withActionTask(t: TestContext, task: object = TASK) {
  const e = await testEngine(t);
  const ce = e.connectionEngine;
  ce.accounts.push(account(MAIL, "webmail", "test mailbox"));
  ce.operations.push({ ...read("webmail", "send-mail", []), effect: "action" });
  await e.listed();
  const credentials = path.join(e.home, "credentials.json");
  writeFileSync(credentials, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", credentials)).ok, true);
  const file = path.join(e.home, "task.json");
  writeFileSync(file, JSON.stringify(task));
  assert.equal((await e.command("task", "add", file)).ok, true);
  e.starter.script = [{ tool: "connection-engine", name: "ask_action", arguments: SEND }, { turn: "I asked to send the answer." }];
  const runs = async () => (await e.command("log")).output.split("\n\n");
  return { ...e, runs };
}

test("a run whose action is still pending at its end ends as waiting for you, with the action's number", async (t) => {
  const e = await withActionTask(t);
  const answer = await e.command("task", "run", "replies");
  const [action] = e.connectionEngine.actions;
  assert.equal(action.status, "pending");
  assert.deepEqual(answer, { ok: true, output: `The run of "replies" ended: waiting for you (actions ${action.id}).` });
  const [run] = await e.runs();
  assert.match(run, new RegExp(`\\n  approvals: send-mail on ${MAIL}, action ${action.id}: waiting for your approval\\n  addresses: none\\n  turns: 2\\n  outcome: waiting for you \\(actions ${action.id}\\)$`));
  const mine = e.connectionEngine.requests.filter((r) => r.device === "assistant-engine");
  assert.deepEqual([...new Set(mine.map((r) => `${r.method} ${r.path.replace(/[0-9a-f-]{36}/g, "<id>").replace(/\?.*/, "")}`))].sort(),
    ["DELETE /tokens/<id>", "GET /accounts", "GET /actions", "GET /events", "GET /operations", "POST /tokens"]);
});

function finish(e: Awaited<ReturnType<typeof withActionTask>>, id: string, outcome: "done" | "failed" | "uncertain") {
  const action = e.connectionEngine.actions.find((a) => a.id === id)!;
  action.status = outcome;
  e.connectionEngine.emit("run finished", { kind: "action", action: id, account: action.account, operation: action.operation, outcome });
}

for (const outcome of ["done", "failed", "uncertain"] as const) {
  test(`an action approved after its run ended is ${outcome} in that run's log, from the run finished event; no run starts`, async (t) => {
    const e = await withActionTask(t);
    await e.command("task", "run", "replies");
    const [action] = e.connectionEngine.actions;
    e.connectionEngine.emit("run finished", { kind: "read", account: MAIL, operation: "newest-mails", outcome: "verified" });
    e.connectionEngine.emit("run finished", { kind: "action", action: "4b1f0c2e-0000-4000-8000-000000000000", account: MAIL, operation: "send-mail", outcome: "done" });
    finish(e, action.id, outcome);
    await until(async () => (await e.runs())[0].includes(`action ${action.id}: ${outcome}\n`), "the action's fate in the log");
    const runs = await e.runs();
    assert.equal(runs.length, 1, "a later approval starts no run");
    assert.match(runs[0], new RegExp(`\\n  outcome: waiting for you \\(actions ${action.id}\\)$`), "the run's outcome stays what it was at its end");
    assert.equal(e.starter.runs.length, 1);
  });
}

test("an action the person put on Without asking runs at once: the run is done, never waiting for you, and its end comes by its event (V17)", async (t) => {
  const e = await withActionTask(t);
  const ce = e.connectionEngine;
  (ce.operations as Array<{ id: string; free?: string[] }>).find((o) => o.id === "send-mail")!.free = [MAIL];
  const answer = await e.command("task", "run", "replies");
  assert.deepEqual(answer, { ok: true, output: 'The run of "replies" is done.' });
  const [action] = ce.actions;
  assert.equal(action.status, "running");
  finish(e, action.id, "done");
  await until(async () => (await e.runs())[0].includes(`action ${action.id}: done\n`), "the action's end in the log");
});

test("an action approved while its run went on is no wait: the run is done, and the action's end comes later", async (t) => {
  const e = await withActionTask(t);
  const ce = e.connectionEngine;
  ce.operations.push(read("webmail", "newest-mails", [MAIL]));
  ce.answerRead = () => ((ce.actions[0].status = "running"), { outcome: "verified", output: {} });
  e.starter.script = [
    { tool: "connection-engine", name: "ask_action", arguments: SEND },
    { tool: "connection-engine", name: "run_read", arguments: { account: MAIL, operation: "newest-mails" } },
    { turn: "I asked to send the answer, and it was approved." },
  ];
  const answer = await e.command("task", "run", "replies");
  assert.deepEqual(answer, { ok: true, output: 'The run of "replies" is done.' });
  const [action] = ce.actions;
  assert.match((await e.runs())[0], new RegExp(`approvals: send-mail on ${MAIL}, action ${action.id}: approved, running\n`));
  finish(e, action.id, "done");
  await until(async () => (await e.runs())[0].includes(`action ${action.id}: done\n`), "the action's end in the log");
});

test("an action the person denied is denied in its run's log, read at the action's expiry", async (t) => {
  const e = await withActionTask(t);
  await e.command("task", "run", "replies");
  const [action] = e.connectionEngine.actions;
  action.status = "denied";
  action.deniedBy = "a person's device";
  e.clock.advance(15 * 60_000 - 1_000);
  assert.match((await e.runs())[0], /: waiting for your approval\n/, "nothing is read before the expiry");
  e.clock.advance(1_000);
  await until(async () => (await e.runs())[0].includes(`action ${action.id}: denied\n`), "the denial in the log");
  assert.equal((await e.runs()).length, 1);
});

test("an action nobody approved is expired in its run's log, read at its expiry", async (t) => {
  const e = await withActionTask(t);
  await e.command("task", "run", "replies");
  const [action] = e.connectionEngine.actions;
  e.clock.advance(15 * 60_000);
  await until(async () => (await e.runs())[0].includes(`action ${action.id}: expired\n`), "the expiry in the log");
  assert.equal(action.status, "expired");
  assert.equal((await e.runs()).length, 1);
});

test("after a restart of the engine, it catches up with the list of actions on what it missed", async (t) => {
  const e = await withActionTask(t);
  await e.command("task", "run", "replies");
  const [action] = e.connectionEngine.actions;
  await e.stop();
  finish(e, action.id, "done");
  await e.start();
  await until(async () => (await e.runs())[0].includes(`action ${action.id}: done\n`), "the missed end in the log");
  assert.equal((await e.runs()).length, 1, "no run starts");
  const lists = e.connectionEngine.requests.filter((r) => r.method === "GET" && /^\/actions(\?|$)/.test(r.path));
  assert.ok(lists.length > 0 && lists.every((r) => r.path.startsWith("/actions?since=")), "every catch-up names a time");
  const since = Date.parse(decodeURIComponent(lists.at(-1)!.path.slice("/actions?since=".length)));
  const asked = Date.parse(String(action.askedAt));
  assert.ok(since <= asked && since >= asked - 8 * 3_600_000, "from the longest wait and an hour before the action it follows");
});

test("after a restart of the connection engine, the engine opens the stream again and catches up", async (t) => {
  const e = await withActionTask(t);
  await e.command("task", "run", "replies");
  const [action] = e.connectionEngine.actions;
  const streams = () => e.connectionEngine.requests.filter((r) => r.path === "/events").length;
  await until(() => streams() === 1, "the stream");
  await e.connectionEngine.restart();
  finish(e, action.id, "failed");
  await until(() => (e.clock.advance(10_000), streams() === 2), "the stream again");
  await until(async () => (await e.runs())[0].includes(`action ${action.id}: failed\n`), "the missed end in the log");
  assert.ok(e.clock.now() - Date.parse(String(action.askedAt)) < 5 * 60_000);
});

test("the action's input, which the list of actions returns, is kept nowhere in the engine's home or log", async (t) => {
  const e = await withActionTask(t);
  await e.command("task", "run", "replies");
  const [action] = e.connectionEngine.actions;
  assert.match(String(action.input), /INPUT-/, "the connection engine has the input, and its list returns it");
  await e.restart();
  await until(() => e.connectionEngine.requests.filter((r) => r.path.startsWith("/actions?")).length >= 2, "the list read again");
  await e.stop();
  const files = (readdirSync(e.home, { recursive: true }) as string[]).map((f) => path.join(e.home, f)).filter((f) => statSync(f).isFile());
  assert.ok(files.some((f) => f.endsWith("engine.db")));
  for (const file of files) assert.doesNotMatch(readFileSync(file, "latin1"), /INPUT-/, file);
  assert.doesNotMatch(e.operatorLog.join("\n"), /INPUT-/);
  await e.start();
  assert.doesNotMatch((await e.command("log")).output, /INPUT-/);
});

test("the same action is not asked twice while the first may still run: the run is told so, and the log says refused", async (t) => {
  const e = await withActionTask(t);
  const ce = e.connectionEngine;
  await e.command("task", "run", "replies");
  assert.equal(ce.actions.length, 1);
  const [first] = ce.actions;

  const again = await e.command("task", "run", "replies");
  assert.deepEqual(again, { ok: true, output: 'The run of "replies" is done.' });
  assert.equal(ce.actions.length, 1, "the connection engine got no second ask");
  const [answer] = toolResults(e.starter.runs[1]);
  assert.deepEqual(answer, { isError: true, text: `This action was asked for already, with the same input, and still waits for the person's approval (action ${first.id}). It is not asked again: tell the person it is waiting.` });
  assert.match((await e.runs())[1], new RegExp(`\\n {2}operations: send-mail on ${MAIL} \\(refused\\)\\n {2}approvals: none\\n`));

  e.starter.script = [{ tool: "connection-engine", name: "ask_action", arguments: { ...SEND, input: { ...SEND.input, text: "INPUT-another text" } } }, { turn: "Asked." }];
  await e.command("task", "run", "replies");
  assert.equal(ce.actions.length, 2);

  e.starter.script = [{ tool: "connection-engine", name: "ask_action", arguments: SEND }, { turn: "Asked." }];
  first.status = "uncertain";
  ce.emit("run finished", { kind: "action", action: first.id, account: MAIL, operation: "send-mail", outcome: "uncertain" });
  await until(async () => (await e.runs())[0].includes(`action ${first.id}: uncertain`), "the uncertain action in the log");
  await e.command("task", "run", "replies");
  assert.equal(ce.actions.length, 2);
  assert.match(toolResults(e.starter.runs.at(-1)!)[0].text, /may or may not have happened/);
  e.clock.advance(15 * 60_000);
  await until(async () => (await e.runs())[2].includes(": expired"), "the expired action in the log");
  e.starter.script = [{ tool: "connection-engine", name: "ask_action", arguments: { ...SEND, input: { ...SEND.input, text: "INPUT-another text" } } }, { turn: "Asked." }];
  await e.command("task", "run", "replies");
  assert.equal(ce.actions.length, 3, "an expired action may be asked for again");
});

const HOUR = 3_600_000;
const DAILY = { ...TASK, when: { rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", timeZone: "UTC" } };
async function nextScheduled(e: Awaited<ReturnType<typeof withActionTask>>, n: number, by = 24 * HOUR) {
  e.clock.advance(by);
  let blocks: string[] = [];
  await until(async () => (blocks = await e.runs()).length === n && blocks.every((b) => !b.includes("still running")), `${n} ended runs`);
  return blocks;
}

test("an action that is done is asked again by the next scheduled run with the same input: next week's reminder goes too", async (t) => {
  const e = await withActionTask(t, DAILY);
  await nextScheduled(e, 1, HOUR);
  const [first] = e.connectionEngine.actions;
  finish(e, first.id, "done");
  await until(async () => (await e.runs())[0].includes(`action ${first.id}: done\n`), "the action's fate in the log");

  await nextScheduled(e, 2);

  assert.equal(e.connectionEngine.actions.length, 2, "the next occurrence asked again");
  assert.equal(e.connectionEngine.actions[1].status, "pending", "it waits for the person's approval");
  assert.doesNotMatch(toolResults(e.starter.runs[1])[0].text, /asked for already/);
});

test("a done action is not asked again within its occurrence: the same run, or the one that makes up for it, is told so", async (t) => {
  const home = tempHome(t);
  const clock = testClock();
  const db = openStore(home);
  t.after(() => db.close());
  const connection = { request: async () => [], events: async () => (async function* () {})() } as unknown as Parameters<typeof actions>[0]["connection"];
  const followed = actions({ db, clock, connection, operatorLog: () => {} });
  t.after(() => followed.stop());
  const log = runLog(db);
  const task = { name: "reminder", kind: "agent run" } as Parameters<typeof log.start>[0];
  const digest = inputDigest(SEND.input);
  const due = clock.now();
  const first = log.start(task, "schedule", clock.now(), { dueAt: due, missed: 0, times: 1 });
  followed.answered(followed.asking(first, { account: MAIL, operation: "send-mail", inputDigest: digest, token: "t1" }), { id: "sent", account: MAIL, operation: "send-mail", expiresAt: clock.now() + 900_000, inputDigest: digest });
  db.prepare("update actions set status = 'done' where id = 'sent'").run();
  assert.deepEqual(followed.open("reminder", first, MAIL, "send-mail", digest), { id: "sent", status: "done" }, "the same run");
  log.end(first, { kind: "cut off by a restart", of: "engine" }, clock.now());

  clock.advance(10 * 60_000);
  const madeUp = log.start(task, "schedule", clock.now(), { dueAt: due, missed: 1, times: 1 });
  assert.deepEqual(followed.open("reminder", madeUp, MAIL, "send-mail", digest), { id: "sent", status: "done" }, "the run that makes up for it");
  log.end(madeUp, { kind: "done" }, clock.now());

  clock.advance(7 * 24 * 3_600_000);
  const nextWeek = log.start(task, "schedule", clock.now(), { dueAt: clock.now(), missed: 0, times: 1 });
  assert.equal(followed.open("reminder", nextWeek, MAIL, "send-mail", digest), undefined, "next week's run asks again");
  const byHand = log.start(task, "person", clock.now() + 1);
  assert.equal(followed.open("reminder", byHand, MAIL, "send-mail", digest), undefined, "so does a run by hand");
});

test("an action still running, uncertain or waiting counts as asked only within its occurrence: next week's run asks again and takes nothing over", async (t) => {
  const home = tempHome(t);
  const clock = testClock();
  const db = openStore(home);
  t.after(() => db.close());
  let listed = "pending";
  const connection = { request: async () => [{ id: "old", status: listed }], events: async () => (async function* () {})() } as unknown as Parameters<typeof actions>[0]["connection"];
  const followed = actions({ db, clock, connection, operatorLog: () => {} });
  t.after(() => followed.stop());
  const log = runLog(db);
  const task = { name: "reminder", kind: "fixed run" } as Parameters<typeof log.start>[0];
  const digest = inputDigest(SEND.input);
  const due = clock.now();
  const first = log.start(task, "schedule", clock.now(), { dueAt: due, missed: 0, times: 1 });
  followed.answered(followed.asking(first, { account: MAIL, operation: "send-mail", inputDigest: digest, token: "t1" }), { id: "old", account: MAIL, operation: "send-mail", expiresAt: clock.now() + 30 * 24 * 3_600_000, inputDigest: digest });
  log.end(first, { kind: "sign in again", harness: "claude code" } as never, clock.now());

  clock.advance(60_000);
  const madeUp = log.start(task, "schedule", clock.now(), { dueAt: due, missed: 1, times: 1 });
  assert.deepEqual(await followed.takeOver("reminder", madeUp, MAIL, "send-mail", digest), { id: "old", status: "pending" }, "the run that makes up for it takes it over");
  log.end(madeUp, { kind: "action not done", action: "old", status: "uncertain" } as never, clock.now());

  for (const status of ["uncertain", "running", "pending"]) {
    listed = status;
    db.prepare("update actions set status = ? where id = 'old'").run(status);
    clock.advance(7 * 24 * 3_600_000);
    const nextWeek = log.start(task, "schedule", clock.now(), { dueAt: clock.now(), missed: 0, times: 1 });
    assert.deepEqual(followed.open("reminder", madeUp, MAIL, "send-mail", digest), { id: "old", status }, `${status}: its own occurrence still has it`);
    assert.equal(followed.open("reminder", nextWeek, MAIL, "send-mail", digest), undefined, `${status}: next week's run asks again`);
    assert.equal(await followed.takeOver("reminder", nextWeek, MAIL, "send-mail", digest), undefined, `${status}: and takes nothing over`);
    log.end(nextWeek, { kind: "done" }, clock.now());
  }
});

test("an action an ask's key gave back, asked hours before the ask, is caught up with as it is, not taken for gone", async (t) => {
  const db = openStore(tempHome(t));
  t.after(() => db.close());
  const clock = testClock();
  const asked = clock.now() - 2 * 3_600_000;
  const list = [{ id: "given-back", status: "done", account: MAIL, operation: "send-mail", askedAt: new Date(asked).toISOString(), expiresAt: new Date(asked + 900_000).toISOString() }];
  const connection = {
    request: async (_method: string, path: string) => {
      const since = Date.parse(decodeURIComponent(new URL(path, "http://ce").searchParams.get("since") ?? ""));
      return list.filter((a) => Date.parse(a.askedAt) >= since);
    },
    events: async () => (async function* () {})(),
  } as unknown as Parameters<typeof actions>[0]["connection"];
  const followed = actions({ db, clock, connection, operatorLog: () => {} });
  t.after(() => followed.stop());
  const log = runLog(db);
  const run = log.start({ name: "reminder", kind: "fixed run" } as Parameters<typeof log.start>[0], "schedule", clock.now());
  const digest = inputDigest(SEND.input);
  followed.answered(followed.asking(run, { account: MAIL, operation: "send-mail", inputDigest: digest, token: "t" }), { id: "given-back", account: MAIL, operation: "send-mail", expiresAt: asked + 900_000, inputDigest: digest });
  await followed.look();
  assert.equal((db.prepare("select status from actions where id = 'given-back'").get() as { status: string }).status, "done");
});

test("an ask's key is the same for the run that makes up for an owed one, and another for a second like ask or the next occurrence", (t) => {
  const db = openStore(tempHome(t));
  t.after(() => db.close());
  const clock = testClock();
  const connection = { request: async () => [], events: async () => (async function* () {})() } as unknown as Parameters<typeof actions>[0]["connection"];
  const followed = actions({ db, clock, connection, operatorLog: () => {} });
  t.after(() => followed.stop());
  const log = runLog(db);
  const task = { name: "reminder", kind: "fixed run" } as Parameters<typeof log.start>[0];
  const ask = { account: MAIL, operation: "send-mail", inputDigest: inputDigest(SEND.input) };
  const due = clock.now();
  const owed = log.start(task, "schedule", clock.now(), { dueAt: due, missed: 0, times: 1 });
  const first = followed.key(owed, ask);
  followed.asking(owed, { ...ask, token: "t1" });
  const second = followed.key(owed, ask);
  assert.notEqual(second, first, "a second like ask of the same run, such as for another item");
  log.end(owed, { kind: "cut off by a restart", of: "engine" }, clock.now());

  clock.advance(10 * 60_000);
  const madeUp = log.start(task, "schedule", clock.now(), { dueAt: due, missed: 1, times: 1 });
  assert.equal(followed.key(madeUp, ask), first, "the run that makes up for it");
  const nextWeek = log.start(task, "schedule", clock.now(), { dueAt: due + 7 * 24 * 3_600_000, missed: 0, times: 1 });
  assert.notEqual(followed.key(nextWeek, ask), first);
  assert.notEqual(followed.key(madeUp, { ...ask, inputDigest: inputDigest({ ...SEND.input, text: "INPUT-another" }) }), first, "another input");
});

test("an agent run's ask goes with the engine's key, never the guest's; the next occurrence asks with another", async (t) => {
  const e = await withActionTask(t, DAILY);
  e.starter.script = [{ tool: "connection-engine", name: "ask_action", arguments: { ...SEND, key: "the guest's own key" } }, { turn: "Asked." }];
  await nextScheduled(e, 1, HOUR);
  const [first] = e.connectionEngine.actions;
  assert.match(String(first.key), /^[0-9a-f]{64}$/, "the engine's key, in place of the guest's");
  finish(e, first.id, "done");
  await until(async () => (await e.runs())[0].includes(`action ${first.id}: done\n`), "the action's fate in the log");

  await nextScheduled(e, 2);

  const [, second] = e.connectionEngine.actions;
  assert.match(String(second.key), /^[0-9a-f]{64}$/);
  assert.notEqual(second.key, first.key, "another occurrence, another key");
});

test("an action that failed did not happen: the next scheduled run may ask for it again, which waits for a new approval", async (t) => {
  const e = await withActionTask(t, DAILY);
  await nextScheduled(e, 1, HOUR);
  const [first] = e.connectionEngine.actions;
  finish(e, first.id, "failed");
  await until(async () => (await e.runs())[0].includes(`action ${first.id}: failed\n`), "the action's fate in the log");

  await nextScheduled(e, 2);

  assert.equal(e.connectionEngine.actions.length, 2, "asked again");
  assert.equal(e.connectionEngine.actions[1].status, "pending", "it waits for the person's approval");
  assert.doesNotMatch(toolResults(e.starter.runs[1])[0].text, /asked for already/);
});

test("an uncertain action the person marked done in the connection engine is done, by its id, and no longer holds up the next scheduled run", async (t) => {
  const e = await withActionTask(t, DAILY);
  await nextScheduled(e, 1, HOUR);
  const [first] = e.connectionEngine.actions;
  finish(e, first.id, "uncertain");
  await until(async () => (await e.runs())[0].includes(`action ${first.id}: uncertain\n`), "the uncertain action in the log");
  Object.assign(first, { status: "done", settledBy: "the person's device" });

  const runs = await nextScheduled(e, 2);

  assert.match(runs[0], new RegExp(`action ${first.id}: done\n`), "the first run's action is what the person made of it");
  assert.equal(e.connectionEngine.actions.length, 2, "done in its own occurrence, so the next one asks again");
  assert.doesNotMatch(toolResults(e.starter.runs[1])[0].text, /asked for already/);
});

test("an uncertain action the person asked for again is followed as the new action: once that is declined, the next scheduled run may ask", async (t) => {
  const e = await withActionTask(t, DAILY);
  await nextScheduled(e, 1, HOUR);
  const ce = e.connectionEngine;
  const [first] = ce.actions;
  finish(e, first.id, "uncertain");
  await until(async () => (await e.runs())[0].includes(`action ${first.id}: uncertain\n`), "the uncertain action in the log");
  const device = "the person's device";
  const renewed = { ...first, id: "6f4c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b", status: "denied", askedBy: device, deniedBy: device, askedAt: new Date(e.clock.now()).toISOString() };
  Object.assign(first, { settledBy: device, askedAgain: renewed.id });
  ce.actions.push(renewed);

  const runs = await nextScheduled(e, 2);

  assert.match(runs[0], new RegExp(`action ${renewed.id}: (declined|denied)`), "the first run's action is the new one");
  assert.equal(ce.actions.length, 3, "a declined action may be asked for again");
  assert.doesNotMatch(toolResults(e.starter.runs[1])[0].text, /asked for already/);
});

test("an action whose uncertain end the engine missed, and which the person asked for again, is the new one already for the next scheduled run", async (t) => {
  const e = await withActionTask(t, DAILY);
  await nextScheduled(e, 1, HOUR);
  const ce = e.connectionEngine;
  const [first] = ce.actions;
  const device = "the person's device";
  const renewed = { ...first, id: "7a5d2b3c-4d5e-4f60-8b9c-1d2e3f4a5b6c", status: "denied", askedBy: device, deniedBy: device };
  Object.assign(first, { status: "uncertain", settledBy: device, askedAgain: renewed.id });
  ce.actions.push(renewed);

  const runs = await nextScheduled(e, 2);

  assert.match(runs[0], new RegExp(`action ${renewed.id}: (declined|denied)`));
  assert.equal(ce.actions.length, 3, "a declined action may be asked for again");
  assert.doesNotMatch(toolResults(e.starter.runs[1])[0].text, /asked for already/);
});

test("two asks for the same action side by side make one action: the second is told the first's answer has not come yet", async (t) => {
  const e = await testEngine(t);
  const ce = e.connectionEngine;
  ce.accounts.push(account(MAIL, "webmail", "test mailbox"));
  ce.operations.push({ ...read("webmail", "send-mail", []), effect: "action" });
  await e.listed();
  const file = path.join(e.home, "auth.json");
  writeFileSync(file, JSON.stringify(e.vendor.codexSignIn()));
  assert.equal((await e.command("sign-in", "take", "codex", file)).ok, true);
  writeFileSync(file, JSON.stringify(TASK));
  assert.equal((await e.command("task", "add", file)).ok, true);
  const ask = { tool: "connection-engine", name: "ask_action", arguments: SEND };
  e.starter.script = [{ parallel: [ask, ask] }, { turn: "Asked." }];
  const refusedOne = () => e.starter.runs[0]?.events.some((l) => l.stream === "stdout" && l.line.includes('"mcp_tool_call"') && l.line.includes('"status":"failed"')) ?? false;
  ce.askGate = until(refusedOne, "the second ask refused while the first waits for its answer");
  await e.command("task", "run", "replies");
  assert.equal(ce.actions.length, 1);
  const lines = e.starter.runs[0].events.filter((l) => l.stream === "stdout").map((l) => JSON.parse(l.line));
  const failed = lines.filter((l) => l.type === "item.completed" && l.item?.type === "mcp_tool_call" && l.item.status === "failed");
  assert.equal(failed.length, 1, "one of the two was refused");
  assert.match(JSON.stringify(failed[0].item), /its answer has not come yet/);
  assert.match((await e.command("log")).output, new RegExp(`approvals: send-mail on ${MAIL}, action ${ce.actions[0].id}: waiting for your approval\\n`));
});

test("an ask whose answer never came is looked up once its run has ended: the action it made is followed, or the ask goes", async (t) => {
  const home = tempHome(t);
  const clock = testClock();
  const db = openStore(home);
  t.after(() => db.close());
  const list: Array<Record<string, unknown>> = [];
  let streams = 0;
  const connection = { request: async () => list, events: async () => (streams++, (async function* () {})()) } as unknown as Parameters<typeof actions>[0]["connection"];
  const followed = actions({ db, clock, connection, operatorLog: () => {} });
  t.after(() => followed.stop());
  const log = runLog(db);
  const task = { name: "replies", kind: "agent run" } as Parameters<typeof log.start>[0];
  const digest = inputDigest(SEND.input);
  const asks = [1, 2].map(() => {
    const run = log.start(task, "person", clock.now());
    return followed.asking(run, { account: MAIL, operation: "send-mail", inputDigest: digest, token: `token-${run}` });
  });
  assert.equal(followed.open("replies", 2, MAIL, "send-mail", digest)?.status, "inflight", "on its way, it counts as asked");
  list.push({ id: "other-task", status: "pending", askedBy: "token:token-of-another-task", account: MAIL, operation: "send-mail", input: JSON.stringify(SEND.input), askedAt: new Date(clock.now()).toISOString(), expiresAt: new Date(clock.now() + 900_000).toISOString() });
  list.push({ id: "made-1", status: "running", askedBy: "token:token-1", account: MAIL, operation: "send-mail", input: JSON.stringify(SEND.input), askedAt: new Date(clock.now()).toISOString(), expiresAt: new Date(clock.now() + 900_000).toISOString() });
  for (const run of [1, 2]) log.end(run, { kind: "cut off by a restart", of: "engine" }, clock.now());
  followed.ended();
  await until(() => (db.prepare("select count(*) as n from actions where status = 'inflight'").get() as { n: number }).n === 0, "the asks looked up");
  assert.deepEqual(db.prepare("select id, run, status, input_digest from actions").all().map((r) => ({ ...r })), [{ id: "made-1", run: 1, status: "running", input_digest: digest }]);
  assert.deepEqual(followed.open("replies", 2, MAIL, "send-mail", digest), { id: "made-1", status: "running" });
  await until(() => streams > 0, "the stream opened to follow the action found");
  assert.ok(asks.every((a) => a.startsWith("asking:")));
});

test("an ask whose answer never came finds its action by the input's SHA-256 in the signed fields, also once the connection engine emptied its input", async (t) => {
  const home = tempHome(t);
  const clock = testClock();
  const db = openStore(home);
  t.after(() => db.close());
  const list: Array<Record<string, unknown>> = [];
  const connection = { request: async () => list, events: async () => (async function* () {})() } as unknown as Parameters<typeof actions>[0]["connection"];
  const followed = actions({ db, clock, connection, operatorLog: () => {} });
  t.after(() => followed.stop());
  const log = runLog(db);
  const digest = inputDigest(SEND.input);
  const run = log.start({ name: "replies", kind: "agent run" } as Parameters<typeof log.start>[0], "person", clock.now());
  followed.asking(run, { account: MAIL, operation: "send-mail", inputDigest: digest, token: "token-1" });
  const fields = JSON.stringify({ inputSha256: digest, operation: "send-mail" });
  list.push({ id: "made-1", status: "done", askedBy: "token:token-1", account: MAIL, operation: "send-mail", input: "", fields, askedAt: new Date(clock.now()).toISOString(), expiresAt: new Date(clock.now() + 900_000).toISOString() });
  log.end(run, { kind: "cut off by a restart", of: "engine" }, clock.now());
  followed.ended();
  await until(() => (db.prepare("select count(*) as n from actions where status = 'inflight'").get() as { n: number }).n === 0, "the ask looked up");
  assert.deepEqual(db.prepare("select id, status from actions").all().map((r) => ({ ...r })), [{ id: "made-1", status: "done" }]);
});

test("a request of any method by the id of an ask on its way is refused on the host, and leaves the ask kept", () => {
  const outstanding = new Set([JSON.stringify(7)]);
  const refuse = (call: { key: string }) => (outstanding.has(call.key) ? "A call with this id still waits for its answer." : undefined);
  const ping = refusedHere(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }), refuse);
  assert.deepEqual(ping?.answer, { jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "A call with this id still waits for its answer." }], isError: true } });
  assert.deepEqual(ping?.seen, [], "a ping is no tool call for the log");
  assert.equal(refusedHere(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping" }), refuse), undefined, "another id goes on");
  assert.equal(refusedHere(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), refuse), undefined, "a notification has no id");
});

test("an ask looked up while the connection engine does not answer is looked up again a minute later", async (t) => {
  const home = tempHome(t);
  const clock = testClock();
  const db = openStore(home);
  t.after(() => db.close());
  let answers = false;
  const connection = {
    request: async () => {
      if (!answers) throw new Error("not reached");
      return [];
    },
    events: async () => (async function* () {})(),
  } as unknown as Parameters<typeof actions>[0]["connection"];
  const followed = actions({ db, clock, connection, operatorLog: () => {} });
  t.after(() => followed.stop());
  const log = runLog(db);
  const run = log.start({ name: "replies", kind: "agent run" } as Parameters<typeof log.start>[0], "person", clock.now());
  followed.asking(run, { account: MAIL, operation: "send-mail", inputDigest: inputDigest(SEND.input), token: "t" });
  log.end(run, { kind: "cut off by a restart", of: "engine" }, clock.now());
  followed.ended();
  await new Promise((resolve) => setTimeout(resolve, 20));
  answers = true;
  clock.advance(60_000);
  await until(() => (db.prepare("select count(*) as n from actions").get() as { n: number }).n === 0, "the ask looked up again");
});

test("a batch that carries one id twice is refused whole on the host, before any ask is kept", () => {
  let asked = 0;
  const refuse = () => (asked++, undefined);
  const ask = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ask_action", arguments: SEND } };
  const batch = refusedHere(JSON.stringify([{ jsonrpc: "2.0", id: 7, method: "ping" }, ask, { jsonrpc: "2.0", id: 8, method: "ping" }]), refuse);
  assert.equal(asked, 0, "no call of the batch was looked at, so none was kept as on its way");
  const texts = (batch?.answer as Array<{ id: number; result: { content: Array<{ text: string }> } }>).map((a) => [a.id, a.result.content[0].text]);
  assert.deepEqual(texts, [
    [7, "This batch carries the id 7 twice: give each call an id of its own."],
    [7, "This batch carries the id 7 twice: give each call an id of its own."],
    [8, "This call came in one batch with a refused one, and was not passed on."],
  ]);
  assert.deepEqual(batch?.seen.map((s) => ({ key: s.key, here: s.here, batch: s.batch })), [{ key: "7", here: true, batch: undefined }], "seen as refused here, so no ask kept under its id is touched");
});

test("an asking action (MCP server question) is followed as status asking, shown in run approvals and events, and stays open until it settles", async (t) => {
  const home = tempHome(t);
  const clock = testClock();
  const db = openStore(home);
  t.after(() => db.close());
  let emit: ((event: { type: string; data: any }) => void) | undefined;
  let currentStatus = "running";
  const connection = {
    request: async (_m: string, p: string) => (p.startsWith("/actions?")
      ? [{ id: "act-ask", status: currentStatus, account: MAIL, operation: "send-mail", askedAt: new Date(clock.now()).toISOString(), expiresAt: new Date(clock.now() + 900_000).toISOString() }]
      : { id: "act-ask", status: currentStatus }),
    events: async (signal: AbortSignal) => (async function* () {
      const queue: Array<{ type: string; data: any }> = [];
      let wake: (() => void) | undefined;
      emit = (event) => {
        queue.push(event);
        wake?.();
        wake = undefined;
      };
      signal.addEventListener("abort", () => {
        wake?.();
        wake = undefined;
      });
      while (!signal.aborted) {
        if (queue.length === 0) await new Promise<void>((r) => (wake = r));
        while (queue.length) yield queue.shift()!;
      }
    })(),
  } as unknown as Parameters<typeof actions>[0]["connection"];
  const followed = actions({ db, clock, connection, operatorLog: () => {} });
  t.after(() => followed.stop());
  const log = runLog(db);
  const run = log.start({ name: "replies", kind: "agent run" } as Parameters<typeof log.start>[0], "person", clock.now());
  const digest = inputDigest(SEND.input);
  const askId = followed.asking(run, { account: MAIL, operation: "send-mail", inputDigest: digest, token: "tok-1" });
  followed.answered(askId, { id: "act-ask", account: MAIL, operation: "send-mail", expiresAt: clock.now() + 900_000, status: "running", inputDigest: digest });
  await until(() => emit !== undefined, "stream opened");
  let settled: string | undefined;
  void followed.settled("act-ask", new AbortController().signal).then((s) => (settled = s));
  currentStatus = "asking";
  emit!({ type: "action asking", data: { id: "act-ask", account: MAIL, operation: "send-mail" } });
  await until(() => log.get(run)?.approvals[0]?.status === "asking", "run approval status becomes asking");
  assert.equal(settled, undefined, "asking is still open");
  assert.deepEqual(await followed.waiting(run), ["act-ask"], "asking counts as waiting for the person");
  currentStatus = "done";
  emit!({ type: "run finished", data: { kind: "action", action: "act-ask", outcome: "done" } });
  await until(() => settled === "done", "settles once done");
  assert.equal(log.get(run)?.approvals[0]?.status, "done");
});

test("an unsettled uncertain action from months ago does not pin since on catch-up, and still settles by its own id", async (t) => {
  const e = await withActionTask(t);
  const ce = e.connectionEngine;
  await e.command("task", "run", "replies");
  const [old] = ce.actions;
  finish(e, old.id, "uncertain");
  await until(async () => (await e.runs())[0].includes(`action ${old.id}: uncertain\n`), "the old action uncertain");

  e.clock.advance(90 * 24 * HOUR);
  await until(() => e.vendor.refreshes.length > 0, "sign-in refreshed");
  const beforeRequests = ce.requests.length;
  await e.command("task", "run", "replies");
  const catchUps = ce.requests.slice(beforeRequests).filter((r) => r.method === "GET" && r.path.startsWith("/actions?since="));
  assert.ok(catchUps.length > 0, "the newer pending action caught up");
  for (const r of catchUps) {
    const since = Date.parse(decodeURIComponent(r.path.slice("/actions?since=".length)));
    assert.ok(since > e.clock.now() - 24 * HOUR, `since stayed recent (${new Date(since).toISOString()}), not pinned to 90 days ago`);
  }

  Object.assign(old, { status: "done", settledBy: "the person's device" });
  const [recent] = ce.actions.slice(-1);
  finish(e, recent.id, "done");
  await until(async () => (await e.runs()).some((r) => r.includes(`action ${recent.id}: done\n`)), "the newer action done");
  const beforeLook = ce.requests.length;
  e.clock.advance(1000);
  await e.command("task", "run", "replies");
  const listLook = ce.requests.slice(beforeLook).filter((r) => r.method === "GET" && r.path.startsWith("/actions?since="));
  assert.ok(listLook.every((r) => Date.parse(decodeURIComponent(r.path.slice("/actions?since=".length))) > e.clock.now() - 24 * HOUR));
  assert.ok(ce.requests.slice(beforeLook).some((r) => r.method === "GET" && r.path === `/actions/${old.id}`), "the old uncertain action was checked by id");
  assert.ok((await e.runs()).some((r) => r.includes(`action ${old.id}: done\n`)), "marked done by its own id");

  const [third] = ce.actions.slice(-1);
  finish(e, third.id, "uncertain");
  await until(async () => (await e.runs()).some((r) => r.includes(`action ${third.id}: uncertain\n`)), "the third action uncertain");
  e.clock.advance(90 * 24 * HOUR);
  await until(() => e.vendor.refreshes.length >= 2, "sign-in refreshed again");
  const renewed = { ...third, id: "8b6e3c4d-5e6f-4a70-9c0d-2e3f4a5b6c7d", status: "denied", askedBy: "the person's device", deniedBy: "the person's device", askedAt: new Date(e.clock.now()).toISOString() };
  Object.assign(third, { settledBy: "the person's device", askedAgain: renewed.id });
  ce.actions.push(renewed);
  await e.command("task", "run", "replies");
  assert.ok((await e.runs()).some((r) => r.includes(`action ${renewed.id}: declined`) || r.includes(`action ${renewed.id}: denied`)), "askedAgain followed by id");

  const [fourth] = ce.actions.slice(-1);
  finish(e, fourth.id, "uncertain");
  await until(async () => (await e.runs()).some((r) => r.includes(`action ${fourth.id}: uncertain\n`)), "the fourth action uncertain");
  ce.actions.splice(ce.actions.indexOf(fourth), 1);
  e.clock.advance(1000);
  await e.command("task", "run", "replies");
  assert.ok((await e.runs()).some((r) => r.includes(`action ${fourth.id}:`)), "gone uncertain action settled without throwing");
  const afterGone = ce.requests.length;
  e.clock.advance(1000);
  await e.command("task", "run", "replies");
  assert.equal(ce.requests.slice(afterGone).some((r) => r.path === `/actions/${fourth.id}`), false, "a gone uncertain action is not polled again");
});
