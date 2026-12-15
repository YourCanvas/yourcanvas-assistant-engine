import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { testEngine, until } from "./support/engine.ts";
import { account, MAIL, read, REDDIT } from "./support/task.ts";

const NEWEST = { account: MAIL, operation: "newest-mails", input: { count: 3 } };
const SEND = { account: MAIL, operation: "send-mail", input: { to: "INPUT-someone@example.org" } };
const BY_HAND = { accounts: [MAIL, REDDIT], when: "by hand" };
const TASKS = [
  { ...BY_HAND, name: "fixed", kind: "fixed run", what: { steps: [{ id: "newest", ...NEWEST }] } },
  { ...BY_HAND, name: "daily", kind: "fixed run", what: { steps: [{ id: "newest", ...NEWEST }] }, when: { rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", timeZone: "UTC" } },
  { ...BY_HAND, name: "question", kind: "one question", what: { steps: [{ id: "newest", ...NEWEST }], prompt: "Summarise." } },
  { ...BY_HAND, name: "question on codex", kind: "one question", what: { steps: [{ id: "newest", ...NEWEST }], prompt: "Summarise." } },
  { ...BY_HAND, name: "agent", kind: "agent run", what: { prompt: "Answer the newest mail." } },
  { ...BY_HAND, name: "agent on codex", kind: "agent run", what: { prompt: "Summarise my mail." } },
];

const FIELDS = [
  /^Run \d+ of ".+", \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC, \d+\.\d seconds\n/,
  /\n {2}started by: (the person|the schedule)\n/,
  /\n {2}kind: (fixed run|one question|agent run)\n/,
  /\n {2}operations: .+\n/,
  /\n {2}approvals: .+\n/,
  /\n {2}turns: \d+\n/,
  /\n {2}outcome: .+$/,
];

test("every run in the log has its trigger, kind, operations, approvals, outcome, turns and time, for each kind and harness", async (t) => {
  const e = await testEngine(t);
  const ce = e.connectionEngine;
  ce.accounts.push(account(MAIL, "webmail", "test mailbox"), account(REDDIT, "reddit", "u/tester"));
  ce.operations.push(read("webmail", "newest-mails", [MAIL]), { ...read("webmail", "send-mail", []), effect: "action" });
  await e.listed();
  for (const [harness, signIn] of [["claude code", e.vendor.claudeSignIn()], ["codex", e.vendor.codexSignIn()]] as const) {
    const file = path.join(e.home, "sign-in.json");
    writeFileSync(file, JSON.stringify(signIn));
    assert.equal((await e.command("sign-in", "take", harness, file)).ok, true);
  }
  for (const task of TASKS) {
    const file = path.join(e.home, "task.json");
    writeFileSync(file, JSON.stringify(task));
    assert.equal((await e.command("task", "add", file)).ok, true);
    if (task.name.endsWith("on codex")) assert.equal((await e.call("task.pin", { name: task.name, pin: { harness: "codex" } })).ok, true);
  }
  e.vendor.claudeReply = () => "The summary.";
  e.vendor.codexReply = () => "The summary.";

  await e.command("task", "run", "fixed");
  e.starter.script = [{ turn: "Answer." }];
  await e.command("task", "run", "question");
  await e.command("task", "run", "question on codex");
  e.starter.script = [{ tool: "connection-engine", name: "ask_action", arguments: SEND }, { turn: "I asked to send it." }];
  await e.command("task", "run", "agent");
  e.starter.script = [{ turn: "Sum it up." }];
  await e.command("task", "run", "agent on codex");
  e.clock.advance(60 * 60_000);
  await until(async () => /"daily"[^]*outcome: done/.test((await e.command("log")).output), "the scheduled run");

  const runs = (await e.command("log")).output.split("\n\n");
  assert.equal(runs.length, TASKS.length);
  for (const run of runs) for (const field of FIELDS) assert.match(run, field, `a field is missing in:\n${run}`);
  const line = (task: string, field: string) => runs.find((r) => r.includes(`of ${JSON.stringify(task)},`))!.match(new RegExp(`\\n {2}${field}: (.*)`))![1];
  assert.deepEqual([line("fixed", "approvals"), line("fixed", "turns")], ["none", "0"]);
  assert.deepEqual([line("question", "turns"), line("question on codex", "turns"), line("agent on codex", "turns")], ["1", "1", "1"]);
  assert.match(line("question on codex", "tools left"), /^collaboration\.followup_task, .*, exec\.apply_patch, .*, functions\.wait$/);
  for (const task of ["question", "agent on codex"]) assert.doesNotMatch(runs.find((r) => r.includes(`of ${JSON.stringify(task)},`))!, /tools left/);
  assert.match(line("agent", "approvals"), new RegExp(`^send-mail on ${MAIL}, action .+: waiting for your approval$`));
  assert.equal(line("daily", "started by"), "the schedule");
});
