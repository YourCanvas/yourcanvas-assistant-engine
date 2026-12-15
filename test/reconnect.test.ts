import assert from "node:assert/strict";
import { test } from "node:test";
import { data, refused } from "./support/canvas.ts";
import { until } from "./support/engine.ts";
import { withSteps } from "./support/steps.ts";
import { account, MAIL, OTHER, REDDIT } from "./support/task.ts";

const NEW = "5b5b5b5b-1111-4222-8333-444455556666";
const INBOX_READ = { account: MAIL, operation: "inbox.list" };
const MAIL_TASK = {
  name: "mail", kind: "fixed run", accounts: [MAIL], when: { rrule: "FREQ=MINUTELY;INTERVAL=15", timeZone: "UTC" },
  what: { steps: [{ id: "inbox", ...INBOX_READ }] },
  check: { read: { ...INBOX_READ, input: {} }, items: "items", id: "id", wake: ["new"] },
};
const OPENS = {
  task: "mail", label: "Inbox",
  view: { type: "repeat", items: { $from: "inbox", path: "items" }, item: { type: "text", role: "title", value: { $item: "subject", as: "text" }, tap: "open" } },
  detail: {
    open: {
      read: { account: MAIL, operation: "mail.open", input: { id: { $item: "id" } } },
      view: { type: "col", children: [{ type: "text", role: "body", value: { $open: "body", as: "text" } }] },
    },
  },
};

async function withGoneMailbox(t: Parameters<typeof withSteps>[0]) {
  const e = await withSteps(t);
  const ce = e.connectionEngine;
  assert.equal((await e.save(MAIL_TASK)).ok, true);
  const canvas = data(await e.call("canvas.add", { name: "Ochtend" })).canvas;
  const tile = data(await e.call("tile.add", { tile: OPENS })).tile;
  data(await e.call("placement.add", { tile: tile.id, canvases: [canvas.id] }));
  await until(async () => data(await e.call("run.list", {})).runs.some((r: any) => r.outcome !== null), "the read at placing");
  ce.accounts.splice(ce.accounts.findIndex((a: any) => a.id === MAIL), 1, account(NEW, "webmail", "test mailbox"));
  for (const o of ce.operations as any[]) if (o.source === "webmail") o.on = [NEW];
  data(await e.call("task.off", { name: "mail" }));
  return { ...e, tile };
}

test("a widget whose mailbox went reads the new one: task, steps, check and open read in one write, switched on, then one run of it", async (t) => {
  const e = await withGoneMailbox(t);
  const runs = data(await e.call("run.list", {})).runs.length;
  const reconnected = data(await e.call("task.reconnect", { name: "mail", from: MAIL, to: NEW }));
  assert.equal(reconnected.name, "mail");
  assert.equal(typeof reconnected.next, "number", "on its schedule again");

  const { task } = data(await e.call("task.get", { name: "mail" }));
  assert.deepEqual([task.accounts, task.what.steps[0].account, task.check.read.account, task.on], [[NEW], NEW, NEW, true]);
  const tile = data(await e.call("tile.list", {})).tiles.find((x: any) => x.id === e.tile.id);
  assert.equal(tile.detail.open.read.account, NEW);
  await until(async () => data(await e.call("run.list", {})).runs.length === runs + 1 && data(await e.call("run.list", {})).runs[0].outcome !== null, "one run after it");
  assert.deepEqual(data(await e.call("run.list", {})).runs[0].outcome, { kind: "first look", count: 3 }, "what the check kept of the old mailbox is forgotten");
  assert.deepEqual(e.connectionEngine.mcpCalls.filter((c) => c.tool === "run_read").at(-1)?.arguments.account, NEW);

  assert.equal(refused(await e.call("task.reconnect", { name: "mail", from: NEW, to: NEW })).kind, "invalid");
  assert.equal(refused(await e.call("task.reconnect", { name: "mail", from: MAIL, to: NEW })).kind, "invalid", "it reads MAIL no more");
});

test("task.reconnect reads only an account of the source the old one was; it refuses one it cannot tell, and one that lacks a read", async (t) => {
  const e = await withGoneMailbox(t);
  const ce = e.connectionEngine;
  assert.deepEqual(refused(await e.call("task.reconnect", { name: "mail", from: MAIL, to: "no-such-account" })), { kind: "not found", code: "no such account" });
  assert.deepEqual(refused(await e.call("task.reconnect", { name: "mail", from: MAIL, to: REDDIT })), { kind: "refused", code: "other source" });
  const OPEN = "7c7c7c7c-1111-4222-8333-444455556666";
  ce.accounts.push({ ...account(OPEN, "webmail", "open"), kind: "open" });
  assert.deepEqual(refused(await e.call("task.reconnect", { name: "mail", from: MAIL, to: OPEN })), { kind: "refused", code: "account lacks operations", operations: ["inbox.list", "mail.open"] });
  const { task } = data(await e.call("task.get", { name: "mail" }));
  assert.deepEqual([task.accounts, task.on], [[MAIL], false]);

  const GHOST = "9d9d9d9d-1111-4222-8333-444455556666";
  assert.equal((await e.save({ ...MAIL_TASK, name: "ghost", accounts: [GHOST], what: { steps: [{ id: "inbox", account: GHOST, operation: "inbox.list" }] }, check: undefined })).ok, true);
  assert.deepEqual(refused(await e.call("task.reconnect", { name: "ghost", from: GHOST, to: NEW })), { kind: "refused", code: "source unknown" });
  assert.deepEqual(refused(await e.call("task.reconnect", { name: "nothing", from: MAIL, to: NEW })), { kind: "not found", code: "no such task", task: "nothing" });
});

