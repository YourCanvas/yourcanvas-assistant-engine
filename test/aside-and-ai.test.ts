import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { data, refused } from "./support/canvas.ts";
import { until } from "./support/engine.ts";
import { INBOX, list, object, withSteps } from "./support/steps.ts";
import { MAIL } from "./support/task.ts";

const count = (home: string, sql: string) => {
  const db = new DatabaseSync(path.join(home, "engine.db"));
  try {
    return db.prepare(sql).all() as Array<Record<string, any>>;
  } finally {
    db.close();
  }
};

const MAIL_TASK = { name: "mail", kind: "fixed run", accounts: [MAIL], when: "by hand", what: { steps: [{ id: "inbox", account: MAIL, operation: "inbox.list" }] } };
const ROW = { type: "text", role: "title", value: { $item: "subject", as: "text" } };
const ASIDE = { verb: "Archive", act: { account: MAIL, operation: "mail.archive", input: { id: { $item: "id" } } }, back: ["unread"] };
const ARCHIVE = { source: "webmail", id: "mail.archive", title: "Archive a mail", description: "Archives one mail.", effect: "action", digest: "digest-of-mail.archive", input: object({ id: { type: "string" } }, ["id"]), output: object({}), on: [MAIL] };

async function withAside(t: TestContext, archive: Record<string, unknown> = {}) {
  const e = await withSteps(t);
  const ce = e.connectionEngine;
  ce.operations.push({ ...structuredClone(ARCHIVE), ...archive });
  let items = structuredClone(INBOX);
  ce.answerRead = (call) => (call.operation === "inbox.list" ? { outcome: "verified", output: { items } } : { outcome: "verified", output: {} });
  assert.equal((await e.save(MAIL_TASK)).ok, true);
  const canvas = data(await e.call("canvas.add", { name: "Ochtend" })).canvas;
  const tile = data(await e.call("tile.add", { tile: { task: "mail", label: "Inbox", view: { type: "repeat", items: { $from: "inbox", path: "items" }, item: ROW }, aside: ASIDE } })).tile;
  data(await e.call("placement.add", { tile: tile.id, canvases: [canvas.id] }));
  await until(async () => data(await e.call("run.list", {})).runs.some((r: any) => r.outcome !== null), "the read at placing");
  const drawn = async () => data(await e.call("canvas.get", { id: canvas.id })).placements.find((p: any) => p.tile.id === tile.id).tile;
  const asks = () => ce.mcpCalls.filter((c) => c.tool === "ask_action");
  const run = async () => {
    const before = data(await e.call("run.list", {})).runs.length;
    data(await e.call("task.run", { name: "mail" }));
    await until(async () => data(await e.call("run.list", {})).runs.length > before, "the run");
  };
  return { ...e, tile, drawn, asks, run, setItems: (next: typeof items) => (items = next) };
}

