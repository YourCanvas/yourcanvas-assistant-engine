import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { testEngine } from "./support/engine.ts";

const MAIL = "8d0c2f4e-1b9a-4c3d-9e7f-0a1b2c3d4e5f";
const REDDIT = "1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9";

const account = (id: string, source: string, name: string) => ({ id, source, name, settings: {}, addedAt: "2026-11-20T10:00:00.000Z" });
const read = (source: string, id: string, on: string[]) => ({
  source, id, title: id, description: `The ${id} read.`, effect: "read", digest: `digest-of-${id}`, input: { type: "object" }, output: { type: "object" }, on,
});

const INBOX = { account: MAIL, operation: "inbox.list", input: {} };
const TOP = { account: REDDIT, operation: "subreddit-top", input: { subreddit: "nederland" } };

const TASK = {
  name: "watch",
  kind: "fixed run",
  what: { steps: [{ id: "top", ...TOP }] },
  accounts: [MAIL, REDDIT],
  when: "by hand",
  check: { read: INBOX, items: "items", id: "id", wake: ["new"] },
};

type Mail = { id: string; from: string; subject: string; unread: boolean; size?: number };
const mail = (id: string, over: Partial<Mail> = {}): Mail => ({ id, from: "anna@example.org", subject: `SUBJECT-${id}`, unread: true, ...over });

async function withCheck(t: TestContext, task: object = TASK) {
  const e = await testEngine(t);
  const ce = e.connectionEngine;
  ce.accounts.push(account(MAIL, "webmail", "test mailbox"), account(REDDIT, "reddit", "u/tester"));
  ce.operations.push(read("webmail", "inbox.list", [MAIL]), read("reddit", "subreddit-top", [REDDIT]));
  const inbox = { items: [] as Mail[] };
  ce.answerRead = ({ operation }) => operation === "inbox.list"
    ? { outcome: "verified", output: structuredClone(inbox) }
    : { outcome: "verified", output: { posts: ["CONTENT-post"] } };
  await e.listed();
  const file = path.join(e.home, "task.json");
  writeFileSync(file, JSON.stringify(task));
  const added = await e.command("task", "add", file);
  assert.equal(added.ok, true, added.output);
  const reads = () => ce.mcpCalls.filter((c) => c.tool === "run_read").map((c) => c.arguments.operation);
  const lastRun = async () => (await e.command("log")).output.split("\n\n").at(-1)!;
  return { ...e, inbox, reads, lastRun };
}

test("a run the person taps reads its check on a person's token too, so it skips the time between reads (owner, 9 December 2026)", async (t) => {
  const e = await withCheck(t);
  const tokens = e.connectionEngine.tokens.length;
  assert.deepEqual(await e.command("task", "run", "watch"), { ok: true, output: 'The run of "watch" ended: first look (count 0).' });
  assert.deepEqual(e.connectionEngine.tokens.slice(tokens).map((token) => [token.accounts, token.person]), [[[MAIL], true]]);
});

test("the first check of a task takes a first look: it notes what it saw and goes no further", async (t) => {
  const e = await withCheck(t);
  e.inbox.items.push(mail("m1"), mail("m2"));
  assert.deepEqual(await e.command("task", "run", "watch"), { ok: true, output: 'The run of "watch" ended: first look (count 2).' });
  assert.deepEqual(e.reads(), ["inbox.list"]);
  assert.deepEqual(await e.lastRun(), [
    'Run 1 of "watch", 2026-11-22 08:00:00 UTC, 0.0 seconds',
    "  started by: the person",
    "  kind: fixed run",
    `  operations: inbox.list on ${MAIL} (verified)`,
    "  approvals: none",
    "  check: 2 items",
    "  turns: 0",
    "  outcome: first look (count 2)",
  ].join("\n"));
  assert.deepEqual(await e.command("result", "watch"), { ok: false, output: 'The task "watch" has no result yet.' });
});

