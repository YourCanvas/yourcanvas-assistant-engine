import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { test } from "node:test";
import { cleanUp, RUNS_PER_TASK } from "../src/cleanup.ts";
import { mkdirSync, existsSync } from "node:fs";
import { conversationFolder, conversations } from "../src/conversations.ts";
import { openStore, type Store } from "../src/store.ts";
import { testEngine, tempHome, until } from "./support/engine.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-22T08:00:00Z");

function runs(db: Store | DatabaseSync, task: string, n: number, from: number): number[] {
  const add = db.prepare("insert into runs (task, trigger, kind, started_at, ended_at, outcome) values (?, 'schedule', 'fixed run', ?, ?, 'done') returning id");
  return Array.from({ length: n }, (_, i) => (add.get(task, from + i * 60_000, from + i * 60_000 + 1000) as { id: number }).id);
}
function task(db: Store | DatabaseSync, name: string): void {
  db.prepare("insert into tasks (name, task, added_at) values (?, '{}', ?)").run(name, NOW - 40 * DAY);
}
const ids = (db: Store | DatabaseSync, task: string) => (db.prepare("select id from runs where task = ? order by id").all(task) as Array<{ id: number }>).map((r) => r.id);

test("of a task's ended runs the latest stay, with those of the last day and every run something still shows or needs", (t) => {
  const home = tempHome(t);
  const db = openStore(home);
  t.after(() => db.close());
  for (const name of ["morning", "evening", "busy"]) task(db, name);
  const old = runs(db, "morning", RUNS_PER_TASK + 30, NOW - 30 * DAY);
  const recent = runs(db, "morning", 5, NOW - DAY / 2);
  const open = (db.prepare("insert into runs (task, trigger, kind, started_at) values ('morning', 'schedule', 'fixed run', ?) returning id").get(NOW - 40 * DAY) as { id: number }).id;
  const evening = runs(db, "evening", 20, NOW - 30 * DAY);
  const [withResult, withOpenAction, withOldAction, withRecentAction, withOwedAction, withMessage, withProposal, withSource] = old;
  db.prepare("insert into results (task, run, at, markdown) values ('morning', ?, ?, 'Three mails.')").run(withResult!, NOW);
  db.prepare("insert into actions (id, run, account, operation, expires_at, status, asked_at) values ('a-open', ?, 'acc-1', 'send', ?, 'pending', ?)").run(withOpenAction!, NOW, NOW - 30 * DAY);
  db.prepare("insert into actions (id, run, account, operation, expires_at, status, asked_at, status_at) values ('a-old', ?, 'acc-1', 'send', ?, 'done', ?, ?)").run(withOldAction!, NOW - 30 * DAY, NOW - 30 * DAY, NOW - 30 * DAY);
  db.prepare("insert into actions (id, run, account, operation, expires_at, status, asked_at, status_at) values ('a-recent', ?, 'acc-1', 'send', ?, 'done', ?, ?)").run(withRecentAction!, NOW - 30 * DAY, NOW - 30 * DAY, NOW - DAY / 2);
  const owedAt = NOW - 30 * DAY + 4 * 60_000;
  db.prepare("update runs set due_at = ? where id = ?").run(owedAt, withOwedAction!);
  db.prepare("insert into schedules (task, saved_at, handled_until, owed_since) values ('morning', ?, ?, ?)").run(NOW - 40 * DAY, owedAt, owedAt);
  db.prepare("insert into actions (id, run, account, operation, expires_at, status, asked_at, status_at) values ('a-owed', ?, 'acc-1', 'send', ?, 'done', ?, ?)").run(withOwedAction!, NOW - 30 * DAY, NOW - 30 * DAY, NOW - 30 * DAY);
  const conversation = (db.prepare("insert into conversations (harness, started_at) values ('codex', ?) returning id").get(NOW) as { id: number }).id;
  db.prepare("insert into messages (conversation, run, text, sent_at) values (?, ?, 'Hello', ?)").run(conversation, withMessage!, NOW);
  db.prepare("insert into actions (id, run, account, operation, expires_at, status, asked_at, status_at) values ('a-msg', ?, 'acc-1', 'send', ?, 'done', ?, ?)").run(withMessage!, NOW - 30 * DAY, NOW - 30 * DAY, NOW - 30 * DAY);
  db.prepare("insert into proposals (change, name, from_task, from_run, at) values ('new', 'x', 'morning', ?, ?)").run(withProposal!, NOW);
  db.prepare("insert into source_proposals (source, why, state, from_task, from_run, at) values ('weather', 'For the rain.', 'added', 'morning', ?, ?)").run(withSource!, NOW);

  assert.deepEqual(cleanUp(db, NOW), { runs: 28, actions: 1 }, "the oldest 35 of morning, less the seven kept; old settled action pruned");
  assert.deepEqual(ids(db, "morning"), [withResult!, withOpenAction!, withRecentAction!, withOwedAction!, withMessage!, withProposal!, withSource!, ...old.slice(-(RUNS_PER_TASK - 5)), ...recent, open]);
  assert.deepEqual((db.prepare("select id from actions order by id").all() as Array<{ id: string }>).map((r) => r.id), ["a-msg", "a-open", "a-owed", "a-recent"]);
  assert.deepEqual(ids(db, "evening"), evening, "a task with fewer runs keeps them all");
  assert.deepEqual(cleanUp(db, NOW), { runs: 0, actions: 0 }, "again, nothing more");

  const busy = runs(db, "busy", RUNS_PER_TASK + 10, NOW - DAY + 60_000);
  assert.deepEqual(cleanUp(db, NOW), { runs: 0, actions: 0 });
  assert.deepEqual(ids(db, "busy"), busy);
});

