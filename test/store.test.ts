import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { startEngine } from "../src/engine.ts";
import { conversations } from "../src/conversations.ts";
import { keepAtRest } from "../src/at-rest.ts";
import { randomBytes } from "node:crypto";
import { openStore, SCHEMA_VERSION, STEPS, type Step } from "../src/store.ts";
import { standInImage, standInStarter } from "./stand-ins/starter.ts";
import { testClock } from "./support/clock.ts";
import { tempHome } from "./support/engine.ts";
import { parseTask } from "@yourcanvas/protocol/widget/tasks";

const TABLES = ["tasks", "runs", "schedules", "results", "notes", "proposals", "actions", "limits", "checks", "conversations", "messages",
  "message_parts", "canvases", "tiles", "placements", "choices", "can_run", "default_assistant", "source_proposals", "library", "attempts", "waiting_messages", "account_sources"];
const version = (db: DatabaseSync) => (db.prepare("pragma user_version").get() as { user_version: number }).user_version;
const schema = (db: DatabaseSync) => db.prepare("select type, name, sql from sqlite_schema order by name").all();
const refusal = (home: string) => `The store ${path.join(home, "engine.db")} was made by another version of the engine and is not read: move it out of the home to start empty.`;

const engineFor = (home: string) =>
  startEngine({
    home,
    clock: testClock(),
    addresses: {
      connectionEngine: "http://127.0.0.1:9",
      vendors: { anthropic: "http://127.0.0.1:9", openai: "http://127.0.0.1:9", openrouter: "http://127.0.0.1:9", go: "http://127.0.0.1:9", free: "http://127.0.0.1:9", own: "http://127.0.0.1:9" },
      refresh: { anthropic: "http://127.0.0.1:9", openai: "http://127.0.0.1:9" },
      agentVm: { starter: standInStarter(), image: standInImage() },
    },
    log: () => {},
  });

test("a new store gets every table and the schema's version; opening it again changes nothing", (t) => {
  const home = tempHome(t);
  const first = openStore(home);
  assert.equal(version(first), SCHEMA_VERSION);
  for (const table of TABLES) first.prepare(`select count(*) from ${table}`).get();
  first.prepare("insert into tasks (name, task, added_at) values ('morning', '{}', 1)").run();
  const made = schema(first);
  first.close();
  const again = openStore(home);
  t.after(() => again.close());
  assert.equal(version(again), SCHEMA_VERSION);
  assert.deepEqual(schema(again), made);
  assert.equal((again.prepare("select count(*) as n from tasks").get() as { n: number }).n, 1, "its rows stay");
});

test("the store is opened in WAL with a busy timeout, its files readable only by the engine's user", (t) => {
  const home = tempHome(t);
  const db = openStore(home);
  t.after(() => db.close());
  assert.equal((db.prepare("pragma journal_mode").get() as { journal_mode: string }).journal_mode, "wal");
  assert.equal((db.prepare("pragma busy_timeout").get() as { timeout: number }).timeout, 5000);
  db.exec("create table if not exists wal_probe (x)");
  for (const name of ["engine.db", "engine.db-wal", "engine.db-shm"]) assert.equal(statSync(path.join(home, name)).mode & 0o777, 0o600, name);
});

const ADD_COLOUR: Step = "alter table tasks add column colour text";
const FILL_COLOUR: Step = (db) => void db.prepare("update tasks set colour = 'blue'").run();
const FAILS: Step = "alter table no_such_table add column x text";
const rows = (db: DatabaseSync, sql: string) => db.prepare(sql).all().map((r) => ({ ...r }));

function storeOfToday(home: string) {
  const db = openStore(home);
  db.prepare("insert into tasks (name, task, added_at) values ('morning', '{}', 1)").run();
  db.prepare("insert into conversations (harness, started_at) values ('claude-code', 1)").run();
  const before = { version: version(db), schema: schema(db), tasks: rows(db, "select * from tasks"), conversations: rows(db, "select * from conversations") };
  db.close();
  return before;
}

test("a store at today's version is brought up step by step, its rows kept, and opened again as it is", (t) => {
  const home = tempHome(t);
  const before = storeOfToday(home);
  const db = openStore(home, [...STEPS, ADD_COLOUR, FILL_COLOUR]);
  assert.equal(version(db), SCHEMA_VERSION + 2);
  assert.deepEqual(rows(db, "select name, colour from tasks"), [{ name: "morning", colour: "blue" }]);
  assert.deepEqual(rows(db, "select * from conversations"), before.conversations);
  const upgraded = schema(db);
  db.close();
  const again = openStore(home, [...STEPS, ADD_COLOUR, FILL_COLOUR]);
  t.after(() => again.close());
  assert.equal(version(again), SCHEMA_VERSION + 2);
  assert.deepEqual(schema(again), upgraded, "no step runs twice");
});

test("a store one step behind runs only the step after its version", (t) => {
  const home = tempHome(t);
  storeOfToday(home);
  openStore(home, [...STEPS, ADD_COLOUR]).close();
  const db = openStore(home, [...STEPS, ADD_COLOUR, FILL_COLOUR]);
  t.after(() => db.close());
  assert.equal(version(db), SCHEMA_VERSION + 2);
  assert.deepEqual(rows(db, "select colour from tasks"), [{ colour: "blue" }]);
});

