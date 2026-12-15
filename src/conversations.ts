import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { SESSION, SESSION_SEALED, sealerOf } from "./at-rest.ts";
import { homePaths } from "./home.ts";
import { inOne, type Store } from "./store.ts";
import type { Harness } from "./tasks.ts";
import type { Told } from "./memory.ts";

export const conversationName = (id: number) => `conversation ${id}`;

export type Part =
  | { kind: "text"; text: string }
  | { kind: "tool call"; tool: string; engine?: "connection engine" | "assistant engine"; operation?: string; account?: string }
  | { kind: "question"; question: string; choices: string[]; recommended: boolean }
  | { kind: "action"; action: string }
  | { kind: "proposal"; proposal: number }
  | { kind: "source proposal"; proposal: number; source: string; why: string; written?: true }
  | { kind: "mcp proposal"; address: string; why: string }
  | { kind: "instructions proposal"; proposal: number }
  | { kind: "memory proposal"; proposal: number }
  | { kind: "remembered"; fact: number };

export interface Conversation {
  id: number;
  harness: Harness;
  title: string | null;
  startedAt: number;
  session: string | null;
}

export interface AskedWidget {
  tile: number;
  placement: number;
  name: string;
  text: boolean;
  canvas: string | null;
  sources: string[];
  problem: string | null;
  result: string | null;
  shows: string | null;
  picture: string | null;
  width: number | null;
  height: number | null;
}

interface Message {
  id: number;
  run: number;
  text: string;
  suggests: number | null;
  continues: string | null;
  sentAt: number;
  answer: string | null;
  parts: Array<{ at: number; part: Part }>;
  widgets: Array<Omit<AskedWidget, "picture"> & { picture: boolean }>;
}

export interface Waiting {
  text: string;
  sentAt: number;
  canvas: number | null;
  look: "glass" | "paper" | null;
  asked: unknown;
}

export interface Conversations {
  start(harness: Harness, title: string | null, at: number): Conversation;
  get(id: number): Conversation | undefined;
  list(): Conversation[];
  messages(id: number): Message[];
  count(id: number): number;
  lastAt(id: number): number | null;
  lastRun(id: number): number | undefined;
  remove(id: number): void;
  message(conversation: number, run: number, text: string, at: number, from?: { suggests?: number; continues?: string }, widgets?: AskedWidget[]): number;
  drawn(message: number, seq: number, drawing: { shows: string; picture: string; width: number; height: number }): void;
  widget(message: number, seq: number): AskedWidget | undefined;
  part(message: number, part: Part, at: number): void;
  writing(message: number, text: string, at: number): void;
  answer(message: number, text: string): void;
  session(conversation: number, id: string): void;
  moved(conversation: number, harness: Harness): void;
  waiting(conversation: number): Waiting | undefined;
  wait(conversation: number, waiting: Waiting, at: number): void;
  settled(conversation: number, at: number, started?: { message: number; run: number }): void;
  told(conversation: number): Told;
  tell(conversation: number, told: Told): void;
}

type WidgetRow = { tile: number; placement: number; name: string; text_widget: number; canvas: string | null; sources: string; problem: string | null; result: string | null; shows: string | null; picture: string | null; width: number | null; height: number | null };
const WIDGET_COLUMNS = "tile, placement, name, text_widget, canvas, sources, problem, result, shows, picture, width, height";

type ConversationRow = { id: number; harness: Harness; title: string | null; session: string | null; started_at: number };

export const WRITING_EVERY = 250;

