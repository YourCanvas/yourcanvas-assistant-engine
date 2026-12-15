import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { AGENT_TASK, withAgentTask } from "./support/agent-task.ts";
import { until } from "./support/engine.ts";
import { MAIL } from "./support/task.ts";

const SEND = { account: MAIL, operation: "send-mail", input: { to: "INPUT-x@example.org" } };
const NEW_TASK = { ...AGENT_TASK, name: "evening" };

test("the stream tells of runs, task proposals, actions and sign-ins as they happen, one JSON line each", async (t) => {
  const e = await withAgentTask(t);
  e.connectionEngine.operations.push({ source: "webmail", id: "send-mail", title: "send", description: "Send.", effect: "action", digest: "d", input: { type: "object" }, output: { type: "object" }, on: [] });
  const stream = await e.events();
  assert.deepEqual(stream.answer, { ok: true, data: { at: e.clock.now() } });
  assert.equal(stream.events.length, 0, "without `after`, only what comes from now on");

  e.starter.script = [
    { tool: "connection-engine", name: "ask_action", arguments: SEND },
    { tool: "assistant-engine", name: "propose_task", arguments: { change: "new", task: NEW_TASK } },
    { turn: "Asked and proposed." },
  ];
  assert.equal((await e.call("task.run", { name: "morning" })).ok, true);
  const [action] = e.connectionEngine.actions;
  await until(() => stream.events.some((ev) => ev.type === "run finished"), "the run's end on the stream");
  assert.deepEqual(stream.events.map((ev) => [ev.type, ev.data]), [
    ["run started", { run: 1, task: "morning", kind: "agent run", trigger: "person" }],
    ["run queued", { run: 1, task: "morning" }],
    ["run has its harness", { run: 1, task: "morning" }],
    ["action waiting", { action: action.id, run: 1, account: MAIL, operation: "send-mail", expiresAt: Date.parse(String(action.expiresAt)) }],
    ["task proposal made", { proposal: 1, change: "new", name: "evening", from: { task: "morning", run: 1 } }],
    ["run finished", { run: 1, task: "morning", outcome: { kind: "waiting for you", actions: [action.id] } }],
  ]);

  action.status = "denied";
  e.clock.advance(15 * 60_000);
  await until(() => stream.events.some((ev) => ev.type === "action settled"), "the action's end on the stream");
  assert.deepEqual(stream.events.at(-1)!.data, { action: action.id, run: 1, status: "denied" });

  const file = path.join(e.home, "credentials.json");
  writeFileSync(file, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", file)).ok, true);
  await until(() => stream.events.at(-1)!.type === "sign-in renewed", "the sign-in on the stream");
  assert.deepEqual(stream.events.at(-1)!.data, { harness: "claude code" });
  assert.equal(new Set(stream.events.map((ev) => ev.id)).size, stream.events.length, "each event once");
});

test("a refused refresh is on the stream", async (t) => {
  const e = await withAgentTask(t);
  const stream = await e.events();
  e.vendor.refuseRefresh = true;
  e.clock.advance(8 * 3600_000);
  await until(() => stream.events.some((ev) => ev.type === "sign-in refused"), "the refusal on the stream");
  assert.deepEqual(stream.events.find((ev) => ev.type === "sign-in refused")!.data, { harness: "claude code" });
});

test("a client that comes back asks for the events from the last one it has, and gets what it missed, also after a restart", async (t) => {
  const e = await withAgentTask(t);
  e.starter.script = [{ turn: "Done." }];
  const before = await e.events();
  assert.equal((await e.call("task.run", { name: "morning" })).ok, true);
  await until(() => before.events.some((ev) => ev.type === "run finished"), "the first run's end");
  const last = before.events.at(-1)!;
  before.stop();

  e.clock.advance(60_000);
  assert.equal((await e.call("task.run", { name: "morning" })).ok, true);
  await e.restart();
  const again = await e.events({ after: last.at });
  const known = new Set(before.events.map((ev) => ev.id));
  assert.ok(again.events.filter((ev) => ev.at === last.at).some((ev) => ev.id === last.id));
  assert.ok(again.events.filter((ev) => known.has(ev.id)).every((ev) => ev.at === last.at));
  const missed = again.events.filter((ev) => ev.at > last.at);
  assert.deepEqual(missed.map((ev) => [ev.type, ev.data.run]), [["run started", 2], ["run queued", 2], ["run has its harness", 2], ["run finished", 2]]);

  assert.equal((await e.call("task.run", { name: "morning" })).ok, true);
  await until(() => again.events.some((ev) => ev.type === "run finished" && ev.data.run === 3), "the third run's end");
});