test("a step that fails leaves the store as it was, the steps before it included, and says which step and why", (t) => {
  const home = tempHome(t);
  const before = storeOfToday(home);
  const file = path.join(home, "engine.db");
  assert.throws(() => openStore(home, [...STEPS, ADD_COLOUR, FAILS]), {
    message: `The store ${file} could not be brought from version ${SCHEMA_VERSION + 1} to ${SCHEMA_VERSION + 2} and is left as it was: no such table: no_such_table`,
  });
  const after = new DatabaseSync(file, { readOnly: true });
  t.after(() => after.close());
  assert.deepEqual({ version: version(after), schema: schema(after), tasks: rows(after, "select * from tasks"), conversations: rows(after, "select * from conversations") }, before);
});

test("a store a newer engine brought up is refused by this one in one sentence, and left as it is", (t) => {
  const home = tempHome(t);
  storeOfToday(home);
  openStore(home, [...STEPS, ADD_COLOUR]).close();
  assert.throws(() => openStore(home), { message: refusal(home) });
  const after = new DatabaseSync(path.join(home, "engine.db"), { readOnly: true });
  t.after(() => after.close());
  assert.equal(version(after), SCHEMA_VERSION + 1);
});

test("a new store is made at the newest version at once, with every step, the same as one brought up", (t) => {
  const fresh = openStore(tempHome(t), [...STEPS, ADD_COLOUR]);
  t.after(() => fresh.close());
  assert.equal(version(fresh), SCHEMA_VERSION + 1);
  const home = tempHome(t);
  openStore(home).close();
  const upgraded = openStore(home, [...STEPS, ADD_COLOUR]);
  t.after(() => upgraded.close());
  assert.deepEqual(schema(fresh), schema(upgraded));
});

for (const [what, sql] of [
  ["the last migration's (17)", "create table tasks (name text primary key); insert into tasks values ('morning'); pragma user_version = 17"],
  ["one from before versions (0, with tables)", "create table tasks (name text primary key); insert into tasks values ('morning')"],
  ["a newer engine's (99)", "create table tasks (name text primary key); insert into tasks values ('morning'); pragma user_version = 99"],
] as const) {
  test(`a store of another version, ${what}, is refused in one sentence before anything writes to it, and left as it is`, (t) => {
    const home = tempHome(t);
    const old = new DatabaseSync(path.join(home, "engine.db"));
    old.exec(sql);
    const before = { version: version(old), schema: schema(old) };
    old.close();
    assert.throws(() => openStore(home), { message: refusal(home) });
    const after = new DatabaseSync(path.join(home, "engine.db"), { readOnly: true });
    t.after(() => after.close());
    assert.deepEqual({ version: version(after), schema: schema(after) }, before);
    assert.deepEqual(after.prepare("select name from tasks").all().map((r) => ({ ...r })), [{ name: "morning" }]);
    assert.equal((after.prepare("pragma journal_mode").get() as { journal_mode: string }).journal_mode, "delete", "not switched to WAL");
  });
}

test("the engine started on a home with a store of another version refuses in that sentence, before it writes its log", async (t) => {
  const home = tempHome(t);
  const old = new DatabaseSync(path.join(home, "engine.db"));
  old.exec("create table tasks (name text primary key); pragma user_version = 17");
  old.close();
  await assert.rejects(engineFor(home), { message: refusal(home) });
  assert.equal(existsSync(path.join(home, "engine.log")), false);
  const after = new DatabaseSync(path.join(home, "engine.db"), { readOnly: true });
  t.after(() => after.close());
  assert.equal(version(after), 17);
});

test("step 22 (W9 WF1, 30 November 2026): a tile's field accent is hi, in the tiles and the task proposals' tiles; nothing else changes", (t) => {
  const home = tempHome(t);
  const old = openStore(home, []);
  assert.equal(version(old), 21);
  const figure = { shape: "figure", mapping: { value: { text: "1840" }, accent: { text: "+12%" } } };
  const rowsTile = { shape: "rows", mapping: { items: { $from: "inbox", path: "items" }, limit: 3, row: { text: { $item: "subject", as: "text" }, accent: { $item: "amount", as: "amount", currency: "EUR" } } } };
  const plain = { shape: "headline", mapping: { text: { text: "accent stays in a text" } } };
  for (const [task, tile] of [["paid", figure], ["bills", rowsTile], [null, plain]] as const) {
    old.prepare("insert into tiles (task, tile, made_at) values (?, ?, 1)").run(task, JSON.stringify(tile));
  }
  old.prepare("insert into proposals (change, name, task, tile, from_task, from_run, at) values ('new', 'bills', '{}', ?, 'x', 1, 1)").run(JSON.stringify(rowsTile));
  old.prepare("insert into proposals (change, name, task, tile, from_task, from_run, at) values ('off', 'old', null, null, 'x', 1, 1)").run();
  old.close();

  const db = openStore(home, STEPS.slice(0, 1));
  t.after(() => db.close());
  assert.equal(version(db), 22);
  const tiles = (db.prepare("select task, tile from tiles order by id").all() as Array<{ task: string | null; tile: string }>).map((r) => [r.task, JSON.parse(r.tile)]);
  assert.deepEqual(tiles, [
    ["paid", { shape: "figure", mapping: { value: { text: "1840" }, hi: { text: "+12%" } } }],
    ["bills", { shape: "rows", mapping: { items: { $from: "inbox", path: "items" }, limit: 3, row: { text: { $item: "subject", as: "text" }, hi: { $item: "amount", as: "amount", currency: "EUR" } } } }],
    [null, plain],
  ]);
  assert.deepEqual((db.prepare("select tile from proposals order by id").all() as Array<{ tile: string | null }>).map((r) => r.tile && JSON.parse(r.tile)), [tiles[1]![1], null]);
});