export function conversations(db: Store, home: string, changed: () => void = () => {}): Conversations {
  const growing = new Map<number, { seq: number; at: number }>();
  const sealer = sealerOf(db);
  const toConversation = (r: ConversationRow): Conversation => ({ id: r.id, harness: r.harness, title: sealer.out("conversations", "title", r.title), startedAt: r.started_at, session: r.session });
  const toWidget = (r: WidgetRow): AskedWidget => ({
    tile: r.tile, placement: r.placement, name: r.name, text: r.text_widget === 1, canvas: r.canvas, sources: JSON.parse(r.sources),
    problem: sealer.out("message_widgets", "problem", r.problem), result: sealer.out("message_widgets", "result", r.result), shows: sealer.out("message_widgets", "shows", r.shows),
    picture: sealer.out("message_widgets", "picture", r.picture), width: r.width, height: r.height,
  });
  const partIn = (part: string) => sealer.in("message_parts", "part", part);
  return {
    start(harness, title, at) {
      const row = db.prepare("insert into conversations (harness, title, started_at) values (?, ?, ?) returning *").get(harness, sealer.in("conversations", "title", title), at) as ConversationRow;
      rmSync(conversationFolder(home, row.id), { recursive: true, force: true });
      return toConversation(row);
    },
    get(id) {
      const row = db.prepare("select * from conversations where id = ?").get(id) as ConversationRow | undefined;
      return row && toConversation(row);
    },
    list() {
      return (db.prepare("select * from conversations order by id").all() as unknown as ConversationRow[]).map(toConversation);
    },
    messages(id) {
      const rows = db.prepare("select id, run, text, suggests, continues, sent_at, answer from messages where conversation = ? order by id").all(id) as Array<{ id: number; run: number; text: string; suggests: number | null; continues: string | null; sent_at: number; answer: string | null }>;
      const parts = db.prepare("select at, part from message_parts where message = ? order by seq");
      const widgets = db.prepare("select tile, placement, name, text_widget, canvas, sources, problem, null as result, shows, null as picture, width, height, picture is not null as drawn from message_widgets where message = ? order by seq");
      return rows.map((m) => ({
        id: m.id, run: m.run, text: sealer.out("messages", "text", m.text), suggests: m.suggests, continues: m.continues, sentAt: m.sent_at, answer: sealer.out("messages", "answer", m.answer),
        parts: (parts.all(m.id) as Array<{ at: number; part: string }>).map((p) => ({ at: p.at, part: JSON.parse(sealer.out("message_parts", "part", p.part)) })),
        widgets: (widgets.all(m.id) as Array<WidgetRow & { drawn: number }>).map((r) => {
          const { picture: _, ...rest } = toWidget({ ...r, picture: null });
          return { ...rest, picture: r.drawn === 1 };
        }),
      }));
    },
    count(id) {
      return (db.prepare("select count(*) as n from messages where conversation = ?").get(id) as { n: number }).n;
    },
    lastAt(id) {
      return (db.prepare("select max(sent_at) as at from messages where conversation = ?").get(id) as { at: number | null }).at;
    },
    lastRun(id) {
      return (db.prepare("select run from messages where conversation = ? order by id desc limit 1").get(id) as { run: number } | undefined)?.run;
    },
    remove(id) {
      db.prepare("delete from message_parts where message in (select id from messages where conversation = ?)").run(id);
      db.prepare("delete from message_widgets where message in (select id from messages where conversation = ?)").run(id);
      db.prepare("delete from messages where conversation = ?").run(id);
      db.prepare("delete from waiting_messages where conversation = ?").run(id);
      db.prepare("delete from conversations where id = ?").run(id);
      rmSync(conversationFolder(home, id), { recursive: true, force: true });
    },
    message(conversation, run, text, at, from = {}, widgets = []) {
      return inOne(db, () => {
        const id = (db.prepare("insert into messages (conversation, run, text, sent_at, suggests, continues) values (?, ?, ?, ?, ?, ?) returning id")
          .get(conversation, run, sealer.in("messages", "text", text), at, from.suggests ?? null, from.continues ?? null) as { id: number }).id;
        growing.delete(id);
        const add = db.prepare(`insert into message_widgets (message, seq, tile, placement, name, text_widget, canvas, sources, problem, result, shows, picture, width, height)
          values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        widgets.forEach((w, seq) => add.run(id, seq, w.tile, w.placement, w.name, w.text ? 1 : 0, w.canvas, JSON.stringify(w.sources), sealer.in("message_widgets", "problem", w.problem),
          sealer.in("message_widgets", "result", w.result), sealer.in("message_widgets", "shows", w.shows), sealer.in("message_widgets", "picture", w.picture), w.width, w.height));
        return id;
      });
    },
    drawn(message, seq, { shows, picture, width, height }) {
      db.prepare("update message_widgets set shows = ?, picture = ?, width = ?, height = ? where message = ? and seq = ?").run(sealer.in("message_widgets", "shows", shows), sealer.in("message_widgets", "picture", picture), width, height, message, seq);
      changed();
    },
    widget(message, seq) {
      const row = db.prepare(`select ${WIDGET_COLUMNS} from message_widgets where message = ? and seq = ?`).get(message, seq) as WidgetRow | undefined;
      return row && toWidget(row);
    },
    part(message, part, at) {
      const writ = growing.get(message);
      growing.delete(message);
      if (writ && part.kind === "text") {
        db.prepare("update message_parts set at = ?, part = ? where message = ? and seq = ?").run(at, partIn(JSON.stringify(part)), message, writ.seq);
        return changed();
      }
      db.prepare("insert into message_parts (message, seq, at, part) values (?, (select count(*) from message_parts where message = ?), ?, ?)").run(message, message, at, partIn(JSON.stringify(part)));
      changed();
    },
    writing(message, text, at) {
      const writ = growing.get(message);
      if (writ && at - writ.at < WRITING_EVERY) return;
      const part = partIn(JSON.stringify({ kind: "text", text }));
      if (writ) db.prepare("update message_parts set at = ?, part = ? where message = ? and seq = ?").run(at, part, message, writ.seq);
      else {
        const { seq } = db.prepare("insert into message_parts (message, seq, at, part) values (?, (select count(*) from message_parts where message = ?), ?, ?) returning seq")
          .get(message, message, at, part) as { seq: number };
        growing.set(message, { seq, at });
      }
      if (writ) writ.at = at;
      changed();
    },
    answer(message, text) {
      db.prepare("update messages set answer = ? where id = ?").run(sealer.in("messages", "answer", text), message);
    },
    session(conversation, id) {
      db.prepare("update conversations set session = ? where id = ?").run(id, conversation);
    },
    moved(conversation, harness) {
      db.prepare("update conversations set harness = ?, session = null, memory_told = null where id = ?").run(harness, conversation);
      for (const name of [SESSION, SESSION_SEALED]) rmSync(path.join(conversationFolder(home, conversation), name), { recursive: true, force: true });
    },
    waiting(conversation) {
      const row = db.prepare("select text, sent_at, canvas, look, asked from waiting_messages where conversation = ? and state = 'waiting'").get(conversation) as
        { text: string; sent_at: number; canvas: number | null; look: "glass" | "paper" | null; asked: string | null } | undefined;
      return row && { text: sealer.out("waiting_messages", "text", row.text), sentAt: row.sent_at, canvas: row.canvas, look: row.look, asked: row.asked === null ? null : JSON.parse(sealer.out("waiting_messages", "asked", row.asked)) };
    },
    wait(conversation, { text, sentAt, canvas, look, asked }, at) {
      db.prepare(`insert into waiting_messages (conversation, state, text, sent_at, canvas, look, asked, message, run, changed_at, changes)
                  values (?, 'waiting', ?, ?, ?, ?, ?, null, null, ?, 1)
                  on conflict (conversation) do update set state = 'waiting', text = excluded.text, sent_at = excluded.sent_at, canvas = excluded.canvas,
                    look = excluded.look, asked = excluded.asked, message = null, run = null, changed_at = excluded.changed_at, changes = changes + 1
                  where state != 'waiting'`)
        .run(conversation, sealer.in("waiting_messages", "text", text), sentAt, canvas, look, asked === null || asked === undefined ? null : sealer.in("waiting_messages", "asked", JSON.stringify(asked)), at);
      changed();
    },
    settled(conversation, at, started) {
      db.prepare(`update waiting_messages set state = ?, text = null, sent_at = null, canvas = null, look = null, asked = null, message = ?, run = ?,
                    changed_at = ?, changes = changes + 1 where conversation = ? and state = 'waiting'`)
        .run(started ? "started" : "taken back", started?.message ?? null, started?.run ?? null, at, conversation);
      changed();
    },
    told(conversation) {
      const kept = (db.prepare("select memory_told from conversations where id = ?").get(conversation) as { memory_told: string | null } | undefined)?.memory_told;
      return kept ? JSON.parse(kept) : {};
    },
    tell(conversation, told) {
      db.prepare("update conversations set memory_told = ? where id = ?").run(JSON.stringify(told), conversation);
    },
  };
}

export const conversationFolder = (home: string, id: number) => path.join(homePaths(home).conversations, String(id));

export { SESSION };

export function ownFolder(base: string, ...parts: string[]): string {
  let at = base;
  for (const part of parts) {
    at = path.join(at, part);
    let real = false;
    try {
      real = lstatSync(at).isDirectory();
    } catch {
    }
    if (!real) {
      rmSync(at, { recursive: true, force: true });
      mkdirSync(at, { mode: 0o700 });
    }
  }
  return at;
}

export function realFile(base: string, ...parts: string[]): boolean {
  let at = base;
  for (const [i, part] of parts.entries()) {
    at = path.join(at, part);
    try {
      const stat = lstatSync(at);
      if (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function realNames(base: string, ...parts: string[]): string[] {
  let at = base;
  for (const part of parts) {
    at = path.join(at, part);
    try {
      if (!lstatSync(at).isDirectory()) return [];
    } catch {
      return [];
    }
  }
  return readdirSync(at);
}

export function freshScratch(folder: string): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(folder)) if (name !== SESSION && name !== SESSION_SEALED) rmSync(path.join(folder, name), { recursive: true, force: true });
  for (const name of [SESSION, SESSION_SEALED]) {
    const at = path.join(folder, name);
    let fits = true;
    try {
      const stat = lstatSync(at);
      fits = name === SESSION ? stat.isDirectory() : stat.isFile();
    } catch {
    }
    if (!fits) rmSync(at, { recursive: true, force: true });
  }
}