test("the engine cleans up at its start and once a day after, and says so in its log", async (t) => {
  let first: number[] = [];
  const e = await testEngine(t, {
    before: (home) => {
      const db = openStore(home);
      task(db, "morning");
      first = runs(db, "morning", RUNS_PER_TASK + 3, NOW - 30 * DAY);
      db.close();
    },
  });
  const db = new DatabaseSync(path.join(e.home, "engine.db"), { timeout: 5000 });
  t.after(() => db.close());
  assert.deepEqual(ids(db, "morning"), first.slice(3), "at the start");
  assert.ok(e.operatorLog.some((l) => l.includes("Cleaned up 3 old runs")), e.operatorLog.join("\n"));
  const more = runs(db, "morning", 4, NOW - 20 * DAY);
  e.clock.advance(DAY - 1000);
  assert.equal(ids(db, "morning").length, RUNS_PER_TASK + 4, "not before a day");
  e.clock.advance(1000);
  await until(() => ids(db, "morning").length === RUNS_PER_TASK, "the daily cleanup");
  assert.deepEqual(ids(db, "morning"), [...first.slice(7), ...more]);
});

test("a conversation is never cleaned up, however long ago it ended (D31)", (t) => {
  const home = tempHome(t);
  const db = openStore(home);
  t.after(() => db.close());
  const talks = conversations(db, home);
  const old = NOW - 400 * DAY;
  const c = talks.start("codex", "Rain", old);
  const run = (db.prepare("insert into runs (task, trigger, kind, started_at, ended_at, outcome) values (?, 'person', 'agent run', ?, ?, 'done') returning id").get(`conversation ${c.id}`, old, old) as { id: number }).id;
  talks.message(c.id, run, "Show me the rain.", old);
  mkdirSync(conversationFolder(home, c.id), { recursive: true });
  assert.deepEqual(cleanUp(db, NOW), { runs: 0, actions: 0 });
  assert.deepEqual(talks.list().map((x) => x.id), [c.id]);
  assert.ok(existsSync(conversationFolder(home, c.id)));
});

test("the ended runs of a task, conversation or task proposal no longer there go after a day, less those something still shows or needs", (t) => {
  const home = tempHome(t);
  const db = openStore(home);
  t.after(() => db.close());
  task(db, "morning");
  const kept = runs(db, "morning", 3, NOW - 30 * DAY);
  const conversation = (db.prepare("insert into conversations (harness, started_at) values ('codex', ?) returning id").get(NOW - 30 * DAY) as { id: number }).id;
  const talk = runs(db, `conversation ${conversation}`, 2, NOW - 30 * DAY);
  const proposal = (db.prepare("insert into proposals (change, name, from_task, from_run, at) values ('new', 'x', 'morning', ?, ?) returning id").get(kept[0]!, NOW - 30 * DAY) as { id: number }).id;
  const tried = runs(db, `task proposal ${proposal}`, 2, NOW - 30 * DAY);
  const deleted = runs(db, "removed", 4, NOW - 30 * DAY);
  const forgottenTalk = runs(db, "conversation 999", 2, NOW - 30 * DAY);
  const forgottenTry = runs(db, "task proposal 999", 2, NOW - 30 * DAY);
  const lately = runs(db, "removed", 2, NOW - DAY / 2);
  const open = (db.prepare("insert into runs (task, trigger, kind, started_at) values ('removed', 'schedule', 'fixed run', ?) returning id").get(NOW - 40 * DAY) as { id: number }).id;
  const [withResult, withOpenAction, withOldAction] = deleted;
  db.prepare("insert into results (task, run, at, markdown) values ('removed', ?, ?, 'Three mails.')").run(withResult!, NOW);
  db.prepare("insert into actions (id, run, account, operation, expires_at, status, asked_at) values ('a-open', ?, 'acc-1', 'send', ?, 'asking', ?)").run(withOpenAction!, NOW, NOW - 30 * DAY);
  db.prepare("insert into actions (id, run, account, operation, expires_at, status, asked_at) values ('a-old', ?, 'acc-1', 'send', ?, 'uncertain', ?)").run(withOldAction!, NOW - 30 * DAY, NOW - 30 * DAY);

  assert.deepEqual(cleanUp(db, NOW), { runs: 6, actions: 1 }, "two of removed (including the old uncertain action), two of each forgotten one");
  assert.deepEqual(ids(db, "morning"), kept);
  assert.deepEqual(ids(db, `conversation ${conversation}`), talk);
  assert.deepEqual(ids(db, `task proposal ${proposal}`), tried);
  assert.deepEqual(ids(db, "removed"), [withResult!, withOpenAction!, ...lately, open]);
  assert.deepEqual((db.prepare("select id from actions order by id").all() as Array<{ id: string }>).map((r) => r.id), ["a-open"]);
  assert.deepEqual([...ids(db, "conversation 999"), ...ids(db, "task proposal 999")], []);
  assert.ok(forgottenTalk.length && forgottenTry.length);
  assert.deepEqual(cleanUp(db, NOW), { runs: 0, actions: 0 }, "again, nothing more");
});