test("step 23 (W6, 1 December 2026): each placement takes its shape's nearest size in each form, moved left where it would pass the columns, each form settled; a proposal's tile without a size still reads", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 1));
  assert.equal(version(old), 22);
  const shapes = ["figure", "rows", "photo", "headline"];
  for (const shape of shapes) old.prepare("insert into tiles (task, tile, made_at) values (null, ?, 1)").run(JSON.stringify({ shape, mapping: {} }));
  old.prepare("insert into canvases (name, wall, text_colour, position, changed_at) values ('Ochtend', '{}', '#ffffff', 0, 1)").run();
  old.prepare("insert into canvases (name, wall, text_colour, position, changed_at) values ('Werk', '{}', '#ffffff', 1, 1)").run();
  const place = (canvas: number, tile: number, places: object) =>
    old.prepare("insert into placements (canvas, tile, look, places) values (?, ?, 'standard', ?)").run(canvas, tile, JSON.stringify(places));
  place(1, 1, { wide: { x: 8, y: 0, w: 4, h: 3 }, medium: { x: 0, y: 0, w: 4, h: 3 }, narrow: { x: 0, y: 0, w: 4, h: 4 } });
  place(1, 2, { wide: { x: 13, y: 0, w: 3, h: 6 }, medium: { x: 4, y: 0, w: 4, h: 3 }, narrow: { x: 0, y: 4, w: 8, h: 5 } });
  place(1, 3, { wide: { x: 0, y: 3, w: 8, h: 6 }, medium: { x: 8, y: 0, w: 4, h: 3 }, narrow: { x: 0, y: 9, w: 6, h: 2 } });
  place(2, 4, { wide: { x: 8, y: 0, w: 4, h: 3 }, medium: { x: 0, y: 0, w: 4, h: 3 }, narrow: { x: 0, y: 0, w: 8, h: 4 } });
  const tile = { shape: "headline", mapping: { text: { text: "Goedemorgen" } } };
  old.prepare("insert into proposals (change, name, task, tile, from_task, from_run, at) values ('new', 'morning', '{}', ?, 'x', 1, 1)").run(JSON.stringify(tile));
  old.close();

  const db = openStore(home, STEPS.slice(0, 2));
  t.after(() => db.close());
  assert.equal(version(db), 23);
  const places = (db.prepare("select places from placements order by id").all() as Array<{ places: string }>).map((r) => JSON.parse(r.places) as Record<string, any>);
  assert.deepEqual(places, [
    { wide: { x: 8, y: 0, w: 4, h: 4 }, medium: { x: 0, y: 0, w: 3, h: 3 }, narrow: { x: 0, y: 0, w: 4, h: 4 } },
    { wide: { x: 12, y: 0, w: 4, h: 4 }, medium: { x: 4, y: 0, w: 6, h: 3 }, narrow: { x: 0, y: 4, w: 8, h: 4 } },
    { wide: { x: 0, y: 3, w: 4, h: 4 }, medium: { x: 8, y: 3, w: 3, h: 3 }, narrow: { x: 0, y: 9, w: 8, h: 4 } },
    { wide: { x: 8, y: 0, w: 4, h: 4 }, medium: { x: 0, y: 0, w: 3, h: 3 }, narrow: { x: 0, y: 0, w: 8, h: 4 } },
  ]);
  const hit = (a: any, b: any) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  for (const form of ["wide", "medium", "narrow"]) {
    const on = places.slice(0, 3).map((p: any) => p[form]);
    on.forEach((p, i) => on.slice(i + 1).forEach((q) => assert.ok(!hit(p, q), `${form}: ${JSON.stringify(p)} and ${JSON.stringify(q)}`)));
  }
  for (const p of places) assert.ok(!hit(p.wide, { x: 0, y: 0, w: 8, h: 3 }));
  assert.deepEqual(JSON.parse((db.prepare("select tile from proposals").get() as { tile: string }).tile), tile, "a proposal's tile is as it was: no size, so its shape's first");
});

