import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { data, refused } from "./support/canvas.ts";
import { until } from "./support/engine.ts";
import { INBOX, list, object, withSteps } from "./support/steps.ts";
import { MAIL, read, REDDIT } from "./support/task.ts";

const MAIL_TASK = { name: "mail", kind: "fixed run", accounts: [MAIL], when: "by hand", what: { steps: [{ id: "inbox", account: MAIL, operation: "inbox.list" }] } };
const OPENS = {
  task: "mail", label: "Inbox",
  view: { type: "repeat", items: { $from: "inbox", path: "items" }, item: { type: "text", role: "title", value: { $item: "subject", as: "text" }, tap: "open" } },
  detail: {
    open: {
      read: { account: MAIL, operation: "mail.open", input: { id: { $item: "id" } } },
      view: { type: "col", children: [{ type: "text", role: "head", value: { $item: "subject", as: "text" } }, { type: "text", role: "body", value: { $open: "body", as: "text" } }] },
    },
  },
};

async function withInbox(t: Parameters<typeof withSteps>[0], items = INBOX) {
  const e = await withSteps(t);
  const ce = e.connectionEngine;
  const answer = ce.answerRead;
  ce.answerRead = (call) => (call.operation === "inbox.list" ? { outcome: "verified", output: { items } } : answer(call));
  assert.equal((await e.save(MAIL_TASK)).ok, true);
  const canvas = data(await e.call("canvas.add", { name: "Ochtend" })).canvas;
  const tile = data(await e.call("tile.add", { tile: OPENS })).tile;
  data(await e.call("placement.add", { tile: tile.id, canvases: [canvas.id] }));
  await until(async () => data(await e.call("run.list", {})).runs.some((r: any) => r.outcome !== null), "the read at placing");
  const drawn = async () => data(await e.call("canvas.get", { id: canvas.id })).placements.find((p: any) => p.tile.id === tile.id).tile;
  const opens = () => e.reads().filter(([operation]) => operation === "mail.open");
  return { ...e, canvas, tile, drawn, opens };
}

test("a widget is drawn as its view resolved: a list without a limit carries 50 items and how many there were, each keyed when an item opens with a read", async (t) => {
  const many = Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, from: "x@example.org", subject: `SUBJECT-${i}`, unread: true }));
  const e = await withInbox(t, many);
  const tile = await e.drawn();
  assert.equal(tile.hasDetail, true);
  assert.equal(tile.label, "Inbox");
  assert.equal(tile.view.type, "repeat");
  assert.deepEqual([tile.view.items.length, tile.view.total], [50, 60]);
  assert.deepEqual(tile.view.items[0].block, { type: "text", tap: "open", role: "title", parts: [{ value: { as: "text", value: "SUBJECT-0" } }] });
  assert.match(tile.view.items[0].key, /^[0-9a-f]{16}$/);
  assert.equal(new Set(tile.view.items.map((i: any) => i.key)).size, 50, "each item its own key");

  const figure = data(await e.call("tile.add", { tile: { task: "mail", view: { type: "text", role: "figure", value: { count: { $from: "inbox", path: "items" } } } } })).tile;
  data(await e.call("placement.add", { tile: figure.id, canvases: [e.canvas.id] }));
  const drawn = data(await e.call("canvas.get", { id: e.canvas.id })).placements.find((p: any) => p.tile.id === figure.id).tile;
  assert.deepEqual([drawn.hasDetail, drawn.view.parts], [false, [{ value: { as: "number", value: 60 } }]]);
});

