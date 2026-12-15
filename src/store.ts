// The file is made readable by its owner only before SQLite opens it; SQLite gives its side files the same permissions.
import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import { homePaths } from "./home.ts";

export type Store = DatabaseSync;

/** SQLite cannot change the journal mode or `foreign_keys` inside a transaction, so a step does neither. */
export type Step = string | ((db: Store) => void);

const BASELINE = 21;

export const STEPS: readonly Step[] = [
  (db) => {
    const renamed = (text: string) => {
      const tile = JSON.parse(text);
      for (const at of [tile?.mapping, tile?.mapping?.row]) {
        if (at && typeof at === "object" && Object.hasOwn(at, "accent") && !Object.hasOwn(at, "hi")) {
          at.hi = at.accent;
          delete at.accent;
        }
      }
      return JSON.stringify(tile);
    };
    for (const table of ["tiles", "proposals"]) {
      const rows = db.prepare(`select id, tile from ${table} where tile is not null`).all() as Array<{ id: number; tile: string }>;
      const update = db.prepare(`update ${table} set tile = ? where id = ?`);
      for (const row of rows) {
        const after = renamed(row.tile);
        if (after !== row.tile) update.run(after, row.id);
      }
    }
  },
  (db) => {
    const COLUMNS: Record<string, number> = { wide: 16, medium: 12, narrow: 8 };
    const DAY = { x: 0, y: 0, w: 8, h: 3 };
    const CELLS: Record<string, Record<string, { w: number; h: number }>> = {
      small: { wide: { w: 2, h: 2 }, medium: { w: 3, h: 3 }, narrow: { w: 4, h: 4 } },
      wide: { wide: { w: 4, h: 2 }, medium: { w: 6, h: 3 }, narrow: { w: 8, h: 4 } },
      tall: { wide: { w: 2, h: 4 }, medium: { w: 3, h: 6 }, narrow: { w: 4, h: 8 } },
      medium: { wide: { w: 4, h: 4 }, medium: { w: 6, h: 6 }, narrow: { w: 8, h: 8 } },
    };
    const SIZES_OF: Record<string, string[]> = {
      figure: ["small", "wide", "medium"], headline: ["wide", "small", "medium"], rows: ["medium", "wide", "tall"], list: ["medium", "wide", "tall"], photo: ["medium", "small", "wide", "tall"],
    };
    type Place = { x: number; y: number; w: number; h: number };
    const hit = (a: Place, b: Place) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    const snapped = (form: string, shape: string, p: Place): Place => {
      const off = (size: string) => Math.abs(CELLS[size]![form]!.w - p.w) + Math.abs(CELLS[size]![form]!.h - p.h);
      const area = (size: string) => CELLS[size]![form]!.w * CELLS[size]![form]!.h;
      const size = [...(SIZES_OF[shape] ?? ["medium"])].sort((a, b) => off(a) - off(b) || area(b) - area(a))[0]!;
      const { w, h } = CELLS[size]![form]!;
      return { x: Math.max(0, Math.min(p.x, COLUMNS[form]! - w)), y: p.y, w, h };
    };
    const rows = db.prepare("select p.id, p.canvas, p.places, t.tile from placements p join tiles t on t.id = p.tile order by p.canvas, p.id").all() as Array<{ id: number; canvas: number; places: string; tile: string }>;
    const placesOf = new Map(rows.map((r) => [r.id, JSON.parse(r.places) as Record<string, Place>]));
    for (const canvas of new Set(rows.map((r) => r.canvas))) {
      const on = rows.filter((r) => r.canvas === canvas);
      for (const form of Object.keys(COLUMNS)) {
        const items = on.filter((r) => placesOf.get(r.id)![form]).map((r) => [r.id, snapped(form, JSON.parse(r.tile).shape, placesOf.get(r.id)![form]!)] as [number, Place]);
        const placed: Place[] = form === "wide" ? [DAY] : [];
        for (const [id, given] of items.sort(([a, p], [b, q]) => p.y - q.y || p.x - q.x || a - b)) {
          const p = { ...given };
          for (let at = placed.filter((o) => hit(p, o)); at.length; at = placed.filter((o) => hit(p, o))) p.y = Math.max(...at.map((o) => o.y + o.h));
          placesOf.get(id)![form] = p;
          placed.push(p);
        }
      }
    }
    const update = db.prepare("update placements set places = ? where id = ?");
    for (const r of rows) {
      const after = JSON.stringify(placesOf.get(r.id));
      if (after !== r.places) update.run(after, r.id);
    }
  },
  "create table attempts (key text primary key, answer text not null);",
  (db) => {
    const tile = JSON.stringify({ shape: "text", mapping: {
      big: [{ local: "greeting" }, { text: ", " }, { local: "name" }, { text: "." }],
      small: [{ local: "date" }, { text: " · " }, { local: "widgets" }],
    } });
    const BANNER: Record<string, { x: number; y: number; w: number; h: number }> = { wide: { x: 0, y: 0, w: 8, h: 3 }, medium: { x: 0, y: 0, w: 12, h: 3 }, narrow: { x: 0, y: 0, w: 8, h: 4 } };
    type Place = { x: number; y: number; w: number; h: number };
    const hit = (a: Place, b: Place) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    const at = Date.now();
    const update = db.prepare("update placements set places = ? where id = ?");
    for (const { id: canvas } of db.prepare("select id from canvases where removed = 0 order by id").all() as Array<{ id: number }>) {
      const on = (db.prepare("select id, places from placements where canvas = ? order by id").all(canvas) as Array<{ id: number; places: string }>)
        .map((r) => ({ id: r.id, before: r.places, places: JSON.parse(r.places) as Record<string, Place> }));
      for (const form of Object.keys(BANNER)) {
        const placed: Place[] = [BANNER[form]!];
        for (const r of [...on].sort((a, b) => a.places[form]!.y - b.places[form]!.y || a.places[form]!.x - b.places[form]!.x || a.id - b.id)) {
          const p = { ...r.places[form]! };
          for (let over = placed.filter((o) => hit(p, o)); over.length; over = placed.filter((o) => hit(p, o))) p.y = Math.max(...over.map((o) => o.y + o.h));
          r.places[form] = p;
          placed.push(p);
        }
      }
      for (const r of on) if (JSON.stringify(r.places) !== r.before) update.run(JSON.stringify(r.places), r.id);
      const { id } = db.prepare("insert into tiles (task, tile, origin, made_at) values (null, ?, null, ?) returning id").get(tile, at) as { id: number };
      db.prepare("insert into placements (canvas, tile, look, places) values (?, ?, 'clear', ?)").run(canvas, id, JSON.stringify(BANNER));
      db.prepare("update canvases set changed_at = ?, changes = changes + 1 where id = ?").run(at, canvas);
    }
  },
  "alter table proposals add column widget integer;",
  "delete from tiles where task is null and json_extract(tile, '$.shape') = 'text' and not exists (select 1 from placements where tile = tiles.id);",
  "alter table conversations drop column purpose;",
  (db) => {
    for (const table of ["tiles", "proposals"]) {
      if (db.prepare(`select 1 from ${table} where json_extract(tile, '$.shape') is not null limit 1`).get()) {
        throw new Error("it holds widgets of Your Canvas 0.0.23 or older, which this version no longer reads. Move it out of the home to start empty");
      }
    }
    db.exec("alter table proposals add column options text;");
  },
  `alter table proposals add column suggestion text;
   alter table messages add column suggests integer;
   create table widgets_added (
     id integer primary key autoincrement,
     conversation text not null,
     widget integer not null,
     task text not null,
     at integer not null,
     told integer not null default 0
   );`,
  `alter table actions add column continued integer not null default 0;
   update actions set continued = 1;
   alter table messages add column continues text;`,
  `create table message_widgets (
     message integer not null,
     seq integer not null,
     tile integer not null,
     placement integer not null,
     name text not null,
     text_widget integer not null,
     canvas text,
     sources text not null,
     problem text,
     result text,
     shows text,
     picture text,
     width integer,
     height integer,
     primary key (message, seq)
   );`,
  `create table waiting_messages (
     conversation integer primary key,
     state text not null check (state in ('waiting', 'started', 'taken back')),
     text text,
     sent_at integer,
     canvas integer,
     look text,
     asked text,
     message integer,
     run integer,
     changed_at integer not null,
     changes integer not null
   );
   create table account_sources (
     account text primary key,
     source text not null
   );`,
  (db) => {
    for (const table of ["tasks", "proposals"]) {
      const rows = db.prepare(`select rowid as id, task from ${table} where task is not null`).all() as Array<{ id: number; task: string }>;
      const update = db.prepare(`update ${table} set task = ? where rowid = ?`);
      for (const row of rows) {
        const task = JSON.parse(row.task);
        if (task?.kind !== "agent run" || !task.what || typeof task.what !== "object" || !Object.hasOwn(task.what, "role")) continue;
        delete task.what.role;
        update.run(JSON.stringify(task), row.id);
      }
    }
    db.exec("alter table proposals add column settings text;");
  },
  `create table gallery_checks (
     id integer primary key check (id = 1),
     serial integer not null,
     checks text not null,
     changed_at integer not null,
     changes integer not null
   );`,
  `alter table canvases add column purpose text;
   create table walls (
     id integer primary key autoincrement,
     photo blob not null,
     width integer not null,
     height integer not null,
     added_at integer not null
   );
   create table person_city (
     id integer primary key check (id = 1),
     city text
   );`,
  `create table asides (
     task text not null,
     key text not null,
     back text not null,
     action text not null,
     status text not null,
     expires_at integer not null,
     asked_at integer not null,
     status_at integer,
     primary key (task, key)
   );
   create index asides_action on asides (action);
   create table ai_items (
     task text not null,
     step text not null,
     id text not null,
     digest text not null,
     words text not null,
     value text,
     at integer not null,
     primary key (task, step, id)
   );`,
  "alter table source_proposals add column file text;",
  "alter table runs add column asked_again integer not null default 0;",
  `alter table conversations add column memory_told text;
   create table memory_changes (
     id integer primary key check (id = 1),
     changed_at integer not null,
     changes integer not null
   );`,
  `create table at_rest (
     id integer primary key check (id = 1),
     state text not null check (state in ('plain', 'sealing', 'sealed'))
   );
   insert into at_rest (id, state) values (1, 'plain');`,
  `create table person_zone (
     id integer primary key check (id = 1),
     zone text
   );`,
  `update tiles set origin = json_set(origin, '$.version', 1) where origin is not null and json_extract(origin, '$.from') = 'gallery';`,
  `update actions set status = 'inflight' where status = 'asking' and id like 'asking:%';
   alter table tasks add column since_run integer not null default 0;`,
  `alter table runs add column quiet integer not null default 0;`,
];