test("step 24 (D10, 3 December 2026): a store of before gets the table of attempts, empty, and keeps its rows", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 2));
  assert.equal(version(old), 23);
  old.prepare("insert into tasks (name, task, added_at) values ('morning', '{}', 1)").run();
  old.prepare("insert into tiles (task, tile, made_at) values ('morning', '{}', 1)").run();
  old.close();

  const db = openStore(home, STEPS.slice(0, 3));
  t.after(() => db.close());
  assert.equal(version(db), 24);
  assert.deepEqual(db.prepare("select * from attempts").all(), []);
  assert.deepEqual(db.prepare("select name from tasks").all().map((r: any) => r.name), ["morning"]);
  assert.equal((db.prepare("select count(*) as n from tiles").get() as { n: number }).n, 1);
  db.prepare("insert into attempts (key, answer) values ('k', '{}')").run();
  assert.throws(() => db.prepare("insert into attempts (key, answer) values ('k', '{}')").run(), /UNIQUE/, "one answer per key");
});

test("step 25 (D27, 4 December 2026): every canvas gets its greeting as a text widget where the day stood, in the look clear; what it hits on medium and narrow moves down, nothing on wide; a removed canvas none", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 3));
  assert.equal(version(old), 24);
  old.prepare("insert into tasks (name, task, added_at) values ('mail', '{}', 1)").run();
  old.prepare("insert into tiles (task, tile, made_at) values ('mail', ?, 1)").run(JSON.stringify({ shape: "figure", mapping: { value: { $result: "json.n", as: "number" } } }));
  old.prepare("insert into tiles (task, tile, made_at) values ('mail', ?, 1)").run(JSON.stringify({ shape: "figure", mapping: { value: { $result: "json.n", as: "number" } } }));
  old.prepare("insert into canvases (name, wall, text_colour, position, changed_at) values ('Ochtend', '{}', '#ffffff', 0, 1)").run();
  old.prepare("insert into canvases (name, wall, text_colour, position, changed_at) values ('Leeg', '{}', '#ffffff', 1, 1)").run();
  old.prepare("insert into canvases (name, wall, text_colour, position, changed_at, removed) values ('Weg', '{}', '#ffffff', 2, 1, 1)").run();
  const before = [
    { wide: { x: 8, y: 0, w: 2, h: 2 }, medium: { x: 0, y: 0, w: 3, h: 3 }, narrow: { x: 0, y: 0, w: 4, h: 4 } },
    { wide: { x: 0, y: 3, w: 2, h: 2 }, medium: { x: 3, y: 0, w: 3, h: 3 }, narrow: { x: 0, y: 4, w: 4, h: 4 } },
  ];
  for (const [i, places] of before.entries()) old.prepare("insert into placements (canvas, tile, look, places) values (1, ?, 'standard', ?)").run(i + 1, JSON.stringify(places));
  old.close();

  const db = openStore(home, STEPS.slice(0, 4));
  t.after(() => db.close());
  assert.equal(version(db), 25);
  const tiles = db.prepare("select id, task, tile, origin from tiles order by id").all() as Array<{ id: number; task: string | null; tile: string; origin: string | null }>;
  assert.equal(tiles.length, 4, "a greeting for each of the two live canvases");
  const greeting = { shape: "text", mapping: { big: [{ local: "greeting" }, { text: ", " }, { local: "name" }, { text: "." }], small: [{ local: "date" }, { text: " · " }, { local: "widgets" }] } };
  for (const t of tiles.slice(2)) assert.deepEqual([t.task, JSON.parse(t.tile), t.origin], [null, greeting, null]);
  const placements = db.prepare("select canvas, tile, look, places from placements order by id").all() as Array<{ canvas: number; tile: number; look: string; places: string }>;
  const banner = { wide: { x: 0, y: 0, w: 8, h: 3 }, medium: { x: 0, y: 0, w: 12, h: 3 }, narrow: { x: 0, y: 0, w: 8, h: 4 } };
  assert.deepEqual(placements.map((p) => ({ ...p, places: JSON.parse(p.places) })), [
    { canvas: 1, tile: 1, look: "standard", places: { wide: before[0]!.wide, medium: { x: 0, y: 3, w: 3, h: 3 }, narrow: { x: 0, y: 4, w: 4, h: 4 } } },
    { canvas: 1, tile: 2, look: "standard", places: { wide: before[1]!.wide, medium: { x: 3, y: 3, w: 3, h: 3 }, narrow: { x: 0, y: 8, w: 4, h: 4 } } },
    { canvas: 1, tile: tiles[2]!.id, look: "clear", places: banner },
    { canvas: 2, tile: tiles[3]!.id, look: "clear", places: banner },
  ]);
  assert.deepEqual(db.prepare("select changes from canvases order by id").all().map((r: any) => r.changes), [2, 2, 1]);
});

test("step 26 (D28, 4 December 2026): a store of before keeps its task proposals, each changing no text widget", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 4));
  assert.equal(version(old), 25);
  old.prepare("insert into proposals (change, name, task, tile, from_task, from_run, at) values ('new', 'morning', '{}', null, 'conversation 1', 1, 1)").run();
  old.close();

  const db = openStore(home, STEPS.slice(0, 5));
  t.after(() => db.close());
  assert.equal(version(db), 26);
  assert.deepEqual(db.prepare("select name, widget from proposals").all().map((r: any) => [r.name, r.widget]), [["morning", null]]);
});