test("with nothing new the run ends as \"nothing new\", starts nothing further, and the log holds counts only", async (t) => {
  const e = await withCheck(t);
  e.inbox.items.push(mail("m1"), mail("m2"));
  await e.command("task", "run", "watch");
  e.inbox.items[0].subject = "SUBJECT-edited";
  e.inbox.items.pop();
  e.connectionEngine.mcpCalls.length = 0;
  assert.deepEqual(await e.command("task", "run", "watch"), { ok: true, output: 'The run of "watch" ended: nothing new.' });
  assert.deepEqual(e.reads(), ["inbox.list"]);
  assert.equal(e.connectionEngine.tokens.length, 2, "one token per check, none for a run that did not go on");
  const log = await e.lastRun();
  assert.match(log, /\n  check: 1 item, 0 new\n  turns: 0\n  outcome: nothing new$/);
  assert.deepEqual(await e.command("result", "watch"), { ok: false, output: 'The task "watch" has no result yet.' });
});

test("a new item lets the run go on with exactly the new items, for that run only", async (t) => {
  const e = await withCheck(t);
  const ce = e.connectionEngine;
  e.inbox.items.push(mail("m1"));
  await e.command("task", "run", "watch");
  e.inbox.items.unshift(mail("m3"), mail("m2"));
  ce.mcpCalls.length = 0;
  assert.deepEqual(await e.command("task", "run", "watch"), { ok: true, output: 'The run of "watch" is done. Its result: result "watch"' });
  assert.deepEqual(e.reads(), ["inbox.list", "subreddit-top"]);
  const [check, fixed] = ce.tokens.slice(1);
  assert.deepEqual([check.accounts, check.endedWhy], [[MAIL], "session closed"], "the check's token is its own, for its read's account only");
  assert.deepEqual([fixed.accounts, fixed.endedWhy], [[MAIL, REDDIT], "session closed"]);
  assert.deepEqual(ce.mcpCalls.filter((c) => c.tool === "run_read").map((c) => c.token), [check.id, fixed.id]);

  const result = JSON.parse((await e.command("result", "watch")).output.split("\n\n").slice(2).join("\n\n"));
  assert.deepEqual(result.woken, [{ id: "m3", why: ["new"], item: mail("m3") }, { id: "m2", why: ["new"], item: mail("m2") }]);
  assert.deepEqual(result.steps, { top: { posts: ["CONTENT-post"] } });
  const log = await e.lastRun();
  assert.match(log, /\n  check: 3 items, 2 new\n  turns: 0\n  result: set\n  outcome: done$/);
  assert.equal(log.includes("SUBJECT"), false);

  assert.deepEqual(await e.command("task", "run", "watch"), { ok: true, output: 'The run of "watch" ended: nothing new.' }, "what woke one run wakes no other");
});

test("an item that leaves the list and comes back within a month is not new again; after a month it is", async (t) => {
  const e = await withCheck(t);
  e.inbox.items.push(mail("m1"), mail("m2"));
  await e.command("task", "run", "watch");
  e.inbox.items.length = 0;
  assert.deepEqual(await e.command("task", "run", "watch"), { ok: true, output: 'The run of "watch" ended: nothing new.' });
  e.inbox.items.push(mail("m1"));
  assert.deepEqual(await e.command("task", "run", "watch"), { ok: true, output: 'The run of "watch" ended: nothing new.' }, "an empty read in between does not make the old items new");
  e.clock.late(31 * 24 * 60 * 60 * 1000);
  e.inbox.items.push(mail("m2"));
  assert.deepEqual(await e.command("task", "run", "watch"), { ok: true, output: 'The run of "watch" is done. Its result: result "watch"' });
  const result = JSON.parse((await e.command("result", "watch")).output.split("\n\n").slice(2).join("\n\n"));
  assert.deepEqual(result.woken.map((w: { id: string }) => w.id), ["m2"], "m2 left more than a month ago");
});