test("tile.open: the widget opened warms the browser its task reads with, and one item read now with a person's token for the one account it reads; the read only reads, and its answer is the item's view", async (t) => {
  const e = await withInbox(t);
  const whole = data(await e.call("tile.open", { tile: e.tile.id }));
  assert.deepEqual([whole.view.type, whole.view.items.length, whole.at], ["repeat", 3, undefined]);
  await until(() => e.connectionEngine.warms.length > 0, "the warm");
  assert.deepEqual(e.connectionEngine.warms, [{ account: MAIL, operation: "inbox.list", input: {} }], "the page its list read starts from, once for the account");
  const [, second] = (await e.drawn()).view.items;

  const tokens = e.connectionEngine.tokens.length;
  const opened = data(await e.call("tile.open", { tile: e.tile.id, item: second.key }));
  assert.deepEqual(opened.view.children.map((c: any) => c.parts), [[{ value: { as: "text", value: "SUBJECT-oma" } }], [{ value: { as: "text", value: "CONTENT-body of m2" } }]]);
  assert.equal(opened.at, e.clock.now());
  assert.deepEqual(e.opens(), [["mail.open", { id: "m2" }]]);
  const token = e.connectionEngine.tokens.at(-1)!;
  assert.equal(e.connectionEngine.tokens.length, tokens + 1);
  assert.deepEqual([token.kind, token.accounts, token.endedWhy !== null, token.person], ["run", [MAIL], true, true], "its own token, a person's, for the mailbox only, ended after the read");
  assert.equal(e.connectionEngine.warms.length, 1, "opening an item warms nothing more");

  assert.deepEqual(refused(await e.call("tile.open", { tile: e.tile.id, item: "0123456789abcdef" })), { kind: "refused", code: "item gone" });
  const plain = data(await e.call("tile.add", { tile: { task: "mail", view: OPENS.view } })).tile;
  assert.deepEqual(refused(await e.call("tile.open", { tile: plain.id, item: second.key })), { kind: "refused", code: "opens no item" });
  assert.equal(refused(await e.call("tile.open", { tile: 999 })).kind, "not found");
});

test("a refresh the person taps (task.run) reads on a person's token, so it skips the time between reads; a run the engine starts does not (owner, 9 December 2026)", async (t) => {
  const e = await withInbox(t);
  assert.ok(e.connectionEngine.tokens.length > 0 && e.connectionEngine.tokens.every((token) => !token.person), "the run at placing is the engine's");
  const tokens = e.connectionEngine.tokens.length;
  data(await e.call("task.run", { name: "mail" }));
  const tapped = e.connectionEngine.tokens.slice(tokens);
  assert.deepEqual(tapped.map((token) => [token.accounts, token.person]), [[[MAIL], true]]);
});

test("an item opened again within ten minutes is not read again: what its read gave is kept sealed on disk, also across a run while its row is the same; ten minutes, a changed row and a stop forget it", async (t) => {
  const e = await withInbox(t);
  const [first] = (await e.drawn()).view.items;
  const open = async () => data(await e.call("tile.open", { tile: e.tile.id, item: first.key }));
  const at = (await open()).at;
  e.clock.advance(5 * 60_000);
  assert.equal((await open()).at, at, "kept");
  assert.equal(e.opens().length, 1);
  const folder = path.join(e.home, "opened");
  const files = readdirSync(folder);
  assert.equal(files.length, 1);
  assert.doesNotMatch(readFileSync(path.join(folder, files[0]!), "utf8"), /bank@example\.org|body of/, "sealed");

  e.clock.advance(5 * 60_000);
  assert.notEqual((await open()).at, at, "ten minutes on, read again");
  assert.equal(e.opens().length, 2);

  data(await e.call("task.run", { name: "mail" }));
  await open();
  assert.equal(e.opens().length, 2, "a new run with the item's row the same keeps it");

  const ce = e.connectionEngine;
  const answer = ce.answerRead;
  ce.answerRead = (call) => (call.operation === "inbox.list" ? { outcome: "verified", output: { items: INBOX.map((m) => (m.id === "m1" ? { ...m, unread: false } : m)) } } : answer(call));
  data(await e.call("task.run", { name: "mail" }));
  const [changed] = (await e.drawn()).view.items;
  await data(await e.call("tile.open", { tile: e.tile.id, item: changed.key }));
  assert.equal(e.opens().length, 3, "its row changed: read again");
  ce.answerRead = answer;

  await e.stop();
  assert.equal(existsSync(folder), false, "nothing kept after a stop");
  await e.start();
  await e.listed();
  await open();
  assert.equal(e.opens().length, 4);
});