test("a task whose flows change with the account is reconnected only with them accepted", async (t) => {
  const e = await withSteps(t);
  const ce = e.connectionEngine;
  const SENDERS = {
    name: "senders", kind: "fixed run", accounts: [MAIL, OTHER], when: "by hand",
    what: { steps: [{ id: "inbox", account: MAIL, operation: "inbox.list" }, { id: "profile", account: OTHER, operation: "profile.get", input: { handle: { $item: "from" } }, each: { $from: "inbox", items: "items", limit: 3 } }] },
  };
  const flows = data(await e.call("task.flows", { task: SENDERS })).flows;
  assert.equal((await e.call("task.add", { task: SENDERS, flows })).ok, true);
  ce.accounts.splice(ce.accounts.findIndex((a: any) => a.id === MAIL), 1, account(NEW, "webmail", "test mailbox"));
  const without = refused(await e.call("task.reconnect", { name: "senders", from: MAIL, to: NEW }));
  assert.match(without.message!, /It is saved or run only with these flows accepted\.$/);
  assert.deepEqual(data(await e.call("task.get", { name: "senders" })).task.accounts, [MAIL, OTHER], "the task as it was");
  const moved = flows.map((f: any) => ({ ...f, from: { ...f.from, account: NEW } }));
  assert.equal(data(await e.call("task.reconnect", { name: "senders", from: MAIL, to: NEW, flows: moved })).name, "senders");
  assert.deepEqual(data(await e.call("task.get", { name: "senders" })).flows, moved);
});

test("what the check kept starts over with a first look, also when the check reads another account than the one reconnected", async (t) => {
  const e = await withSteps(t);
  const ce = e.connectionEngine;
  const BOTH = {
    name: "both", kind: "fixed run", accounts: [MAIL, REDDIT], when: "by hand",
    what: { steps: [{ id: "inbox", account: MAIL, operation: "inbox.list" }, { id: "feed", account: REDDIT, operation: "feed.list" }] },
    check: { read: { account: REDDIT, operation: "feed.list", input: {} }, items: "posts", id: "id", wake: ["new"] },
  };
  assert.equal((await e.save(BOTH)).ok, true);
  assert.deepEqual(data(await e.call("task.run", { name: "both" })).outcome, { kind: "first look", count: 5 });
  assert.equal(data(await e.call("task.run", { name: "both" })).outcome.kind, "nothing new");
  ce.accounts.splice(ce.accounts.findIndex((a: any) => a.id === MAIL), 1, account(NEW, "webmail", "test mailbox"));
  const runs = data(await e.call("run.list", {})).runs.length;
  data(await e.call("task.reconnect", { name: "both", from: MAIL, to: NEW }));
  await until(async () => data(await e.call("run.list", {})).runs.length === runs + 1 && data(await e.call("run.list", {})).runs[0].outcome !== null, "the run after it");
  assert.deepEqual(data(await e.call("run.list", {})).runs[0].outcome, { kind: "first look", count: 5 });
});

test("a task that uses AI or acts stays off when reconnected, and runs nothing: the person switches it on (K4, 8 December 2026)", async (t) => {
  const e = await withSteps(t);
  const ce = e.connectionEngine;
  assert.equal((await e.save({ name: "summary", kind: "agent run", accounts: [MAIL], when: "by hand", what: { prompt: "Vat samen." }, on: false })).ok, true);
  ce.accounts.splice(ce.accounts.findIndex((a: any) => a.id === MAIL), 1, account(NEW, "webmail", "test mailbox"));
  for (const o of ce.operations as any[]) if (o.source === "webmail") o.on = [NEW];
  const runs = data(await e.call("run.list", {})).runs.length;
  data(await e.call("task.reconnect", { name: "summary", from: MAIL, to: NEW }));
  const { task } = data(await e.call("task.get", { name: "summary" }));
  assert.deepEqual([task.accounts, task.on], [[NEW], false]);
  assert.equal(data(await e.call("run.list", {})).runs.length, runs);
});

test("task.reconnect moves a setting's read of its options to the new account too", async (t) => {
  const e = await withSteps(t);
  const ce = e.connectionEngine;
  const PICKED = {
    name: "picked", kind: "fixed run", accounts: [MAIL], when: "by hand",
    settings: { box: { kind: "choice", label: "Box", from: { account: MAIL, operation: "inbox.list", items: "items", value: "id", label: "subject" }, value: "m1" } },
    what: { steps: [{ id: "inbox", account: MAIL, operation: "inbox.list" }] },
  };
  assert.equal((await e.save(PICKED)).ok, true);
  ce.accounts.splice(ce.accounts.findIndex((a: any) => a.id === MAIL), 1, account(NEW, "webmail", "test mailbox"));
  for (const o of ce.operations as any[]) if (o.source === "webmail") o.on = [NEW];
  data(await e.call("task.reconnect", { name: "picked", from: MAIL, to: NEW }));
  const { task } = data(await e.call("task.get", { name: "picked" }));
  assert.deepEqual([task.accounts, task.settings.box.from.account], [[NEW], NEW]);
});
