import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { seal, unseal, writeWhole } from "@yourcanvas/protocol/sealed";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import { homePaths } from "./home.ts";
import type { Store } from "./store.ts";

export const SEALED_COLUMNS = {
  conversations: ["title"],
  messages: ["text", "answer"],
  message_parts: ["part"],
  message_widgets: ["problem", "result", "shows", "picture"],
  waiting_messages: ["text", "asked"],
  proposals: ["task", "tile", "options", "suggestion", "settings"],
  source_proposals: ["why", "file"],
  person_name: ["name"],
  person_city: ["city"],
  person_zone: ["zone"],
} as const;

type Table = keyof typeof SEALED_COLUMNS;
type Column<T extends Table> = (typeof SEALED_COLUMNS)[T][number];

export interface Sealer {
  in<T extends Table>(table: T, column: Column<T>, value: string): string;
  in<T extends Table>(table: T, column: Column<T>, value: string | null): string | null;
  out<T extends Table>(table: T, column: Column<T>, value: string): string;
  out<T extends Table>(table: T, column: Column<T>, value: string | null): string | null;
}

const role = (table: string, column: string) => `engine.db ${table}.${column}`;

const sealerFor = (key: Buffer | undefined): Sealer => ({
  in: (table: string, column: string, value: string | null) => (key && value !== null ? seal(key, role(table, column), value) : value),
  out: (table: string, column: string, value: string | null) => (key && value !== null ? unseal(key, role(table, column), value).toString("utf8") : value),
}) as Sealer;

const sealers = new WeakMap<Store, Sealer>();
const PLAIN = sealerFor(undefined);

export const sealerOf = (db: Store): Sealer => sealers.get(db) ?? PLAIN;

type State = "plain" | "sealing" | "sealed";
const stateOf = (db: Store) => (db.prepare("select state from at_rest where id = 1").get() as { state: State }).state;
const setState = (db: Store, state: State) => db.prepare("update at_rest set state = ? where id = 1").run(state);

function convertColumns(db: Store, change: (table: string, column: string, value: string) => string): void {
  for (const [table, columns] of Object.entries(SEALED_COLUMNS)) {
    for (const column of columns) {
      const update = db.prepare(`update ${table} set ${column} = ? where rowid = ?`);
      for (const row of db.prepare(`select rowid as id, ${column} as value from ${table} where ${column} is not null`).all() as Array<{ id: number; value: string }>) {
        update.run(change(table, column, row.value), row.id);
      }
    }
  }
}