test("a run that needs the same read reuses the check's: the connection engine sees one read, not two", async (t) => {
  const e = await withCheck(t, { ...TASK, what: { steps: [{ id: "inbox", ...INBOX, input: {} }, { id: "top", ...TOP }] } });
  const ce = e.connectionEngine;
  e.inbox.items.push(mail("m1"));
  await e.command("task", "run", "watch");
  e.inbox.items.push(mail("m2"));
  ce.mcpCalls.length = 0;
  assert.equal((await e.command("task", "run", "watch")).ok, true);
  assert.deepEqual(e.reads(), ["inbox.list", "subreddit-top"]);
  const result = JSON.parse((await e.command("result", "watch")).output.split("\n\n").slice(2).join("\n\n"));
  assert.deepEqual(Object.keys(result.steps), ["inbox", "top"]);
  assert.deepEqual(result.steps.inbox, { items: [mail("m1"), mail("m2")] });
  assert.match(await e.lastRun(), new RegExp(`  operations: inbox.list on ${MAIL} \\(verified\\), subreddit-top on ${REDDIT} \\(verified\\)\n`));

  const onlyTheSame = await withCheck(t, { ...TASK, name: "same", what: { steps: [{ id: "inbox", ...INBOX }] } });
  onlyTheSame.inbox.items.push(mail("m1"));
  await onlyTheSame.command("task", "run", "same");
  onlyTheSame.inbox.items.push(mail("m2"));
  assert.equal((await onlyTheSame.command("task", "run", "same")).ok, true);
  assert.deepEqual(onlyTheSame.reads(), ["inbox.list", "inbox.list"], "one read per check, none of the run's own");
  assert.equal(onlyTheSame.connectionEngine.tokens.length, 2, "a run with nothing left to read needs no token");
  (onlyTheSame.connectionEngine.operations[0] as { title: string }).title = "Inbox";
  onlyTheSame.inbox.items.push(mail("m3"));
  await onlyTheSame.command("task", "run", "same");
  assert.equal((await onlyTheSame.command("result", "same")).output.split("\n\n")[1], "A fixed run of 1 step, woken by 1 item of the check:\n- Inbox on test mailbox");
});

const woken = async (e: Awaited<ReturnType<typeof withCheck>>, task = "watch") =>
  JSON.parse((await e.command("result", task)).output.split("\n\n").slice(2).join("\n\n")).woken.map((w: any) => [w.id, w.why]);

test("changed counts only the watched fields; what the check keeps survives a restart", async (t) => {
  const e = await withCheck(t, { ...TASK, check: { ...TASK.check, wake: ["new", "changed"], watch: ["subject", "unread"] } });
  e.inbox.items.push(mail("m1"), mail("m2"), mail("m3"));
  await e.command("task", "run", "watch");
  await e.restart();
  e.inbox.items[0].subject = "SUBJECT-edited";
  e.inbox.items[1].from = "someone else";
  e.inbox.items.push(mail("m4"));
  assert.equal((await e.command("task", "run", "watch")).ok, true);
  assert.deepEqual(await woken(e), [["m1", ["changed"]], ["m4", ["new"]]]);
  assert.match(await e.lastRun(), /\n  check: 4 items, 1 new, 1 changed\n  turns: 0\n  result: set\n  outcome: done$/);
  e.inbox.items[2].unread = false;
  await e.command("task", "run", "watch");
  assert.deepEqual(await woken(e), [["m3", ["changed"]]]);
});