test("a tile that sets items aside keys them without opening them, says its verb, and asks the action for one item as a run asks, with no run", async (t) => {
  const e = await withAside(t);
  const drawn = await e.drawn();
  assert.deepEqual(drawn.aside, { verb: "Archive" });
  assert.equal(drawn.view.items.length, 3);
  assert.match(drawn.view.items[0].key, /^[0-9a-f]{16}$/);
  assert.equal(drawn.view.items[0].opens, false, "keyed to be set aside, not to open");
  const runs = data(await e.call("run.list", {})).runs.length;

  const [first] = drawn.view.items;
  const asked = data(await e.call("tile.aside", { tile: e.tile.id, item: first.key }));
  assert.equal(asked.status, "pending");
  assert.deepEqual(e.asks().map((c) => [c.arguments.operation, c.arguments.input, c.arguments.first]), [["mail.archive", { id: "m1" }, undefined]]);
  const token = e.connectionEngine.tokens.at(-1)!;
  assert.deepEqual([token.accounts, token.endedWhy !== null], [[MAIL], true], "a token for that account alone, ended once it asked");
  assert.equal(data(await e.call("run.list", {})).runs.length, runs, "no run of the task");

  assert.equal((await e.drawn()).view.items[0].aside, "waiting");
  const action = e.connectionEngine.actions.find((a) => a.id === asked.action)!;
  action.status = "done";
  e.connectionEngine.emit("run finished", { kind: "action", action: asked.action, account: MAIL, operation: "mail.archive", outcome: "done" });
  await until(async () => (await e.drawn()).view.items.length === 2, "the item left out");
  assert.equal((await e.drawn()).view.total, 2);
  const opened = data(await e.call("tile.open", { tile: e.tile.id }));
  assert.equal(opened.view.items.length, 2, "and in the widget opened");

  await e.run();
  assert.equal((await e.drawn()).view.items.length, 2);
  e.setItems(INBOX.map((m) => (m.id === "m1" ? { ...m, unread: false } : m)));
  await e.run();
  assert.equal((await e.drawn()).view.items.length, 3, "changed: back");
  assert.deepEqual(count(e.home, "select key from asides"), [], "forgotten");
});

test("a set-aside the person denies, or one whose action failed, leaves the item as it was; Without asking runs at once, and one that sends out always asks first", async (t) => {
  const e = await withAside(t, { free: [MAIL] });
  const [first, second] = (await e.drawn()).view.items;
  const free = data(await e.call("tile.aside", { tile: e.tile.id, item: first.key }));
  assert.equal(free.status, "running", "Without asking: it runs on the person's grant");
  assert.equal((await e.drawn()).view.items[0].aside, "waiting");
  e.connectionEngine.actions.find((a) => a.id === free.action)!.status = "failed";
  e.connectionEngine.emit("run finished", { kind: "action", action: free.action, account: MAIL, operation: "mail.archive", outcome: "failed" });
  await until(async () => (await e.drawn()).view.items[0].aside === undefined, "the failed one back as it was");
  assert.equal((await e.drawn()).view.items.length, 3);

  (e.connectionEngine.operations.find((o: any) => o.id === "mail.archive") as any).sendsOut = true;
  const asked = data(await e.call("tile.aside", { tile: e.tile.id, item: second.key }));
  assert.equal(asked.status, "pending", "it sends out: it asks first, also on Without asking");
  assert.equal(e.asks().at(-1)!.arguments.first, true);
  e.connectionEngine.actions.find((a) => a.id === asked.action)!.status = "denied";
  e.connectionEngine.emit("action denied", { id: asked.action, account: MAIL, operation: "mail.archive" });
  await until(async () => (await e.drawn()).view.items[1].aside === undefined, "the denied one back at once");
});

test("a double set-aside of one item asks one action, also on Without asking; another item asks its own", async (t) => {
  const e = await withAside(t, { free: [MAIL] });
  const [first, second] = (await e.drawn()).view.items;
  const twice = await Promise.all([e.call("tile.aside", { tile: e.tile.id, item: first.key }), e.call("tile.aside", { tile: e.tile.id, item: first.key })]);
  const [one, two] = twice.map((r) => data(r));
  assert.equal(one.action, two.action, "the second click gets the first one's action back");
  assert.equal(e.connectionEngine.actions.length, 1, "it runs once");
  const keys = e.asks().map((c) => c.arguments.key);
  assert.ok(typeof keys[0] === "string" && keys[0] === keys[1], "both asks carry the same key");
  const other = data(await e.call("tile.aside", { tile: e.tile.id, item: second.key }));
  assert.notEqual(other.action, one.action);
  assert.notEqual(e.asks().at(-1)!.arguments.key, keys[0]);
  assert.equal(e.connectionEngine.actions.length, 2);

  await e.run();
  const again = data(await e.call("tile.aside", { tile: e.tile.id, item: first.key }));
  assert.equal(again.action, one.action, "read again while it still runs: the same action back");
  assert.equal(e.connectionEngine.actions.length, 2);
});