test("an item opens only with a read of the account its list came from, as the task is now: a task changed to take the list from another account opens none", async (t) => {
  const e = await withInbox(t);
  const [first] = (await e.drawn()).view.items;
  const moved = { ...MAIL_TASK, accounts: [MAIL, REDDIT], what: { steps: [{ id: "inbox", account: REDDIT, operation: "feed.list", input: { subreddit: "nederland" } }] } };
  const file = path.join(e.home, "moved.json");
  writeFileSync(file, JSON.stringify(moved));
  assert.equal(refused(await e.call("task.edit", { task: moved })).code, "widget would not fit");
  assert.ok(e.operatorLog.some((l) => /^task\.edit of "mail" refused: widget \d+: detail\.open\.read reads /.test(l)), "where, in the operator log");
  const ops = e.connectionEngine.operations;
  const [opening] = ops.splice(ops.findIndex((o) => (o as { id: string }).id === "mail.open"), 1);
  assert.equal((await e.command("task", "edit", file)).ok, true);
  ops.push(opening!);
  assert.deepEqual(refused(await e.call("tile.open", { tile: e.tile.id, item: first.key })), { kind: "refused", code: "opens no item" });
  assert.deepEqual(e.opens(), [], "nothing of one account went to a read of another");

  e.connectionEngine.operations.push({ ...read("reddit", "inbox.list", [REDDIT]), title: "List inbox", output: object({ items: list({ id: { type: "string" }, from: { type: "string" }, subject: { type: "string" }, unread: { type: "boolean" } }) }) });
  writeFileSync(file, JSON.stringify({ ...moved, what: { steps: [{ id: "inbox", account: REDDIT, operation: "inbox.list" }] } }));
  assert.equal((await e.command("task", "edit", file)).ok, true);
  assert.equal(data(await e.call("task.run", { name: "mail" })).ok, true);
  writeFileSync(file, JSON.stringify(MAIL_TASK));
  assert.equal((await e.command("task", "edit", file)).ok, true);
  assert.deepEqual(refused(await e.call("tile.open", { tile: e.tile.id, item: first.key })), { kind: "refused", code: "opens no item" });
  assert.deepEqual(e.opens(), []);
  assert.equal(data(await e.call("task.run", { name: "mail" })).ok, true);
  assert.equal((await e.call("tile.open", { tile: e.tile.id, item: first.key })).ok, true);
});

test("an item's read that does not go well is refused with its outcome: the read switched off, signed out, a check that waits; a newer open of the same widget replaces one that waits", async (t) => {
  const e = await withInbox(t);
  const [first, second] = (await e.drawn()).view.items;
  const ce = e.connectionEngine;
  const answer = ce.answerRead;
  const open = async (key: string) => e.call("tile.open", { tile: e.tile.id, item: key });

  ce.answerRead = (call) => (call.operation === "mail.open" ? { outcome: "failed", reason: "signed-out" } : answer(call));
  assert.deepEqual(refused(await open(first.key)), { kind: "refused", code: "open failed", outcome: { kind: "signed out", account: "test mailbox" } });
  ce.answerRead = (call) => (call.operation === "mail.open" ? { outcome: "failed", reason: "challenge" } : answer(call));
  assert.deepEqual(refused(await open(first.key)).outcome, { kind: "site check", account: "test mailbox" });
  ce.answerRead = answer;
  const op = ce.operations.find((o: any) => o.id === "mail.open") as { on?: string[] };
  const on = op.on;
  op.on = [];
  const off = refused(await open(first.key));
  assert.equal(off.code, "open failed");
  assert.equal(off.outcome.kind, "connection engine refused");
  assert.match(off.outcome.detail, /switched off/);
  op.on = on;

  let release: () => void = () => {};
  const held = new Promise<void>((done) => (release = done));
  ce.answerRead = async (call) => {
    if (call.operation === "mail.open" && call.input.id === "m1") await held;
    return answer(call);
  };
  const waiting = open(first.key);
  await until(() => e.opens().some(([, input]) => (input as any).id === "m1"), "the first read");
  const middle = open(first.key);
  const newer = await open(second.key);
  release();
  for (const replaced of [waiting, middle]) assert.deepEqual(refused(await replaced), { kind: "refused", code: "open failed", outcome: { kind: "cancelled" } });
  assert.equal(newer.ok, true);
  assert.deepEqual((newer as any).data.view.children[1].parts, [{ value: { as: "text", value: "CONTENT-body of m2" } }]);
});

const MAILBOX = Array.from({ length: 137 }, (_, i) => ({ id: `m${i}`, from: "x@example.org", subject: `SUBJECT-${i}`, unread: i % 7 === 0 }));
async function withPagingInbox(t: Parameters<typeof withSteps>[0]) {
  const e = await withSteps(t);
  const ce = e.connectionEngine;
  (ce.operations.find((o: any) => o.id === "inbox.list") as any).pages = { input: "limit", most: 500, step: 50 };
  const answer = ce.answerRead;
  ce.answerRead = (call) => {
    if (call.operation !== "inbox.list") return answer(call);
    const limit = (call.input as { limit?: number }).limit ?? 50;
    return { outcome: "verified", output: { items: MAILBOX.slice(0, limit) }, end: limit >= MAILBOX.length || MAILBOX.length < limit };
  };
  assert.equal((await e.save(MAIL_TASK)).ok, true);
  const canvas = data(await e.call("canvas.add", { name: "Ochtend" })).canvas;
  const tile = data(await e.call("tile.add", { tile: OPENS })).tile;
  data(await e.call("placement.add", { tile: tile.id, canvases: [canvas.id] }));
  await until(async () => data(await e.call("run.list", {})).runs.some((r: any) => r.outcome !== null), "the read at placing");
  const lists = () => e.reads().filter(([operation]) => operation === "inbox.list").map(([, input]) => input);
  const opens = () => e.reads().filter(([operation]) => operation === "mail.open");
  return { ...e, canvas, tile, lists, opens };
}

