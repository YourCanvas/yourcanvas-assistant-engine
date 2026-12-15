import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { testEngine } from "./support/engine.ts";

const MAIL = "8d0c2f4e-1b9a-4c3d-9e7f-0a1b2c3d4e5f";

const check = { read: { account: MAIL, operation: "inbox.list" }, items: "items", id: "id", wake: ["new"] };

const fixedTask = (over: Record<string, unknown> = {}) => ({
  name: "newest mail",
  kind: "fixed run",
  what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails", input: { count: 3 } }] },
  accounts: [MAIL],
  when: "by hand",
  ...over,
});

function taskFile(home: string, task: unknown, name = "task.json"): string {
  const file = path.join(home, name);
  writeFileSync(file, typeof task === "string" ? task : JSON.stringify(task));
  return file;
}

test("task add keeps a valid task, also after a restart", async (t) => {
  const e = await testEngine(t);
  const added = await e.command("task", "add", taskFile(e.home, fixedTask()));
  assert.deepEqual(added, { ok: true, output: 'Saved the task "newest mail". Run it with: task run "newest mail"' });
  await e.restart();
  const again = await e.command("task", "add", taskFile(e.home, fixedTask()));
  assert.deepEqual(again, { ok: false, output: "task exists (task newest mail)" });
});

test("task add reads a file named relative to the command line's folder", async (t) => {
  const e = await testEngine(t);
  taskFile(e.home, fixedTask());
  const added = await e.command("task", "add", path.relative(process.cwd(), path.join(e.home, "task.json")));
  assert.equal(added.ok, true, added.output);
});

test("task add refuses a task that does not match the schema, in plain words", async (t) => {
  const e = await testEngine(t);
  const refusals: Array<[unknown, string]> = [
    ["{ not json", "The file is not JSON: "],
    [fixedTask({ name: undefined }), 'The task needs "name".'],
    [fixedTask({ kind: "script" }), 'kind must be one of: "fixed run", "one question", "agent run".'],
    [fixedTask({ what: { prompt: "hi" } }), 'what needs "steps".'],
    [fixedTask({ kind: "one question", what: { prompt: "hi" } }), 'what needs "steps".'],
    [fixedTask({ kind: "one question", what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails" }] } }), 'what needs "prompt".'],
    [fixedTask({ kind: "one question", what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails" }], prompt: "hi", harness: "codex" } }), 'what has "harness", which it does not have.'],
    [fixedTask({ kind: "one question", what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails" }], prompt: "hi", role: "assistant" } }),
      'what has "role", which it does not have.'],
    [fixedTask({ accounts: [] }), "accounts must hold at least 1 item."],
    [fixedTask({ when: "daily" }), 'when must be "by hand", or a schedule: { "rrule": "<RRULE>", "timeZone": "<IANA time zone>" }.'],
    [fixedTask({ colour: "red" }), 'The task has "colour", which a task does not have.'],
    [fixedTask({ when: { rrule: "FREQ=MINUTELY", timeZone: "Europe/Amsterdam" } }), "A schedule may run at most every 5 minutes; this one runs 1 minute apart."],
    [fixedTask({ when: { rrule: "FREQ=DAILY;BYHOUR=7", timeZone: "Amsterdam" } }), "when.timeZone is not a time zone the engine knows; use one such as Europe/Amsterdam."],
    [fixedTask({ limits: { turns: 0 } }), "limits.turns must be at least 1."],
    [fixedTask({ limits: { seconds: 86_401 } }), "limits.seconds must be at most 86400, 24 hours at most: the connection engine issues a run's token for no longer."],
    [fixedTask({ what: { steps: [{ id: "mail", account: "another", operation: "newest-mails" }] } }),
      'what.steps[0] uses the account "another", which is not among the task\'s accounts.'],
    [fixedTask({ check: { ...check, wake: ["new", "changed"] } }), 'check needs "watch", the fields that count for "changed".'],
    [fixedTask({ check: { ...check, wake: ["matches"] } }), 'check needs "where", the condition for "matches".'],
    [fixedTask({ check: { ...check, wake: ["soon"] } }), 'check.wake[0] must be one of: "new", "changed", "matches".'],
    [fixedTask({ check: { ...check, where: { field: "from", contains: "a", equals: "b" } } }),
      'check.where must be { "field": "<field>", and one of "equals", "contains", "above" or "below" with its value }.'],
    [fixedTask({ check: { ...check, read: { account: "another", operation: "inbox.list" } } }),
      'check.read uses the account "another", which is not among the task\'s accounts.'],
  ];
  for (const [task, words] of refusals) {
    const answer = await e.command("task", "add", taskFile(e.home, task));
    assert.equal(answer.ok, false, JSON.stringify(task));
    assert.ok(answer.output.startsWith(words.startsWith("The file is not JSON") ? `This task cannot be saved. ${words}` : `task invalid (detail ${words}`), `${answer.output}\n  wanted: ${words}`);
  }
  assert.equal((await e.command("task", "add", path.join(e.home, "missing.json"))).output, `There is no file ${path.join(e.home, "missing.json")}.`);
});

test("the schema holds the other kinds, a schedule, a check and limits", async (t) => {
  const e = await testEngine(t);
  const agent = {
    name: "watch the inbox",
    kind: "agent run",
    what: { prompt: "Tell me about new mail from the bank." },
    accounts: [MAIL],
    when: { rrule: "FREQ=HOURLY", timeZone: "Europe/Amsterdam" },
    check: {
      read: { account: MAIL, operation: "newest-mails", input: { count: 20 } },
      items: "mails", id: "id", wake: ["new", "matches"], watch: ["subject"], where: { field: "from", contains: "bank" },
    },
    limits: { turns: 10, seconds: 300, harnessRunsPerDay: "off" },
    on: false,
  };
  const answer = await e.command("task", "add", taskFile(e.home, agent));
  assert.equal(answer.ok, true, answer.output);
  const question = { ...agent, name: "summary", kind: "one question", check: undefined,
    what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails" }], prompt: "Summarise." } };
  assert.equal((await e.command("task", "add", taskFile(e.home, question))).ok, true);
});

test("a task names no role: an agent run's is refused, as any kind's (the builder went, R4)", async (t) => {
  const e = await testEngine(t);
  const agent = { name: "dig", kind: "agent run", what: { prompt: "Read the busiest thread in full." }, accounts: [MAIL], when: "by hand" };
  assert.equal((await e.command("task", "add", taskFile(e.home, agent))).ok, true);
  const refusals: Array<[unknown, string]> = [
    [{ ...agent, name: "build", what: { ...agent.what, role: "builder" } }, 'what has "role", which it does not have.'],
    [fixedTask({ what: { ...fixedTask().what, role: "assistant" } }), 'what has "role", which it does not have.'],
    [{ ...agent, name: "summary", kind: "one question", what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails" }], prompt: "Summarise.", role: "assistant" } },
      'what has "role", which it does not have.'],
  ];
  for (const [task, words] of refusals) {
    const answer = await e.command("task", "add", taskFile(e.home, task));
    assert.equal(answer.output, `task invalid (detail ${words})`, JSON.stringify(task));
  }
});