test("a set-aside on a standing grant done before its row is kept runs once when a second click comes meanwhile", async (t) => {
  const e = await withAside(t, { free: [MAIL] });
  const [first] = (await e.drawn()).view.items;
  const ce = e.connectionEngine;
  let answer!: () => void;
  ce.answerGate = new Promise((resolve) => (answer = resolve));
  const one = e.call("tile.aside", { tile: e.tile.id, item: first.key });
  await until(async () => ce.actions.length === 1, "the action made");
  ce.actions[0]!.status = "done";
  const two = e.call("tile.aside", { tile: e.tile.id, item: first.key });
  await new Promise((resolve) => setTimeout(resolve, 300));
  answer();
  const [a, b] = (await Promise.all([one, two])).map((r) => data(r));
  assert.equal(b.action, a.action, "the second click gets the first one's action back");
  assert.equal(ce.actions.length, 1, "it runs once");
});

test("a set-aside done gives its action back while the item is kept; once the item left and came back as it was, it asks anew", async (t) => {
  const e = await withAside(t);
  const [first] = (await e.drawn()).view.items;
  const asked = data(await e.call("tile.aside", { tile: e.tile.id, item: first.key }));
  e.connectionEngine.actions.find((a) => a.id === asked.action)!.status = "done";
  e.connectionEngine.emit("run finished", { kind: "action", action: asked.action, account: MAIL, operation: "mail.archive", outcome: "done" });
  await until(async () => (await e.drawn()).view.items.length === 2, "the item left out");
  assert.equal(data(await e.call("tile.aside", { tile: e.tile.id, item: first.key })).action, asked.action, "a click from a view not yet drawn again: the same action");
  assert.equal(e.connectionEngine.actions.length, 1);

  e.setItems(INBOX.filter((m) => m.id !== "m1"));
  await e.run();
  e.setItems(INBOX);
  await e.run();
  assert.equal((await e.drawn()).view.items.length, 3, "back as it was");
  const anew = data(await e.call("tile.aside", { tile: e.tile.id, item: first.key }));
  assert.notEqual(anew.action, asked.action, "a new action, not the old done one");
  assert.equal(anew.status, "pending");
  assert.equal(e.connectionEngine.actions.length, 2);
  assert.equal(data(await e.call("tile.aside", { tile: e.tile.id, item: first.key })).action, anew.action, "and a double click of that one asks no third");
});

test("tile.aside is refused for a tile that sets nothing aside, an item no longer there, and an action switched off", async (t) => {
  const e = await withAside(t, { on: [] });
  const [first] = (await e.drawn()).view.items;
  assert.deepEqual(refused(await e.call("tile.aside", { tile: e.tile.id, item: first.key })), { kind: "refused", code: "action off" });
  assert.deepEqual(refused(await e.call("tile.aside", { tile: e.tile.id, item: "0123456789abcdef" })), { kind: "refused", code: "item gone" });
  const plain = data(await e.call("tile.add", { tile: { task: "mail", view: { type: "repeat", items: { $from: "inbox", path: "items" }, item: ROW } } })).tile;
  assert.deepEqual(refused(await e.call("tile.aside", { tile: plain.id, item: first.key })), { kind: "refused", code: "sets no item aside" });
  assert.equal(e.asks().length, 0);
});

const AI = { id: "id", watch: ["unread"], prompt: "Label each mail by what it asks of me.", gives: { label: ["Reply", "FYI"] } };
const TRIAGE = {
  name: "triage", kind: "fixed run", accounts: [MAIL], when: "by hand",
  what: { steps: [{ id: "inbox", account: MAIL, operation: "inbox.list" }, { id: "labelled", list: { from: [{ $from: "inbox", items: "items" }], limit: 10, ai: AI } }] },
};