test("matches wakes for an item that comes to meet the condition, not again while it still does", async (t) => {
  const where = async (condition: object, wake = ["matches"]) => {
    const e = await withCheck(t, { ...TASK, name: "match", check: { ...TASK.check, wake, where: condition } });
    return e;
  };
  const e = await where({ field: "from", contains: "BANK" }, ["new", "matches"]);
  e.inbox.items.push(mail("m1"), mail("m2", { from: "the bank" }));
  assert.equal((await e.command("task", "run", "match")).output, 'The run of "match" ended: first look (count 2).');
  e.inbox.items[0].from = "service@bank.example";
  e.inbox.items.push(mail("m3", { from: "Bank" }), mail("m4"));
  await e.command("task", "run", "match");
  assert.deepEqual(await woken(e, "match"), [["m1", ["matches"]], ["m3", ["new", "matches"]], ["m4", ["new"]]]);
  assert.match(await e.lastRun(), /\n  check: 4 items, 2 new, 2 matching\n/);
  assert.equal((await e.command("task", "run", "match")).output, 'The run of "match" ended: nothing new.');

  const sized = await where({ field: "size", above: 100 });
  sized.inbox.items.push(mail("m1", { size: 50 }), mail("m2", { size: 500 }));
  await sized.command("task", "run", "match");
  sized.inbox.items[0].size = 101;
  sized.inbox.items.push(mail("m3", { size: 5 }));
  await sized.command("task", "run", "match");
  assert.deepEqual(await woken(sized, "match"), [["m1", ["matches"]]]);

  const read = await where({ field: "unread", equals: false });
  read.inbox.items.push(mail("m1"));
  await read.command("task", "run", "match");
  read.inbox.items[0].unread = false;
  await read.command("task", "run", "match");
  assert.deepEqual(await woken(read, "match"), [["m1", ["matches"]]]);

  const small = await where({ field: "size", below: 10 });
  small.inbox.items.push(mail("m1", { size: 50 }));
  await small.command("task", "run", "match");
  small.inbox.items.push(mail("m2", { size: 5 }), mail("m3"));
  await small.command("task", "run", "match");
  assert.deepEqual(await woken(small, "match"), [["m2", ["matches"]]], "an item without the field does not match");
});

test("a check whose read failed ends the run with its plain reason and keeps what it had", async (t) => {
  const e = await withCheck(t);
  const ce = e.connectionEngine;
  e.inbox.items.push(mail("m1"));
  await e.command("task", "run", "watch");
  const answer = ce.answerRead;
  ce.answerRead = () => ({ outcome: "failed", reason: "signed-out", detail: "step 1" });
  assert.deepEqual(await e.command("task", "run", "watch"), { ok: false, output: 'The run of "watch" ended: signed out (account test mailbox).' });
  assert.match(await e.lastRun(), new RegExp(`  operations: inbox.list on ${MAIL} \\(failed\\)\n  approvals: none\n  turns: 0\n  outcome: signed out \\(account test mailbox\\)$`));
  assert.equal(ce.tokens[1].endedWhy, "session closed");

  ce.answerRead = answer;
  e.inbox.items.push(mail("m2"));
  assert.equal((await e.command("task", "run", "watch")).ok, true);
  assert.deepEqual(await woken(e), [["m2", ["new"]]], "the next check still compares with what the last good one saw");

  e.inbox.items.length = 0;
  ce.answerRead = () => ({ outcome: "verified", output: { messages: [] } });
  assert.deepEqual(await e.command("task", "run", "watch"), { ok: false, output: 'The run of "watch" ended: no list (operation inbox.list; account test mailbox; detail gave no list at "items").' });
  ce.answerRead = () => ({ outcome: "verified", output: { items: [{ key: "m9", subject: "SUBJECT-m9" }] } });
  assert.deepEqual(await e.command("task", "run", "watch"), { ok: false, output: 'The run of "watch" ended: no list (operation inbox.list; account test mailbox; detail gave an item without "id").' });
  ce.answerRead = answer;
  e.inbox.items.push(mail("m1"), mail("m2"), mail("m3"));
  await e.command("task", "run", "watch");
  assert.deepEqual(await woken(e), [["m3", ["new"]]], "a list that could not be read changed nothing kept");
});