test("a widget opened reads its list further when its read pages: the same read with a larger limit, now, without running the task; up to the end the site says, and an item of a later page opens (W-PAGE)", async (t) => {
  const e = await withPagingInbox(t);
  const runs = data(await e.call("run.list", {})).runs.length;
  const first = data(await e.call("tile.open", { tile: e.tile.id }));
  assert.deepEqual([first.view.items.length, first.pages], [50, { shown: 50, most: 500, next: 100 }], "the task's own read, its first page");

  const tokens = e.connectionEngine.tokens.length;
  const second = data(await e.call("tile.open", { tile: e.tile.id, limit: 100 }));
  assert.deepEqual([second.view.items.length, second.pages, second.at], [100, { shown: 100, most: 500, next: 150 }, e.clock.now()]);
  assert.deepEqual(e.lists().at(-1), { limit: 100 }, "the same read, with more rows");
  const token = e.connectionEngine.tokens.at(-1)!;
  assert.deepEqual([e.connectionEngine.tokens.length, token.kind, token.accounts, token.endedWhy !== null], [tokens + 1, "run", [MAIL], true], "its own token, for the mailbox only, ended after the read");
  assert.equal(data(await e.call("run.list", {})).runs.length, runs, "no run of the task");
  assert.ok(second.view.items.every((i: any) => /^[0-9a-f]{16}$/.test(i.key)), "every item keyed, past 50 too");

  const third = data(await e.call("tile.open", { tile: e.tile.id, limit: 150 }));
  assert.deepEqual([third.view.items.length, third.pages], [137, { shown: 137, most: 500 }], "the end: no next");

  const far = third.view.items[120];
  const opened = data(await e.call("tile.open", { tile: e.tile.id, item: far.key }));
  assert.deepEqual(opened.view.children[1].parts, [{ value: { as: "text", value: "CONTENT-body of m120" } }]);
  assert.deepEqual(e.opens().at(-1), ["mail.open", { id: "m120" }]);
  const drawn = data(await e.call("canvas.get", { id: e.canvas.id })).placements.find((p: any) => p.tile.id === e.tile.id).tile;
  assert.deepEqual([drawn.view.items.length, drawn.view.total], [50, 50]);

  const reads = e.lists().length;
  assert.deepEqual(data(await e.call("tile.open", { tile: e.tile.id, limit: 150 })).pages, { shown: 137, most: 500 });
  assert.equal(e.lists().length, reads, "kept");
  assert.equal(data(await e.call("task.run", { name: "mail" })).ok, true);
  assert.deepEqual(refused(await e.call("tile.open", { tile: e.tile.id, item: far.key })), { kind: "refused", code: "item gone" });
  assert.deepEqual(data(await e.call("tile.open", { tile: e.tile.id })).pages, { shown: 50, most: 500, next: 100 }, "back to its own first page");
  assert.deepEqual(refused(await e.call("tile.open", { tile: e.tile.id, item: far.key, limit: 100 })), { kind: "refused", code: "opens no more" });
});

test("a list that pages and opens nothing is keyed by its read's key, first page and further, and none of its items opens", async (t) => {
  const e = await withPagingInbox(t);
  (e.connectionEngine.operations.find((o: any) => o.id === "inbox.list") as any).pages = { input: "limit", most: 500, step: 50, key: "id" };
  const plain = data(await e.call("tile.add", { tile: { task: "mail", label: "Inbox", view: { type: "repeat", items: { $from: "inbox", path: "items" }, item: { type: "text", role: "title", value: { $item: "subject", as: "text" } } } } })).tile;
  const first = data(await e.call("tile.open", { tile: plain.id }));
  assert.ok(first.view.items.every((i: any) => /^[0-9a-f]{16}$/.test(i.key) && i.opens === false), "keyed, opening nothing");
  const further = data(await e.call("tile.open", { tile: plain.id, limit: 100 }));
  assert.equal(further.view.items.length, 100);
  assert.deepEqual(further.view.items.slice(0, 50).map((i: any) => i.key), first.view.items.map((i: any) => i.key), "the rows shown keep their keys");
});

