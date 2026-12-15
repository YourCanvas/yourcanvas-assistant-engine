import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { AGENT_TASK, withAgentTask } from "./support/agent-task.ts";
import { testEngine, until } from "./support/engine.ts";
import { MAIL, TASK, withTask } from "./support/task.ts";

const CANCELLED = { kind: "cancelled" };

const data = (answer: { ok: boolean; data?: unknown; error?: unknown }): any => {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.data;
};

test("every command answers with JSON; a refusal has a kind and a plain sentence", async (t) => {
  const e = await withTask(t);
  assert.deepEqual(await e.call("fly"), { ok: false, error: { kind: "bad request", message: `There is no command "fly". The commands are: ${Object.keys((await import("../src/command-socket.ts")).INTERFACE.commands).join(", ")}.` } });
  assert.deepEqual(await e.call("task.get", { name: 3 }), { ok: false, error: { kind: "bad request", message: "The input of task.get does not match its schema: /name must be string." } });
  assert.deepEqual(await e.call("task.get", { name: "evening" }), { ok: false, error: { kind: "not found", code: "no such task", task: "evening" } });
  assert.deepEqual(await e.call("run.get", { id: 9 }), { ok: false, error: { kind: "not found", message: "There is no run 9." } });
  const refused = await e.call("task.add", { task: { ...TASK, kind: "script" } });
  assert.equal(refused.ok, false);
  assert.equal((refused as any).error.kind, "invalid");
  assert.equal((await e.call("task.add", { task: TASK }) as any).error.kind, "refused", "a task of that name is there already");
});