test("step 27 (D28, 4 December 2026): the text widgets with no task on no canvas go; one placed, one with a task and any other tile on no canvas stay", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 5));
  assert.equal(version(old), 26);
  const text = (big: string) => JSON.stringify({ shape: "text", mapping: { big: [{ text: big }] } });
  const tile = (task: string | null, given: string) => (old.prepare("insert into tiles (task, tile, made_at, left_at) values (?, ?, 1, 2) returning id").get(task, given) as { id: number }).id;
  old.prepare("insert into tasks (name, task, added_at) values ('mail', '{}', 1)").run();
  old.prepare("insert into canvases (name, wall, text_colour, position, changed_at) values ('Ochtend', '{}', '#ffffff', 0, 1)").run();
  const placed = tile(null, text("placed"));
  tile(null, text("taken off"));
  const withTask = tile("mail", text("with its task"));
  const photo = tile(null, JSON.stringify({ shape: "photo", photo: "denali", mapping: {} }));
  tile(null, text("taken off too"));
  old.prepare("insert into placements (canvas, tile, look, places) values (1, ?, 'clear', '{}')").run(placed);
  old.close();

  const db = openStore(home, STEPS.slice(0, 6));
  t.after(() => db.close());
  assert.equal(version(db), 27);
  assert.deepEqual(db.prepare("select id from tiles order by id").all().map((r: any) => r.id), [placed, withTask, photo]);
});

test("step 28 (D31, 5 December 2026): a conversation started for a tile becomes an ordinary one, its messages kept; the store has no purpose any more", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 6));
  assert.equal(version(old), 27);
  old.prepare("insert into conversations (harness, title, started_at, purpose) values ('codex', 'Rain', 1, 'tile')").run();
  old.prepare("insert into conversations (harness, title, started_at, purpose) values ('claude code', 'Mail', 2, null)").run();
  old.prepare("insert into messages (conversation, run, text, sent_at) values (1, 1, 'Show me the rain.', 3)").run();
  old.close();

  const db = openStore(home, STEPS.slice(0, 7));
  t.after(() => db.close());
  assert.equal(version(db), 28);
  assert.deepEqual(db.prepare("select * from conversations order by id").all().map((r: any) => ({ ...r })), [
    { id: 1, harness: "codex", title: "Rain", session: null, started_at: 1 },
    { id: 2, harness: "claude code", title: "Mail", session: null, started_at: 2 },
  ]);
  assert.deepEqual(db.prepare("select conversation, text from messages").all().map((r: any) => ({ ...r })), [{ conversation: 1, text: "Show me the rain." }]);
  const talks = conversations(db, home);
  assert.deepEqual(talks.list().map((c) => [c.id, c.title]), [[1, "Rain"], [2, "Mail"]]);
});

test("step 29 (B3a, 5 December 2026; R1, 8 December 2026): a store of 0.0.23 that holds widgets of format 4 is refused in words and left as it was; one without gets the proposals' options", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 7));
  old.prepare("insert into tiles (task, tile, made_at) values (null, ?, 1)").run(JSON.stringify({ shape: "figure", mapping: { value: { $from: "count", path: "unread", as: "number" } }, label: "Mail" }));
  old.close();
  const file = path.join(home, "engine.db");
  assert.throws(() => openStore(home, STEPS.slice(0, 8)), {
    message: `The store ${file} could not be brought from version 28 to 29 and is left as it was: it holds widgets of Your Canvas 0.0.23 or older, which this version no longer reads. Move it out of the home to start empty`,
  });
  const after = new DatabaseSync(file, { readOnly: true });
  t.after(() => after.close());
  assert.equal(version(after), 28);

  const other = tempHome(t);
  openStore(other, STEPS.slice(0, 7)).close();
  const db = openStore(other, STEPS.slice(0, 8));
  t.after(() => db.close());
  assert.equal(version(db), 29);
  db.prepare("insert into proposals (change, name, task, tile, from_task, from_run, at, options) values ('new', 'evening', '{}', null, 'conversation 1', 1, 1, '[]')").run();
});

test("step 30 (B3b, 5 December 2026): a store of before keeps its task proposals, each no suggestion, and tells no conversation of a widget added", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 8));
  assert.equal(version(old), 29);
  old.prepare("insert into proposals (change, name, task, tile, from_task, from_run, at) values ('new', 'morning', '{}', null, 'conversation 1', 1, 1)").run();
  old.close();

  const db = openStore(home, STEPS.slice(0, 9));
  t.after(() => db.close());
  assert.equal(version(db), 30);
  assert.deepEqual(db.prepare("select name, suggestion from proposals").all().map((r: any) => [r.name, r.suggestion]), [["morning", null]]);
  assert.deepEqual(db.prepare("select * from widgets_added").all(), []);
});