export function sealStore(db: Store, key: Buffer): void {
  db.exec("pragma secure_delete = on");
  if (stateOf(db) === "plain") {
    db.exec("begin immediate");
    try {
      convertColumns(db, (table, column, value) => {
        const sealed = seal(key, role(table, column), value);
        if (unseal(key, role(table, column), sealed).toString("utf8") !== value) throw new Error(`${table}.${column} did not read back as it was sealed`);
        return sealed;
      });
      for (const row of db.prepare("select id, memory_told from conversations where memory_told is not null").all() as Array<{ id: number; memory_told: string }>) {
        const kept = JSON.parse(row.memory_told) as Record<string, unknown>;
        if ("name" in kept || "city" in kept) {
          delete kept.name;
          delete kept.city;
          db.prepare("update conversations set memory_told = ? where id = ?").run(JSON.stringify(kept), row.id);
        }
      }
      setState(db, "sealing");
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }
  if (stateOf(db) === "sealing") {
    db.exec("vacuum");
    const { busy } = db.prepare("pragma wal_checkpoint(truncate)").get() as { busy: number };
    if (busy !== 0) throw new Error("engine.db is in use, so its old pages could not be cleared");
    setState(db, "sealed");
    db.prepare("pragma wal_checkpoint(truncate)").get();
  }
}

export function openStoreColumns(db: Store, key: Buffer): void {
  if (stateOf(db) === "plain") return;
  db.exec("begin immediate");
  try {
    convertColumns(db, (table, column, value) => unseal(key, role(table, column), value).toString("utf8"));
    setState(db, "plain");
    db.exec("commit");
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
}

export const SESSION = "session";
export const SESSION_SEALED = "session.sealed";
const sessionRole = (conversation: number) => `conversation ${conversation} session`;

const realDirectory = (at: string) => {
  try {
    return lstatSync(at).isDirectory();
  } catch {
    return false;
  }
};
const realFile = (at: string) => {
  try {
    return lstatSync(at).isFile();
  } catch {
    return false;
  }
};

type Entry = { path: string; folder: true } | { path: string; data: string };

function packedWithoutLinks(folder: string): string {
  const entries: Entry[] = [];
  const walk = (at: string, rel: string) => {
    for (const name of readdirSync(at).sort()) {
      const full = path.join(at, name);
      const inside = rel ? `${rel}/${name}` : name;
      const stat = lstatSync(full);
      if (stat.isDirectory()) {
        entries.push({ path: inside, folder: true });
        walk(full, inside);
      } else if (stat.isFile()) entries.push({ path: inside, data: readFileSync(full).toString("base64") });
    }
  };
  walk(folder, "");
  return JSON.stringify({ format: 1, entries });
}

const onDisk = (at: string) => {
  const fd = openSync(at, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

function unpackedAndSynced(text: string, into: string): void {
  const { format, entries } = JSON.parse(text) as { format: number; entries: Entry[] };
  if (format !== 1 || !Array.isArray(entries)) throw new Error("the sealed session is not of a format this engine reads");
  mkdirSync(into, { mode: 0o700 });
  const folders = [into];
  for (const e of entries) {
    const parts = typeof e.path === "string" ? e.path.split("/") : [];
    if (!parts.length || parts.some((p) => !p || p === "." || p === "..")) throw new Error(`the sealed session names a path outside it: ${JSON.stringify(e.path)}`);
    const at = path.join(into, ...parts);
    if ("folder" in e) {
      mkdirSync(at, { mode: 0o700 });
      folders.push(at);
      continue;
    }
    const fd = openSync(at, "wx", 0o600);
    try {
      writeFileSync(fd, Buffer.from(e.data, "base64"));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  for (const folder of folders.reverse()) onDisk(folder);
}

export function sealSession(folder: string, conversation: number, key: Buffer): void {
  const plain = path.join(folder, SESSION);
  let directory: boolean;
  try {
    directory = lstatSync(plain).isDirectory();
  } catch {
    return;
  }
  if (!directory) return rmSync(plain, { force: true });
  const text = packedWithoutLinks(plain);
  const file = path.join(folder, SESSION_SEALED);
  writeWhole(file, `${seal(key, sessionRole(conversation), text)}\n`);
  if (unseal(key, sessionRole(conversation), readFileSync(file, "utf8")).toString("utf8") !== text) throw new Error(`the session of conversation ${conversation} did not read back as it was sealed`);
  const aside = path.join(folder, `${SESSION}.${randomBytes(6).toString("hex")}.old`);
  renameSync(plain, aside);
  onDisk(folder);
  rmSync(aside, { recursive: true, force: true });
  onDisk(folder);
}

export function openSession(folder: string, conversation: number, key: Buffer): void {
  const plain = path.join(folder, SESSION);
  const file = path.join(folder, SESSION_SEALED);
  if (realDirectory(plain) || !realFile(file)) return;
  const text = unseal(key, sessionRole(conversation), readFileSync(file, "utf8")).toString("utf8");
  const next = path.join(folder, `${SESSION}.${randomBytes(6).toString("hex")}.new`);
  try {
    unpackedAndSynced(text, next);
    renameSync(next, plain);
    onDisk(folder);
  } catch (error) {
    rmSync(next, { recursive: true, force: true });
    throw error;
  }
}

const HALF_DONE_SESSION = /^session\.[0-9a-f]+\.(new|old)$/;
const removeHalfSessions = (folder: string) => {
  const left = readdirSync(folder).filter((name) => HALF_DONE_SESSION.test(name));
  for (const name of left) rmSync(path.join(folder, name), { recursive: true, force: true });
  if (left.length) onDisk(folder);
};

const conversationFolders = (home: string) => {
  const root = homePaths(home).conversations;
  return realDirectory(root) ? readdirSync(root).filter((n) => /^[1-9][0-9]*$/.test(n) && realDirectory(path.join(root, n))).map((n) => ({ id: Number(n), folder: path.join(root, n) })) : [];
};

export function removeRunLeftovers(home: string): void {
  const { runs, vms, signInVms } = homePaths(home);
  for (const folder of [runs, vms, signInVms]) {
    for (const left of existsSync(folder) ? readdirSync(folder) : []) rmSync(path.join(folder, left), { recursive: true, force: true });
  }
}

export function sessionsAtRest(home: string, key: Buffer | undefined): void {
  for (const { id, folder } of conversationFolders(home)) {
    removeHalfSessions(folder);
    if (key) sealSession(folder, id, key);
    else if (existsSync(path.join(folder, SESSION_SEALED)) && !realDirectory(path.join(folder, SESSION))) {
      throw new Plain(`The conversations in ${homePaths(home).conversations} are encrypted, and the engine was started without its key: start it with --sealed, or turn encryption off from the app.`);
    }
  }
}

export function openSessions(home: string, key: Buffer): void {
  for (const { id, folder } of conversationFolders(home)) {
    removeHalfSessions(folder);
    openSession(folder, id, key);
    rmSync(path.join(folder, SESSION_SEALED), { force: true });
  }
}

export function keepAtRest(db: Store, home: string, key: Buffer | undefined): void {
  if (key) {
    sessionsAtRest(home, key);
    sealStore(db, key);
    sealers.set(db, sealerFor(key));
    return;
  }
  if (stateOf(db) !== "plain") throw new Plain(`The store ${homePaths(home).database} is encrypted, and the engine was started without its key: start it with --sealed, or turn encryption off from the app.`);
  sessionsAtRest(home, undefined);
}