export function inOne<T>(db: Store, write: () => T): T {
  if (db.isTransaction) return write();
  db.exec("begin");
  try {
    const done = write();
    db.exec("commit");
    return done;
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
}

export const SCHEMA_VERSION = BASELINE + STEPS.length;

const SCHEMA = `
create table tasks (
  name text primary key,
  task text not null,
  added_at integer not null,
  pin text,
  -- The person switched it off, so placing its tile does not switch it on again.
  off_by_hand integer not null default 0
);
create table runs (
  id integer primary key autoincrement,
  task text not null,
  trigger text not null,
  kind text not null,
  started_at integer not null,
  ended_at integer,
  outcome text,
  operations text not null default '[]',
  addresses text not null default '[]',
  less_shielded text not null default '[]',
  tools_left text not null default '[]',
  check_counts text,
  due_at integer,
  missed integer not null default 0,
  due_times integer not null default 0,
  turns integer,
  queued integer,
  harness_at integer,
  limit_nearly text,
  notes_changed integer not null default 0,
  result_set integer not null default 0,
  queued_at integer,
  -- The model and effort it asked its harness for, and the model that answered (src/log.ts).
  model text,
  effort text,
  answered_by text,
  -- The harness it went to, the effort its model calls carried, and the one it went to in place of the default.
  harness text,
  effort_sent text,
  switched_from text,
  switched_at integer
);
create table schedules (
  task text primary key,
  saved_at integer not null,
  handled_until integer not null,
  owed_since integer,
  owed_missed integer not null default 0
);
create table results (
  task text primary key,
  run integer not null,
  at integer not null,
  markdown text not null,
  json text
);
create table notes (
  task text primary key,
  text text not null
);
-- A task proposal may carry a tile, made when the person says yes.
create table proposals (
  id integer primary key autoincrement,
  change text not null,
  name text not null,
  task text,
  from_task text not null,
  from_run integer not null,
  at integer not null,
  tile text
);
-- The actions runs asked for: a digest of the input (SHA-256 over its canonical JSON, never the input), so the same
-- action is not asked twice; for an ask on its way, the run token it was sent with ("token:<id>").
create table actions (
  id text primary key,
  run integer not null,
  account text not null,
  operation text not null,
  expires_at integer not null,
  status text not null,
  asked_at integer not null,
  status_at integer,
  input_digest text,
  asked_by text
);
create table limits (
  harness text primary key,
  back_at integer not null
);
create table checks (
  task text primary key,
  words text not null,
  items text not null
);
-- Conversations (src/conversations.ts): each with its harness, the harness's own session id and what it was for
-- (until step 28); the person's messages, each with its run and the harness's answer; and the parts of each answer as
-- they came, the stream of events' source for them.
create table conversations (
  id integer primary key autoincrement,
  harness text not null,
  title text,
  session text,
  started_at integer not null,
  purpose text
);
create table messages (
  id integer primary key autoincrement,
  conversation integer not null,
  run integer not null,
  text text not null,
  sent_at integer not null,
  answer text
);
create table message_parts (
  message integer not null,
  seq integer not null,
  at integer not null,
  part text not null,
  primary key (message, seq)
);
-- Canvases, tiles and placements (src/canvases.ts); a removed canvas stays marked, for the stream of events. A tile
-- on no canvas stays, in the Library: where it came from, when it was made, when it left its last canvas. A
-- placement's places on the three layouts of the free grid (@yourcanvas/protocol/widget/grid).
create table canvases (
  id integer primary key autoincrement,
  name text not null,
  wall text not null,
  text_colour text not null,
  position integer not null,
  changed_at integer not null,
  changes integer not null default 1,
  removed integer not null default 0
);
create table tiles (
  id integer primary key autoincrement,
  task text,
  tile text not null,
  origin text,
  made_at integer not null,
  left_at integer
);
create table placements (
  id integer primary key autoincrement,
  canvas integer not null,
  tile integer not null,
  look text not null,
  places text not null default '{}',
  unique (canvas, tile)
);
-- Each harness its own choice of model and effort (src/assistant.ts), and whether it can run as last seen.
create table choices (
  harness text primary key,
  model text,
  effort text,
  typed integer not null default 0,
  changed_at integer
);
create table can_run (
  harness text primary key,
  why text,
  until integer,
  changed_at integer,
  changes integer not null default 0
);
-- The default assistant, one row: a harness, what its runs do when it cannot run, and when the person set it.
create table default_assistant (
  id integer primary key check (id = 1),
  harness text not null,
  cannot_run text not null,
  switch_to text,
  changed_at integer not null
);
-- Source proposals (src/source-proposals.ts): an assistant's proposal to add a source from the connection engine's
-- catalogue, waiting for the person, then added or declined; one waits per source.
create table source_proposals (
  id integer primary key autoincrement,
  source text not null,
  why text not null,
  state text not null check (state in ('waiting', 'added', 'declined')),
  from_task text not null,
  from_run integer not null,
  at integer not null,
  settled_at integer,
  told integer not null default 0
);
create unique index source_proposals_one_waiting on source_proposals (source) where state = 'waiting';
-- What the person wants to be called (src/person-name.ts), one row: null once cleared; when it last changed, for the
-- stream of events ("name changed").
create table person_name (
  id integer primary key check (id = 1),
  name text,
  changed_at integer not null,
  changes integer not null
);
-- When the Library last changed (src/canvases.ts), one row: the stream of events reads it ("library changed").
create table library (
  id integer primary key check (id = 1),
  changed_at integer not null,
  changes integer not null
);
-- Indexes: the stream of events looks at each change for what came at or after a time (src/events.ts),
-- the log reads a task's runs and a run's actions, a conversation reads its messages; the tables they read grow with
-- every run and message. A nullable time's index leaves out the rows without one, and the open runs have their own.
create index runs_task on runs (task, id);
create index runs_open on runs (id) where outcome is null;
create index runs_started on runs (started_at);
create index runs_queued on runs (queued_at) where queued_at is not null;
create index runs_harness on runs (harness_at) where harness_at is not null;
create index runs_ended on runs (ended_at) where ended_at is not null;
create index runs_switched on runs (switched_at) where switched_at is not null;
create index actions_run on actions (run);
create index actions_asked on actions (asked_at);
create index actions_status on actions (status_at) where status_at is not null;
create index messages_conversation on messages (conversation, id);
create index message_parts_at on message_parts (at);
`;

export function openStore(home: string, steps: readonly Step[] = STEPS): Store {
  const file = homePaths(home).database;
  const newest = BASELINE + steps.length;
  closeSync(openSync(file, "a", 0o600));
  const db = new DatabaseSync(file, { timeout: 5000 });
  try {
    db.exec("begin immediate");
    const { user_version: at } = db.prepare("pragma user_version").get() as { user_version: number };
    const empty = at === 0 && (db.prepare("select count(*) as n from sqlite_schema").get() as { n: number }).n === 0;
    if (!empty && (at < BASELINE || at > newest)) {
      throw new Plain(`The store ${file} was made by another version of the engine and is not read: move it out of the home to start empty.`);
    }
    if (empty) db.exec(SCHEMA);
    const from = empty ? BASELINE : at;
    for (let version = from; version < newest; version++) {
      const step = steps[version - BASELINE];
      try {
        if (typeof step === "string") db.exec(step);
        else step(db);
      } catch (error) {
        throw new Plain(`The store ${file} could not be brought from version ${version} to ${version + 1} and is left as it was: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (empty || from < newest) db.exec(`pragma user_version = ${newest}`);
    db.exec("commit");
    db.exec("pragma journal_mode = wal");
  } catch (error) {
    if (db.isTransaction) db.exec("rollback");
    db.close();
    throw error;
  }
  return db;
}