test("step 31 (M1a, 6 December 2026): the actions of before start no turn in their conversation; a message of before continues none", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 9));
  assert.equal(version(old), 30);
  old.prepare("insert into actions (id, run, account, operation, expires_at, status, asked_at) values ('a1', 1, 'm', 'send', 2, 'done', 1)").run();
  old.prepare("insert into messages (conversation, run, text, sent_at) values (1, 1, 'hi', 1)").run();
  old.close();

  const db = openStore(home, STEPS.slice(0, 10));
  t.after(() => db.close());
  assert.equal(version(db), 31);
  assert.deepEqual(db.prepare("select id, continued from actions").all().map((r: any) => [r.id, r.continued]), [["a1", 1]]);
  assert.deepEqual(db.prepare("select text, continues from messages").all().map((r: any) => [r.text, r.continues]), [["hi", null]]);
  db.prepare("insert into actions (id, run, account, operation, expires_at, status, asked_at) values ('a2', 1, 'm', 'send', 2, 'pending', 1)").run();
  assert.equal((db.prepare("select continued from actions where id = 'a2'").get() as any).continued, 0, "a new one will");
});

test("step 32 (W-ASK, 6 December 2026): the messages of before are about no widget; a new one keeps its widgets, and they go with its conversation", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 10));
  assert.equal(version(old), 31);
  old.prepare("insert into conversations (harness, title, started_at) values ('claude code', 'Hi', 1)").run();
  old.prepare("insert into messages (conversation, run, text, sent_at) values (1, 1, 'hi', 1)").run();
  old.close();

  const db = openStore(home, STEPS.slice(0, 11));
  t.after(() => db.close());
  assert.equal(version(db), 32);
  const talks = conversations(db, home);
  assert.deepEqual(talks.messages(1).map((m) => [m.text, m.widgets]), [["hi", []]]);
  const widget = { tile: 4, placement: 7, name: "Your morning", text: false, canvas: "Morning", sources: ["Google Calendar, anna@example.com"], problem: null, result: null, shows: null, picture: null, width: null, height: null };
  const sent = talks.message(1, 2, "Can it show the time?", 2, {}, [widget]);
  talks.drawn(sent, 0, { shows: "Your morning · 09:00", picture: "UE5H", width: 416, height: 388 });
  assert.deepEqual(talks.messages(1).at(-1)!.widgets, [{ ...widget, shows: "Your morning · 09:00", picture: true, width: 416, height: 388 }]);
  assert.equal(talks.widget(sent, 0)?.picture, "UE5H");
});

test("step 33 (pending messages): no message waits in a conversation of before, and no account's source is known; a new one waits and goes with its conversation", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 11));
  assert.equal(version(old), 32);
  old.prepare("insert into conversations (harness, title, started_at) values ('claude code', 'Hi', 1)").run();
  old.prepare("insert into messages (conversation, run, text, sent_at) values (1, 1, 'hi', 1)").run();
  old.prepare("insert into message_widgets (message, seq, tile, placement, name, text_widget, sources) values (1, 0, 4, 7, 'Your morning', 0, '[]')").run();
  old.close();

  const db = openStore(home, STEPS.slice(0, 12));
  t.after(() => db.close());
  assert.equal(version(db), 33);
  const talks = conversations(db, home);
  assert.equal(talks.waiting(1), undefined);
  assert.deepEqual(db.prepare("select * from account_sources").all(), []);
  talks.wait(1, { text: "And tomorrow?", sentAt: 2, canvas: null, look: null, asked: null }, 2);
  assert.deepEqual(talks.waiting(1), { text: "And tomorrow?", sentAt: 2, canvas: null, look: null, asked: null });
  talks.remove(1);
  assert.deepEqual([db.prepare("select * from waiting_messages").all(), db.prepare("select * from message_widgets").all()], [[], []]);
});

test("step 34 (widget settings, 7 December 2026): an agent run's role goes from the tasks and the task proposals' tasks, which then parse; a proposal of before changes no settings", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 12));
  assert.equal(version(old), 33);
  const agent = { name: "dig", kind: "agent run", what: { prompt: "Read the busiest thread.", role: "assistant" }, accounts: ["a"], when: "by hand", limits: { turns: 30, seconds: 600, harnessRunsPerDay: 100 }, on: true };
  const fixed = { name: "mail", kind: "fixed run", what: { steps: [{ id: "mail", account: "a", operation: "newest-mails" }] }, accounts: ["a"], when: "by hand", limits: { turns: 30, seconds: 600, harnessRunsPerDay: 100 }, on: true };
  for (const task of [agent, fixed]) old.prepare("insert into tasks (name, task, added_at) values (?, ?, 1)").run(task.name, JSON.stringify(task));
  old.prepare("insert into proposals (change, name, task, from_task, from_run, at) values ('change', 'dig', ?, 'conversation 1', 1, 1)").run(JSON.stringify(agent));
  old.prepare("insert into proposals (change, name, task, from_task, from_run, at) values ('off', 'mail', null, 'conversation 1', 1, 1)").run();
  old.close();

  const db = openStore(home, STEPS.slice(0, 13));
  t.after(() => db.close());
  assert.equal(version(db), 34);
  const tasks = db.prepare("select task from tasks order by name").all().map((r: any) => JSON.parse(r.task));
  assert.deepEqual(tasks, [{ ...agent, what: { prompt: agent.what.prompt } }, fixed], "the role gone, any other task as it was");
  for (const task of tasks) parseTask(task, 1);
  const proposals = db.prepare("select task, settings from proposals order by id").all() as Array<{ task: string | null; settings: string | null }>;
  assert.deepEqual(proposals.map((p) => [p.task && JSON.parse(p.task).what, p.settings]), [[{ prompt: agent.what.prompt }, null], [null, null]]);
});