async function withTriage(t: TestContext) {
  const e = await withSteps(t);
  let items = structuredClone(INBOX);
  e.connectionEngine.answerRead = (call) => (call.operation === "inbox.list" ? { outcome: "verified", output: { items } } : { outcome: "verified", output: {} });
  const credentials = path.join(e.home, "credentials.json");
  writeFileSync(credentials, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", credentials)).ok, true);
  assert.equal((await e.save(TRIAGE)).ok, true);
  const labels = async () => (await e.result("triage")).json.steps.labelled.items.map((m: any) => [m.id, m.ai]);
  return { ...e, labels, setItems: (next: typeof items) => (items = next) };
}

test("an AI step asks the assistant only about the items it has not seen, keeps what it gave, and a run with nothing new starts no harness", async (t) => {
  const e = await withTriage(t);
  e.vendor.claudeReply = () => JSON.stringify({ m1: "Reply", m2: "FYI", m3: "Maybe" });
  e.starter.script = [{ turn: "Answer." }];
  assert.equal((await e.command("task", "run", "triage")).ok, true);
  assert.deepEqual(await e.labels(), [["m1", "Reply"], ["m2", "FYI"], ["m3", null]], "a value it does not give is null");
  assert.equal(e.starter.runs.length, 1);
  const prompt = e.starter.runs[0]!.run.stdin ?? "";
  assert.match(prompt, /^Label each mail by what it asks of me\.\n/);
  assert.match(prompt, /exactly one of "Reply", "FYI"/);
  assert.match(prompt, /SUBJECT-bank/);

  assert.equal((await e.command("task", "run", "triage")).ok, true);
  assert.equal(e.starter.runs.length, 1, "no turn when nothing is new");
  assert.deepEqual(await e.labels(), [["m1", "Reply"], ["m2", "FYI"], ["m3", null]]);

  e.setItems([...INBOX.map((m) => (m.id === "m2" ? { ...m, unread: true } : m)), { id: "m4", from: "x@example.org", subject: "SUBJECT-new", unread: true }]);
  e.vendor.claudeReply = () => "```json\n" + JSON.stringify({ m2: "Reply", m4: "FYI" }) + "\n```";
  e.starter.script = [{ turn: "Answer." }];
  assert.equal((await e.command("task", "run", "triage")).ok, true);
  assert.equal(e.starter.runs.length, 2);
  const asked = e.starter.runs[1]!.run.stdin ?? "";
  assert.match(asked, /"m2"/);
  assert.match(asked, /"m4"/);
  assert.doesNotMatch(asked, /"m1"|"m3"/);
  assert.deepEqual(await e.labels(), [["m1", "Reply"], ["m2", "Reply"], ["m3", null], ["m4", "FYI"]]);

  e.setItems([...INBOX, { id: "m5", from: "y@example.org", subject: "SUBJECT-five", unread: true }]);
  e.vendor.claudeReply = () => "I would label the first one Reply.";
  e.starter.script = [{ turn: "Answer." }];
  const failed = await e.command("task", "run", "triage");
  assert.match(failed.output, /no JSON object/);
  assert.deepEqual(count(e.home, "select id from ai_items where task = 'triage' order by id").map((r) => r.id), ["m1", "m2", "m3", "m4"]);
});

test("task.list says a fixed run with an AI step uses AI", async (t) => {
  const e = await withTriage(t);
  const listed = data(await e.call("task.list")).tasks.find((x: any) => x.name === "triage");
  assert.equal(listed.ai, true);
  assert.equal(listed.kind, "fixed run");
  assert.equal(data(await e.call("task.list")).tasks.length, 1);
});

test("an item of a page read further, set aside and done, is left out of that page too (review S4)", async (t) => {
  const e = await withAside(t);
  const mailbox = Array.from({ length: 5 }, (_, i) => ({ id: `m${i}`, from: "x@example.org", subject: `SUBJECT-${i}`, unread: true }));
  (e.connectionEngine.operations.find((o: any) => o.id === "inbox.list") as any).pages = { input: "limit", most: 10, step: 2 };
  (e.connectionEngine.operations.find((o: any) => o.id === "inbox.list") as any).input = object({ limit: { type: "integer" } });
  e.connectionEngine.answerRead = (call) => {
    const limit = (call.input as { limit?: number }).limit ?? 2;
    return call.operation === "inbox.list" ? { outcome: "verified", output: { items: mailbox.slice(0, limit) }, end: limit >= mailbox.length } : { outcome: "verified", output: {} };
  };
  await e.run();
  const read = data(await e.call("tile.open", { tile: e.tile.id, limit: 4 }));
  const later = read.view.items[3].key;
  const asked = data(await e.call("tile.aside", { tile: e.tile.id, item: later }));
  e.connectionEngine.actions.find((a) => a.id === asked.action)!.status = "done";
  e.connectionEngine.emit("run finished", { kind: "action", action: asked.action, account: MAIL, operation: "mail.archive", outcome: "done" });
  await until(async () => data(await e.call("tile.open", { tile: e.tile.id, limit: 4 })).view.items.length === 3, "the later item left out");
  assert.ok(!data(await e.call("tile.open", { tile: e.tile.id, limit: 4 })).view.items.some((i: any) => i.key === later));
});

test("a tile given another set-aside forgets what the old one set aside (review S6)", async (t) => {
  const e = await withAside(t);
  const [first] = (await e.drawn()).view.items;
  data(await e.call("tile.aside", { tile: e.tile.id, item: first.key }));
  assert.equal(count(e.home, "select key from asides").length, 1);
  const tile = data(await e.call("tile.list", {})).tiles.find((x: any) => x.id === e.tile.id);
  const { id: _id, canvases: _c, origin: _o, ...given } = tile;
  data(await e.call("tile.edit", { id: e.tile.id, tile: { ...given, aside: { ...ASIDE, verb: "Save" } } }));
  assert.deepEqual(count(e.home, "select key from asides"), []);
});

test("an AI step at its harness's day limit of one: the run that asks has its result, with one turn in the queue (review S2)", async (t) => {
  const e = await withSteps(t);
  e.connectionEngine.answerRead = (call) => (call.operation === "inbox.list" ? { outcome: "verified", output: { items: INBOX } } : { outcome: "verified", output: {} });
  const credentials = path.join(e.home, "credentials.json");
  writeFileSync(credentials, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", credentials)).ok, true);
  assert.equal((await e.save({ ...TRIAGE, limits: { harnessRunsPerDay: 1 } })).ok, true);
  e.vendor.claudeReply = () => JSON.stringify({ m1: "Reply", m2: "FYI", m3: "FYI" });
  e.starter.script = [{ turn: "Answer." }];
  assert.equal((await e.command("task", "run", "triage")).ok, true);
  assert.deepEqual((await e.result("triage")).json.steps.labelled.items.map((m: any) => m.ai), ["Reply", "FYI", "FYI"]);
});

test("an AI step stopped at its harness's limit is owed, and held until the limit is back: no run again at once (review S1)", async (t) => {
  const e = await withTriage(t);
  const back = e.clock.now() + 2 * 3_600_000;
  e.vendor.limited["claude code"] = { resetsAt: back };
  e.starter.script = [{ turn: "Answer." }];
  const first = await e.command("task", "run", "triage");
  assert.match(first.output, /waiting for limit/);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(data(await e.call("run.list", {})).runs.length, 1, "held, not run again and again");
  delete e.vendor.limited["claude code"];
  e.vendor.claudeReply = () => JSON.stringify({ m1: "Reply", m2: "FYI", m3: "FYI" });
  e.starter.script = [{ turn: "Answer." }];
  e.clock.advance(back - e.clock.now() + 1000);
  await until(async () => data(await e.call("run.list", {})).runs.some((r: any) => r.id !== 1 && r.outcome?.kind === "done"), "the owed run once the limit is back");
  assert.equal(data(await e.call("run.list", {})).runs.length, 2);
});