test("task.list and task.get give the tasks, in full with their defaults", async (t) => {
  const e = await withTask(t, { ...TASK, when: { rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", timeZone: "UTC" } });
  const { tasks } = data(await e.call("task.list"));
  assert.deepEqual(tasks, [{ name: "morning", kind: "fixed run", ai: false, when: { rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", timeZone: "UTC" }, on: true, pin: null, next: Date.parse("2026-11-22T09:00:00Z"), last: null, running: null, waiting: null, paused: null }]);
  await e.call("task.run", { name: "morning" });
  const one = data(await e.call("task.get", { name: "morning" }));
  assert.deepEqual(one.task.limits, { turns: 30, seconds: 600, harnessRunsPerDay: 100 });
  assert.deepEqual([one.last.run, one.last.outcome, one.last.ok, one.running, one.waiting, one.paused], [1, { kind: "done" }, true, null, null, null]);
  assert.match((await e.command("task", "list")).output, /^"morning": fixed run, FREQ=DAILY;BYHOUR=9;BYMINUTE=0 \(UTC\)\.\n {2}runs next at 2026-11-22 09:00:00 UTC\n {2}last run: run 1, done$/);
});

test("run.list gives the log newest first in pages, of all tasks or one; run.get gives a run with its lines, result and actions", async (t) => {
  const e = await withTask(t);
  assert.equal(data(await e.call("task.add", { task: { ...TASK, name: "other" } })).name, "other");
  for (const name of ["morning", "other", "morning", "morning"]) data(await e.call("task.run", { name }));

  const first = data(await e.call("run.list", { limit: 2 }));
  assert.deepEqual([first.runs.map((r: any) => r.id), first.more], [[4, 3], true]);
  const second = data(await e.call("run.list", { limit: 2, before: 3 }));
  assert.deepEqual([second.runs.map((r: any) => r.id), second.more], [[2, 1], false]);
  const mine = data(await e.call("run.list", { task: "morning" }));
  assert.deepEqual(mine.runs.map((r: any) => r.id), [4, 3, 1]);
  assert.match((await e.command("run", "list", "morning", "before", "4")).output, /^Run 3 of "morning"[^]*\n\nRun 1 of "morning"[^]*outcome: done$/);

  const latest = data(await e.call("run.get", { id: 4 }));
  assert.deepEqual(latest.run.outcome, { kind: "done" });
  assert.equal(latest.lines[0], `Run 4 of "morning", 2026-11-22 08:00:00 UTC, 0.0 seconds`);
  assert.equal(latest.lines.at(-1), "  outcome: done");
  assert.equal(latest.result.run, 4);
  assert.equal(data(await e.call("run.get", { id: 3 })).result, null, "a later run's result replaced the one it set");
});

test("run.get gives the actions a run asked for, with what became of them", async (t) => {
  const e = await withAgentTask(t);
  e.connectionEngine.operations.push({ source: "webmail", id: "send-mail", title: "send", description: "Send.", effect: "action", digest: "d", input: { type: "object" }, output: { type: "object" }, on: [] });
  e.starter.script = [{ tool: "connection-engine", name: "ask_action", arguments: { account: MAIL, operation: "send-mail", input: { to: "INPUT-x@example.org" } } }, { turn: "Asked." }];
  const end = data(await e.call("task.run", { name: "morning" }));
  const [action] = e.connectionEngine.actions;
  assert.deepEqual(end.outcome, { kind: "waiting for you", actions: [action.id] });
  const { run } = data(await e.call("run.get", { id: end.run }));
  assert.deepEqual(run.approvals.map((a: any) => [a.id, a.account, a.operation, a.status, a.askedAt]), [[action.id, MAIL, "send-mail", "pending", e.clock.now()]]);
  assert.doesNotMatch(JSON.stringify(run), /INPUT-/, "never the action's input");
});

test("the queue shows what runs and what waits; cancelling a waiting run takes it out, cancelling a running one stops its agent VM", async (t) => {
  const e = await withAgentTask(t);
  assert.equal(data(await e.call("task.add", { task: { ...AGENT_TASK, name: "second" } })).name, "second");
  assert.deepEqual(data(await e.call("queue")), { running: [], waiting: [] });
  e.starter.script = [{ hang: true }];
  const first = e.call("task.run", { name: "morning" });
  await until(() => e.starter.runs.length === 1, "the first agent VM");
  const second = e.call("task.run", { name: "second" });
  await until(async () => data(await e.call("queue")).waiting.length === 1, "the second run in the queue");
  assert.equal(data(await e.call("task.pin", { name: "morning", pin: { harness: "codex" } })).name, "morning");
  const queue = data(await e.call("queue"));
  assert.deepEqual(queue.running.map((q: any) => [q.run, q.task, q.harness]), [[1, "morning", "claude code"]]);
  assert.deepEqual(queue.waiting.map((q: any) => [q.run, q.task, q.harness, q.queuedAt]), [[2, "second", "claude code", e.clock.now()]]);
  assert.match((await e.command("queue")).output, /^Running:\n {2}run 1 of "morning", agent run on Claude Code, started .+\nWaiting for its harness:\n {2}run 2 of "second", agent run on Claude Code, started .+, waiting since .+$/);

  assert.deepEqual(data(await e.call("run.cancel", { id: 2 })), { run: 2, outcome: CANCELLED });
  assert.deepEqual(data(await second), { run: 2, task: "second", outcome: CANCELLED, ok: false, resultSet: false });
  assert.equal(e.starter.runs.length, 1, "the waiting run never started a VM");

  assert.deepEqual((await e.command("run", "cancel", "1")), { ok: true, output: "Cancelled run 1." });
  assert.deepEqual(data(await first).outcome, CANCELLED);
  assert.equal(e.starter.runs[0].exit?.stopped, true, "its agent VM was stopped");
  assert.deepEqual(data(await e.call("queue")), { running: [], waiting: [] });
  assert.equal((await e.call("run.cancel", { id: 1 }) as any).error.message, "Run 1 has ended already: cancelled.");
  assert.match((await e.lastRun()), /\n {2}outcome: cancelled$/);
});

test("a run cancelled during a read starts no further read and sets no result", async (t) => {
  const e = await withTask(t);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const asked: string[] = [];
  e.connectionEngine.answerRead = async ({ operation }) => {
    asked.push(operation);
    if (operation === "newest-mails") await held;
    return { outcome: "verified", output: {} };
  };
  const run = e.call("task.run", { name: "morning" });
  await until(() => asked.length === 1, "the first read");
  const cancelled = e.call("run.cancel", { id: 1 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  assert.deepEqual(data(await cancelled), { run: 1, outcome: CANCELLED });
  assert.deepEqual(data(await run), { run: 1, task: "morning", outcome: CANCELLED, ok: false, resultSet: false });
  assert.deepEqual(asked, ["newest-mails"], "the second read never started");
  assert.equal((await e.call("result.get", { task: "morning" }) as any).error.kind, "not found");
});

test("a cancelled scheduled run is not owed: no run makes up for it after a restart", async (t) => {
  const e = await withAgentTask(t, { ...AGENT_TASK, when: { rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", timeZone: "UTC" } });
  e.starter.script = [{ hang: true }];
  e.clock.advance(3600_000);
  await until(() => e.starter.runs.length === 1, "the scheduled agent VM");
  assert.deepEqual(data(await e.call("run.cancel", { id: 1 })).outcome, CANCELLED);
  await e.restart();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(data(await e.call("run.list")).runs.length, 1, "no owed run");
  assert.equal(e.starter.runs.length, 1);
});

test("sign-in.status says per harness whether a sign-in is there, until when it is good, and never a token", async (t) => {
  const e = await testEngine(t);
  assert.deepEqual(data(await e.call("sign-in.status")).signIns.map((s: any) => [s.harness, s.state]), [["claude code", "none"], ["codex", "none"], ["opencode", "none"]]);
  const signIn = e.vendor.claudeSignIn();
  const file = path.join(e.home, "credentials.json");
  writeFileSync(file, JSON.stringify(signIn));
  assert.equal((await e.command("sign-in", "take", "claude code", file)).ok, true);
  const answer = await e.call("sign-in.status");
  assert.deepEqual(data(answer).signIns[0], { harness: "claude code", state: "present", kind: "subscription", provider: "anthropic", goodUntil: signIn.claudeAiOauth.expiresAt, renewedAt: e.clock.now(), refusedAt: null });
  const json = JSON.stringify(answer);
  for (const token of [signIn.claudeAiOauth.accessToken, signIn.claudeAiOauth.refreshToken]) assert.ok(!json.includes(token.slice(-12)));
  assert.match((await e.command("sign-in", "status")).output, /^Claude Code: a subscription sign-in, good until .+; the engine refreshes it before\.\nCodex: no sign-in; take one in with: sign-in take codex <file>\nOpenCode: no key, so it runs on its own free models; take one in with: sign-in take opencode <file>$/);
});

test("settings.get gives each harness's settings with what could hold a sign-in masked", async (t) => {
  const e = await testEngine(t);
  const file = path.join(e.home, "claude-settings.json");
  writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://models.example.org" }, permissions: { allow: ["Bash"] } }));
  assert.equal((await e.command("settings", "take", "claude code", file)).ok, true);
  const kept = path.join(e.home, "settings-claude-code.json");
  writeFileSync(kept, JSON.stringify({ ...JSON.parse(readFileSync(kept, "utf8")), env: { ANTHROPIC_BASE_URL: "https://models.example.org", ANTHROPIC_AUTH_TOKEN: "SECRET-by-hand" } }));
  const [claude, codex] = data(await e.call("settings.get")).settings;
  assert.deepEqual(claude, {
    harness: "claude code",
    settings: { env: { ANTHROPIC_BASE_URL: "https://models.example.org", ANTHROPIC_AUTH_TOKEN: "(masked)" }, permissions: { allow: ["Bash"] } },
    model: "https://models.example.org",
    shielding: ["env.ANTHROPIC_BASE_URL", "permissions.allow"],
  });
  assert.deepEqual(codex, { harness: "codex", settings: null, model: null, shielding: [] });
  writeFileSync(path.join(e.home, "settings-codex.json"), JSON.stringify({ 'model_providers.own.http_headers."x-api-key"': "SECRET-by-hand", "model_providers.own.name": "own" }));
  assert.deepEqual(data(await e.call("settings.get")).settings[1].settings, { 'model_providers.own.http_headers."x-api-key"': "(masked)", "model_providers.own.name": "own" });
  assert.doesNotMatch((await e.command("settings", "show")).output, /SECRET/);
});

test("health gives the version from package.json", async (t) => {
  const e = await testEngine(t);
  const { version } = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8"));
  assert.deepEqual(data(await e.call("health")), { version, startedAt: e.clock.now() });
  assert.equal((await e.command("health")).output, `The engine ${version} runs, since 2026-11-22 08:00:00 UTC.`);
});