test("step 35 (V21, 8 December 2026): a store of before has no checks of the gallery's widgets; one pass's are kept in one row", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 13));
  assert.equal(version(old), 34);
  old.close();

  const db = openStore(home, STEPS.slice(0, 14));
  t.after(() => db.close());
  assert.equal(version(db), 35);
  assert.deepEqual(db.prepare("select * from gallery_checks").all(), []);
  db.prepare("insert into gallery_checks (id, serial, checks, changed_at, changes) values (1, 21, '{}', 5, 1)").run();
  assert.throws(() => db.prepare("insert into gallery_checks (id, serial, checks, changed_at, changes) values (2, 22, '{}', 6, 1)").run(), /CHECK constraint/);
});

test("step 36 (K4, 8 December 2026): a store of before keeps its canvases, each for nothing named; own photos and the city are kept", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 14));
  assert.equal(version(old), 35);
  old.prepare("insert into canvases (name, wall, text_colour, position, changed_at) values ('Morning', '{\"photo\":\"denali\"}', '#ffffff', 0, 1)").run();
  old.close();

  const db = openStore(home, STEPS.slice(0, 15));
  t.after(() => db.close());
  assert.equal(version(db), 36);
  assert.deepEqual({ ...db.prepare("select name, wall, purpose from canvases").get() }, { name: "Morning", wall: '{"photo":"denali"}', purpose: null });
  db.prepare("insert into walls (photo, width, height, added_at) values (x'ffd8ff', 400, 320, 5)").run();
  assert.deepEqual({ ...db.prepare("select id, width, height from walls").get() }, { id: 1, width: 400, height: 320 });
  db.prepare("insert into person_city (id, city) values (1, 'Utrecht')").run();
  assert.throws(() => db.prepare("insert into person_city (id, city) values (2, 'Gouda')").run(), /CHECK constraint/);
});

test("step 37 (K4d, 8 December 2026): a store of before gets no item set aside and no item an AI step saw; one each is kept by its key", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 15));
  assert.equal(version(old), 36);
  old.close();

  const db = openStore(home, STEPS.slice(0, 16));
  t.after(() => db.close());
  assert.equal(version(db), 37);
  assert.equal((db.prepare("select count(*) as n from asides").get() as { n: number }).n, 0);
  db.prepare("insert into asides (task, key, back, action, status, expires_at, asked_at) values ('Inbox', 'k1', 'b', 'a1', 'pending', 10, 1)").run();
  assert.throws(() => db.prepare("insert into asides (task, key, back, action, status, expires_at, asked_at) values ('Inbox', 'k1', 'b', 'a2', 'pending', 10, 1)").run(), /UNIQUE|PRIMARY/);
  db.prepare("insert into ai_items (task, step, id, digest, words, value, at) values ('Triage', 'triage', 'm1', 'd', 'w', '\"Reply\"', 1)").run();
  assert.deepEqual({ ...db.prepare("select id, value from ai_items").get() }, { id: "m1", value: '"Reply"' });
});

test("step 38 (assistant-build, 8 December 2026): a store of before keeps its source proposals, each from the list; one the assistant wrote keeps its file", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 16));
  assert.equal(version(old), 37);
  old.prepare("insert into source_proposals (source, why, state, from_task, from_run, at) values ('weather', 'w', 'waiting', 'conversation 1', 1, 1)").run();
  old.close();

  const db = openStore(home, STEPS.slice(0, 17));
  t.after(() => db.close());
  assert.equal(version(db), 38);
  assert.deepEqual(rows(db, "select source, file from source_proposals"), [{ source: "weather", file: null }]);
  db.prepare("insert into source_proposals (source, why, state, from_task, from_run, at, file) values ('imported.lobsters', 'w', 'waiting', 'conversation 1', 2, 2, '{}')").run();
  assert.deepEqual(rows(db, "select source, file from source_proposals order by id"), [{ source: "weather", file: null }, { source: "imported.lobsters", file: "{}" }]);
});

test("step 39 (night2, 9 December 2026): a store of before keeps its runs, none of them an ask-again run", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 17));
  assert.equal(version(old), 38);
  old.prepare("insert into runs (task, trigger, kind, started_at) values ('Inbox', 'person', 'fixed run', 1)").run();
  old.close();

  const db = openStore(home, STEPS.slice(0, 18));
  t.after(() => db.close());
  assert.equal(version(db), 39);
  assert.deepEqual(rows(db, "select task, asked_again from runs"), [{ task: "Inbox", asked_again: 0 }]);
  db.prepare("insert into runs (task, trigger, kind, started_at, asked_again) values ('Inbox', 'person', 'fixed run', 2, 1)").run();
  assert.deepEqual(rows(db, "select asked_again from runs order by id"), [{ asked_again: 0 }, { asked_again: 1 }]);
});