test("the check keeps ids and digests only, never what an item says", async (t) => {
  const e = await withCheck(t, { ...TASK, check: { ...TASK.check, wake: ["new", "changed", "matches"], watch: ["subject"], where: { field: "from", contains: "bank" } } });
  e.inbox.items.push(mail("m1"), mail("m2"));
  await e.command("task", "run", "watch");
  assert.equal((await e.command("task", "run", "watch")).output, 'The run of "watch" ended: nothing new.');
  await e.restart();
  const files = readdirSync(e.home, { recursive: true, encoding: "utf8" }).map((f) => path.join(e.home, f)).filter((f) => statSync(f).isFile());
  const stored = files.map((f) => readFileSync(f, "latin1")).join("\n");
  assert.equal(stored.includes("m2"), true, "the ids are kept");
  for (const content of ["SUBJECT-m1", "SUBJECT-m2", "anna@example.org"]) assert.equal(stored.includes(content), false, `${content} is kept`);
});

test("a check makes no model call: before an agent run, a first look and nothing new reach neither the vendor nor a VM", async (t) => {
  const e = await withCheck(t, { ...TASK, name: "agent", kind: "agent run", what: { prompt: "Summarise the new mail." } });
  const file = path.join(e.home, "credentials.json");
  writeFileSync(file, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", file)).ok, true);
  e.inbox.items.push(mail("m1"));
  assert.deepEqual(await e.command("task", "run", "agent"), { ok: true, output: 'The run of "agent" ended: first look (count 1).' });
  assert.deepEqual(await e.command("task", "run", "agent"), { ok: true, output: 'The run of "agent" ended: nothing new.' });
  assert.deepEqual(e.reads(), ["inbox.list", "inbox.list"]);
  assert.deepEqual(e.vendor.calls, []);
  assert.deepEqual(e.starter.runs, []);
  e.inbox.items.push(mail("m2"));
  assert.equal((await e.command("task", "run", "agent")).ok, true);
  assert.equal(e.starter.runs.length, 1);
});

function saveTask(e: { home: string }, task: object): string {
  const file = path.join(e.home, "task.json");
  writeFileSync(file, JSON.stringify(task));
  return file;
}

test("a removed task's check goes with it: the same task saved again takes a first look", async (t) => {
  const e = await withCheck(t);
  e.inbox.items.push(mail("m1"));
  await e.command("task", "run", "watch");
  assert.equal((await e.command("task", "remove", "watch")).ok, true);
  e.inbox.items.push(mail("m2"));
  assert.equal((await e.command("task", "add", saveTask(e, TASK))).ok, true);
  assert.deepEqual(await e.command("task", "run", "watch"), { ok: true, output: 'The run of "watch" ended: first look (count 2).' });
});

test("an edit that changes the check makes the next run a first look; one that keeps it does not", async (t) => {
  const e = await withCheck(t);
  e.inbox.items.push(mail("m1"));
  await e.command("task", "run", "watch");

  e.inbox.items.push(mail("m2"));
  assert.equal((await e.command("task", "edit", saveTask(e, { ...TASK, limits: { seconds: 300 } }))).ok, true);
  assert.deepEqual(await e.command("task", "run", "watch"), { ok: true, output: 'The run of "watch" is done. Its result: result "watch"' }, "the check as it was: m2 is new");

  const { check, ...without } = TASK;
  assert.equal((await e.command("task", "edit", saveTask(e, without))).ok, true);
  await e.command("task", "run", "watch");
  e.inbox.items.push(mail("m3"));
  assert.equal((await e.command("task", "edit", saveTask(e, TASK))).ok, true);
  assert.deepEqual(await e.command("task", "run", "watch"), { ok: true, output: 'The run of "watch" ended: first look (count 3).' }, "a check taken away and given back starts over");

  e.inbox.items.push(mail("m4"));
  assert.equal((await e.command("task", "edit", saveTask(e, { ...TASK, check: { ...check, wake: ["new", "changed"], watch: ["subject"] } }))).ok, true);
  assert.deepEqual(await e.command("task", "run", "watch"), { ok: true, output: 'The run of "watch" ended: first look (count 4).' });
});