test("a list read further goes on from the last page's cursor, and a new run of its task starts from the top again", async (t) => {
  const e = await withPagingInbox(t);
  const ce = e.connectionEngine;
  const cursors: Array<string | undefined> = [];
  ce.answerRead = (call) => {
    if (call.operation !== "inbox.list") return { outcome: "verified", output: {} };
    cursors.push(call.cursor);
    const limit = (call.input as { limit: number }).limit;
    return { outcome: "verified", output: { items: MAILBOX.slice(0, limit) }, end: false, cursor: `c-${limit}` };
  };
  data(await e.call("tile.open", { tile: e.tile.id }));
  data(await e.call("tile.open", { tile: e.tile.id, limit: 100 }));
  data(await e.call("tile.open", { tile: e.tile.id, limit: 150 }));
  assert.deepEqual(cursors, [undefined, "c-100"], "the first page further from the top, the next from where it stopped");
  data(await e.call("tile.open", { tile: e.tile.id, limit: 100 }));
  data(await e.call("tile.open", { tile: e.tile.id, limit: 200 }));
  assert.deepEqual(cursors.at(-1), "c-150", "a page kept from before keeps the cursor the next page goes on from");
  assert.equal(data(await e.call("task.run", { name: "mail" })).ok, true);
  await until(async () => data(await e.call("run.list", {})).runs.every((r: any) => r.outcome !== null), "the run to end");
  data(await e.call("tile.open", { tile: e.tile.id, limit: 100 }));
  assert.deepEqual(cursors.slice(-2), [undefined, undefined], "the run's own read, and the first page further after it, from the top");
});

test("the task's own first page says the end as its read said it: cut short by its time offers more, exactly the last mail offers none (W-PAGE)", async (t) => {
  const e = await withPagingInbox(t);
  const ce = e.connectionEngine;
  const answer = ce.answerRead;
  ce.answerRead = (call) => (call.operation === "inbox.list" ? { outcome: "verified", output: { items: MAILBOX.slice(0, 30) }, end: false } : answer(call));
  assert.equal(data(await e.call("task.run", { name: "mail" })).ok, true);
  await until(async () => data(await e.call("run.list", {})).runs.every((r: any) => r.outcome !== null), "the run to end");
  assert.deepEqual(data(await e.call("tile.open", { tile: e.tile.id })).pages, { shown: 30, most: 500, next: 80 });
  ce.answerRead = (call) => (call.operation === "inbox.list" ? { outcome: "verified", output: { items: MAILBOX.slice(0, 50) }, end: true } : answer(call));
  assert.equal(data(await e.call("task.run", { name: "mail" })).ok, true);
  await until(async () => data(await e.call("run.list", {})).runs.every((r: any) => r.outcome !== null), "the run to end");
  assert.deepEqual(data(await e.call("tile.open", { tile: e.tile.id })).pages, { shown: 50, most: 500 });
});