test("step 40 (instructions-memory, 9 December 2026): a store of before keeps its conversations, none told a memory yet, and counts no change of memory", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 18));
  assert.equal(version(old), 39);
  old.prepare("insert into conversations (harness, title, started_at) values ('codex', 'Mail', 1)").run();
  old.close();

  const db = openStore(home, STEPS.slice(0, 19));
  t.after(() => db.close());
  assert.equal(version(db), 40);
  assert.deepEqual(rows(db, "select title, memory_told from conversations"), [{ title: "Mail", memory_told: null }]);
  assert.deepEqual(rows(db, "select * from memory_changes"), []);
});

test("step 41 (im-sealing, 9 December 2026): a store of before is plain at rest, and an engine with a key seals it on its first start", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 19));
  assert.equal(version(old), 40);
  old.prepare("insert into conversations (harness, title, started_at) values ('codex', 'Mail', 1)").run();
  old.close();

  const at41 = openStore(home, STEPS.slice(0, 20));
  assert.equal(version(at41), 41);
  assert.deepEqual(rows(at41, "select state from at_rest"), [{ state: "plain" }]);
  at41.close();

  const db = openStore(home);
  t.after(() => db.close());
  keepAtRest(db, home, randomBytes(32));
  assert.deepEqual(rows(db, "select state from at_rest"), [{ state: "sealed" }]);
  assert.notEqual((rows(db, "select title from conversations")[0] as { title: string }).title, "Mail");
});

test("step 42 (time-zone, 10 December 2026): a store of before has no time zone set; one is kept, sealed with the rest when the home encrypts", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 20));
  assert.equal(version(old), 41);
  old.close();

  const db = openStore(home, STEPS.slice(0, 21));
  t.after(() => db.close());
  assert.equal(version(db), 42);
  assert.deepEqual(rows(db, "select * from person_zone"), []);
  db.prepare("insert into person_zone (id, zone) values (1, 'Europe/Amsterdam')").run();
  assert.throws(() => db.prepare("insert into person_zone (id, zone) values (2, 'UTC')").run(), /CHECK constraint/);
  keepAtRest(db, home, randomBytes(32));
  assert.notEqual((rows(db, "select zone from person_zone")[0] as { zone: string }).zone, "Europe/Amsterdam");
});

test("step 43 (widgets-partial, 10 December 2026): a tile made from the gallery before names version 1 of its widget; other origins stay as they were", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 21));
  assert.equal(version(old), 42);
  const tile = JSON.stringify({ view: { type: "text", value: "x" } });
  old.prepare("insert into tiles (task, tile, origin, made_at) values (null, ?, ?, 1)").run(tile, JSON.stringify({ from: "gallery", widget: "weather" }));
  old.prepare("insert into tiles (task, tile, origin, made_at) values (null, ?, ?, 1)").run(tile, JSON.stringify({ from: "assistant" }));
  old.prepare("insert into tiles (task, tile, origin, made_at) values (null, ?, null, 1)").run(tile);
  old.close();

  const db = openStore(home, STEPS.slice(0, 22));
  t.after(() => db.close());
  assert.equal(version(db), 43);
  const origins = (rows(db, "select origin from tiles order by id") as Array<{ origin: string | null }>).map((r) => r.origin && JSON.parse(r.origin));
  assert.deepEqual(origins.slice(-3), [{ from: "gallery", widget: "weather", version: 1 }, { from: "assistant" }, null]);
});

test("step 44 (in-flight approvals): in-flight asks move from status asking to inflight, and existing tasks default since_run to 0", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 22));
  assert.equal(version(old), 43);
  old.prepare("insert into tasks (name, task, added_at) values ('mail', '{}', 1)").run();
  old.prepare("insert into actions (id, run, account, operation, expires_at, status, asked_at) values ('asking:1:1', 1, 'acc-1', 'send', 100, 'asking', 1)").run();
  old.prepare("insert into actions (id, run, account, operation, expires_at, status, asked_at) values ('act-1', 1, 'acc-1', 'send', 100, 'pending', 1)").run();
  old.close();

  const db = openStore(home, STEPS.slice(0, 23));
  t.after(() => db.close());
  assert.equal(version(db), 44);
  assert.deepEqual(rows(db, "select id, status from actions order by id"), [{ id: "act-1", status: "pending" }, { id: "asking:1:1", status: "inflight" }]);
  assert.deepEqual(rows(db, "select name, since_run from tasks"), [{ name: "mail", since_run: 0 }]);
});

test("step 45 (b1, 12 December 2026): a run of before is not quiet; a run by hand can be", (t) => {
  const home = tempHome(t);
  const old = openStore(home, STEPS.slice(0, 23));
  assert.equal(version(old), 44);
  old.prepare("insert into runs (task, trigger, kind, started_at) values ('Inbox', 'person', 'fixed run', 1)").run();
  old.close();

  const db = openStore(home, STEPS.slice(0, 24));
  t.after(() => db.close());
  assert.equal(version(db), 45);
  db.prepare("insert into runs (task, trigger, kind, started_at, quiet) values ('Inbox', 'person', 'fixed run', 2, 1)").run();
  assert.deepEqual(rows(db, "select started_at, quiet from runs order by id"), [{ started_at: 1, quiet: 0 }, { started_at: 2, quiet: 1 }]);
});
