import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { withSteps } from "./support/steps.ts";
import { MAIL, OTHER } from "./support/task.ts";

const SENDERS = {
  name: "senders", kind: "fixed run", accounts: [MAIL, OTHER], when: "by hand",
  what: {
    steps: [
      { id: "inbox", account: MAIL, operation: "inbox.list" },
      { id: "profile", account: OTHER, operation: "profile.get", input: { handle: { $item: "from" }, count: 3 }, each: { $from: "inbox", items: "items", limit: 3 } },
    ],
  },
};
const FLOW = { from: { account: MAIL, operation: "inbox.list", path: "items[].from" }, to: { account: OTHER, operation: "profile.get", input: "handle" } };
const WORDS = `- "items[].from" of inbox.list on ${MAIL} goes into "handle" of profile.get on ${OTHER}`;

async function withFlows(t: Parameters<typeof withSteps>[0]) {
  const e = await withSteps(t);
  const file = (task: object) => {
    const at = path.join(e.home, "flows.json");
    writeFileSync(at, JSON.stringify(task));
    return at;
  };
  return { ...e, file };
}

test("a task whose step takes what another account read is refused without its flows accepted, and saved with them", async (t) => {
  const e = await withFlows(t);
  const file = e.file(SENDERS);
  assert.deepEqual(await e.command("task", "add", file), {
    ok: false,
    output: `This task takes what it reads on one account to another: "items[].from" of inbox.list on ${MAIL} goes into "handle" of profile.get on ${OTHER}. `
      + `It is saved or run only with these flows accepted. To accept them: task add ${file} accept flows`,
  });
  assert.deepEqual(await e.call("task.flows", { task: SENDERS }), { ok: true, data: { flows: [FLOW] } });
  const wrong = await e.call("task.add", { task: SENDERS, flows: [{ ...FLOW, to: { ...FLOW.to, input: "count" } }] });
  assert.deepEqual(wrong, { ok: false, error: { kind: "refused", message: `The flows you accepted are not this task's. Its flows: "items[].from" of inbox.list on ${MAIL} goes into "handle" of profile.get on ${OTHER}.` } });
  const none = await e.call("task.list");
  assert.deepEqual(none.ok && (none.data as any).tasks, [], "nothing saved");

  assert.deepEqual(await e.command("task", "add", file, "accept", "flows"), { ok: true, output: 'Saved the task "senders". Run it with: task run "senders"' });
  const got = await e.call("task.get", { name: "senders" });
  assert.deepEqual(got.ok && (got.data as any).flows, [FLOW]);
  assert.ok((await e.command("task", "show", "senders")).output.includes(`\nIt takes what it reads on one account to another:\n${WORDS}`));
  assert.equal((await e.command("task", "run", "senders")).ok, true);
  assert.deepEqual(e.reads().slice(1), [["profile.get", { handle: "bank@example.org", count: 3 }], ["profile.get", { handle: "oma@example.org", count: 3 }], ["profile.get", { handle: "werk@example.org", count: 3 }]]);

  const local = { ...SENDERS, name: "local", accounts: [MAIL], what: { steps: [SENDERS.what.steps[0]] } };
  assert.equal((await e.command("task", "add", e.file(local))).ok, true);
  assert.equal((await e.call("task.edit", { task: { ...local, on: false }, flows: [] })).ok, true);
  assert.equal((await e.call("task.edit", { task: local, flows: [FLOW] })).ok, false);
});

test("an edit that adds or changes a flow needs the acceptance again; one that keeps the flows does not", async (t) => {
  const e = await withFlows(t);
  assert.equal((await e.call("task.add", { task: SENDERS, flows: [FLOW] })).ok, true);
  assert.equal((await e.command("task", "edit", e.file({ ...SENDERS, limits: { seconds: 120 } }))).ok, true, "the same flows: no acceptance");

  const changed = structuredClone(SENDERS);
  changed.what.steps[1].input = { handle: { $item: "subject" }, count: 3 };
  const file = e.file(changed);
  const refused = await e.command("task", "edit", file);
  assert.equal(refused.ok, false);
  assert.match(refused.output, /"items\[\]\.subject" of inbox\.list .* It is saved or run only with these flows accepted\. To accept them: task edit .+ accept flows$/);
  const before = await e.call("task.get", { name: "senders" });
  assert.deepEqual(before.ok && (before.data as any).flows, [FLOW], "the task as it was stays");
  assert.deepEqual(await e.command("task", "edit", file, "accept", "flows"), { ok: true, output: 'Changed the task "senders".' });
});

test("a task proposal shows its flows; the person's yes takes them only accepted", async (t) => {
  const e = await withFlows(t);
  const credentials = path.join(e.home, "credentials.json");
  writeFileSync(credentials, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", credentials)).ok, true);
  const assistant = { name: "assistant", kind: "agent run", what: { prompt: "Propose the task." }, accounts: [MAIL, OTHER], when: "by hand" };
  assert.equal((await e.command("task", "add", e.file(assistant))).ok, true);
  e.starter.script = [{ tool: "assistant-engine", name: "propose_task", arguments: { change: "new", task: SENDERS } }, { turn: "Proposed." }];
  assert.equal((await e.command("task", "run", "assistant")).ok, true);

  const listed = await e.call("proposal.list");
  assert.deepEqual(listed.ok && (listed.data as any).proposals.map((p: any) => p.flows), [[FLOW]]);
  const shown = (await e.command("proposal")).output;
  assert.ok(shown.includes(`\nIt takes what it reads on one account to another:\n${WORDS}\n`));
  assert.match(shown, /Run it by hand: proposal run 1 accept flows\. Then: proposal yes 1 accept flows, or proposal no 1$/);
  assert.match((await e.command("proposal", "run", "1")).output, /It is saved or run only with these flows accepted\. To accept them: proposal run 1 accept flows$/);
  assert.equal(e.reads().length, 0);
  assert.equal((await e.command("proposal", "run", "1", "accept", "flows")).ok, true);
  assert.equal(e.reads().length, 4);
  assert.deepEqual(await e.command("proposal", "yes", "1"), {
    ok: false,
    output: `This task takes what it reads on one account to another: "items[].from" of inbox.list on ${MAIL} goes into "handle" of profile.get on ${OTHER}. `
      + "It is saved or run only with these flows accepted. To accept them: proposal yes 1 accept flows",
  });
  assert.deepEqual(await e.command("proposal", "yes", "1", "accept", "flows"), { ok: true, output: 'Said yes to task proposal 1. Saved the task "senders". It starts with the result of its try, run 2. Run it with: task run "senders"' });
});