test("only a list straight from one read that pages reads further; a read that is cut short offers more, one that fails is refused with its outcome, and paging and opening a mail never end each other (W-PAGE)", async (t) => {
  const e = await withPagingInbox(t);
  const ce = e.connectionEngine;
  const answer = ce.answerRead;
  ce.answerRead = (call) => (call.operation === "inbox.list" ? { outcome: "verified", output: { items: MAILBOX.slice(0, 80) }, end: false } : answer(call));
  assert.deepEqual(data(await e.call("tile.open", { tile: e.tile.id, limit: 100 })).pages, { shown: 80, most: 500, next: 130 });
  const cut = e.lists().length;
  data(await e.call("tile.open", { tile: e.tile.id, limit: 100 }));
  assert.equal(e.lists().length, cut + 1);
  ce.answerRead = (call) => (call.operation === "inbox.list" ? { outcome: "failed", reason: "signed-out" } : answer(call));
  assert.deepEqual(refused(await e.call("tile.open", { tile: e.tile.id, limit: 120 })), { kind: "refused", code: "open failed", outcome: { kind: "signed out", account: "test mailbox" } });

  let release: () => void = () => {};
  const held = new Promise<void>((done) => (release = done));
  ce.answerRead = async (call) => (call.operation === "inbox.list" && (await held), answer(call));
  const paging = e.call("tile.open", { tile: e.tile.id, limit: 200 });
  await until(() => e.lists().some((input: any) => input.limit === 200), "the page's read");
  const [mail] = data(await e.call("tile.open", { tile: e.tile.id })).view.items;
  const opened = await e.call("tile.open", { tile: e.tile.id, item: mail.key });
  release();
  assert.equal(opened.ok, true);
  assert.equal((await paging).ok, true);
  ce.answerRead = answer;

  let go: () => void = () => {};
  const gate = new Promise<void>((done) => (go = done));
  ce.answerRead = async (call) => (call.operation === "inbox.list" && (call.input as any).limit === 300 && (await gate), answer(call));
  const late = e.call("tile.open", { tile: e.tile.id, limit: 300 });
  await until(() => e.lists().some((input: any) => input.limit === 300), "the page's read");
  assert.equal(data(await e.call("task.run", { name: "mail" })).ok, true);
  go();
  assert.deepEqual(refused(await late), { kind: "refused", code: "opens no more" });
  ce.answerRead = answer;

  writeFileSync(path.join(e.home, "more.json"), JSON.stringify({ ...MAIL_TASK, what: { steps: [{ id: "inbox", account: MAIL, operation: "inbox.list", input: { limit: 120 } }] } }));
  assert.equal((await e.command("task", "edit", path.join(e.home, "more.json"))).ok, true);
  assert.equal(data(await e.call("task.run", { name: "mail" })).ok, true);
  const wide = data(await e.call("tile.open", { tile: e.tile.id }));
  assert.deepEqual([wide.view.items.length, wide.pages], [120, { shown: 120, most: 500, next: 170 }]);
  writeFileSync(path.join(e.home, "more.json"), JSON.stringify(MAIL_TASK));
  assert.equal((await e.command("task", "edit", path.join(e.home, "more.json"))).ok, true);
  assert.equal(data(await e.call("task.run", { name: "mail" })).ok, true);

  delete (ce.operations.find((o: any) => o.id === "inbox.list") as any).pages;
  assert.equal(data(await e.call("tile.open", { tile: e.tile.id })).pages, undefined);
  assert.deepEqual(refused(await e.call("tile.open", { tile: e.tile.id, limit: 100 })), { kind: "refused", code: "opens no more" });
  (ce.operations.find((o: any) => o.id === "inbox.list") as any).pages = { input: "limit", most: 500, step: 50 };
  const merged = { ...MAIL_TASK, name: "merged", what: { steps: [{ id: "inbox", account: MAIL, operation: "inbox.list" }, { id: "all", list: { from: [{ $from: "inbox", items: "items" }], limit: 50 } }] } };
  const saved = await e.save(merged);
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const tile = data(await e.call("tile.add", { tile: { ...OPENS, task: "merged", view: { ...OPENS.view, items: { $from: "all", path: "items" } } } })).tile;
  assert.equal(data(await e.call("task.run", { name: "merged" })).ok, true);
  assert.equal(data(await e.call("tile.open", { tile: tile.id })).pages, undefined);
});

test("a page read while a run of its task starts and ends after it is refused instead of showing unopenable rows (W-PAGE)", async (t) => {
  const e = await withPagingInbox(t);
  const ce = e.connectionEngine;
  const answer = ce.answerRead;
  let goPage!: () => void;
  const pageGate = new Promise<void>((done) => (goPage = done));
  let goRun!: () => void;
  const runGate = new Promise<void>((done) => (goRun = done));
  let runHit!: () => void;
  const runStarted = new Promise<void>((done) => (runHit = done));
  ce.answerRead = async (call) => {
    if (call.operation === "inbox.list" && (call.input as any).limit === 250) {
      await pageGate;
      return answer(call);
    }
    if (call.operation === "inbox.list" && (call.input as any).limit === undefined) {
      runHit();
      await runGate;
      return answer(call);
    }
    return answer(call);
  };
  const paging = e.call("tile.open", { tile: e.tile.id, limit: 250 });
  const running = (async () => {
    await until(() => e.lists().some((input: any) => input.limit === 250), "the page read started");
    return e.call("task.run", { name: "mail" });
  })();
  try {
    await runStarted;
    goPage();
    assert.deepEqual(refused(await paging), { kind: "refused", code: "opens no more" });
    assert.deepEqual(refused(await e.call("tile.open", { tile: e.tile.id, limit: 100 })), { kind: "refused", code: "opens no more" }, "also while the run is already going");
  } finally {
    goPage();
    goRun();
  }
  assert.equal(data(await running).ok, true);
  ce.answerRead = answer;
});
