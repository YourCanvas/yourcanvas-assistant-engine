import { createHash } from "node:crypto";
import type { Outcome } from "@yourcanvas/protocol/codes";
import type { Clock } from "./clock.ts";
import { Ends } from "./errors.ts";
import type { CheckCounts, UsedOperation } from "./log.ts";
import { accountName, callRead, withSession, type ReadOutput, type SessionParts } from "./reads.ts";
import { taskZone } from "./person-zone.ts";
import type { Store } from "./store.ts";
import type { Check, Task } from "@yourcanvas/protocol/widget/tasks";
import { at, looseCanonical as canonical, meets } from "@yourcanvas/protocol/widget/values";

type Wake = Check["wake"][number];

export interface WokenItem {
  id: string;
  why: Wake[];
  item: unknown;
}

export interface Woken {
  items: WokenItem[];
  read: ReadOutput;
}

export type Checked = { outcome: Outcome } | { woken: Woken; keep(): void };

const NOTHING_NEW: Outcome = { kind: "nothing new" };

interface Seen {
  id: string;
  digest?: string;
  matched?: boolean;
  gone?: number;
}

const GONE_MS = 30 * 24 * 60 * 60 * 1000;
const GONE_MAX = 1000;

interface Kept {
  words: string;
  items: Seen[];
}

interface CheckParts extends SessionParts {
  db: Store;
  person?: boolean;
  clock: Clock;
  signal: AbortSignal;
  zone: () => string;
}

const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");

function kept(db: Store, task: string): Kept | undefined {
  const row = db.prepare("select words, items from checks where task = ?").get(task) as { words: string; items: string } | undefined;
  return row && { words: row.words, items: JSON.parse(row.items) };
}

export function forgetCheck(db: Store, task: string): void {
  db.prepare("delete from checks where task = ?").run(task);
}

function remembered(now: Seen[], before: Seen[], at: number): Seen[] {
  const ids = new Set(now.map((s) => s.id));
  const gone = before
    .filter((s) => !ids.has(s.id))
    .map((s) => ({ ...s, gone: s.gone ?? at }))
    .filter((s) => at - s.gone < GONE_MS)
    .sort((a, b) => b.gone - a.gone)
    .slice(0, GONE_MAX);
  return [...now, ...gone];
}

function keep(db: Store, task: string, state: Kept): void {
  db.prepare("insert into checks (task, words, items) values (?, ?, ?) on conflict (task) do update set words = excluded.words, items = excluded.items")
    .run(task, state.words, JSON.stringify(state.items));
}

export async function runCheck(parts: CheckParts, task: Task & { check: Check }, used: (o: UsedOperation) => void, counted: (c: CheckCounts) => void): Promise<Checked> {
  const { check } = task;
  const timeZone = taskZone(task, parts.zone());
  const [read, list] = await withSession({ ...parts, timeZone }, [check.read.account], task.limits.seconds * 1000, async (session) => {
    const read = await callRead(session, check.read, used);
    const list = at(read.output, check.items);
    const what = async () => `the read ${check.read.operation} on ${await accountName(session, check.read.account)}`;
    const none = async (why: string) => new Ends(`${await what()} ${why}`, { kind: "no list", operation: check.read.operation, account: await accountName(session, check.read.account), detail: why });
    if (!Array.isArray(list)) throw await none(`gave no list at "${check.items}"`);
    for (const item of list) {
      const id = at(item, check.id);
      if (typeof id !== "string" && !(typeof id === "number" && Number.isFinite(id))) throw await none(`gave an item without "${check.id}"`);
    }
    return [read, list] as const;
  });

  const seen = new Map<string, { seen: Seen; item: unknown }>();
  for (const item of list) {
    const id = String(at(item, check.id));
    seen.set(id, {
      item,
      seen: {
        id,
        ...(check.watch ? { digest: digest(check.watch.map((field) => at(item, field))) } : {}),
        ...(check.where ? { matched: meets(item, check.where) } : {}),
      },
    });
  }
  const words = digest({ read: check.read, items: check.items, id: check.id, watch: check.watch, where: check.where });
  const before = kept(parts.db, task.name);
  const remember = () => remembered([...seen.values()].map((s) => s.seen), before?.words === words ? before.items : [], parts.clock.now());
  const saw = () => keep(parts.db, task.name, { words, items: remember() });
  if (!before || before.words !== words) {
    saw();
    counted({ items: seen.size });
    return { outcome: { kind: "first look", count: seen.size } };
  }

  const time = parts.clock.now();
  const had = new Map(before.items.filter((s) => s.gone === undefined || time - s.gone < GONE_MS).map((s) => [s.id, s]));
  const items: WokenItem[] = [];
  for (const { seen: now, item } of seen.values()) {
    const then = had.get(now.id);
    const why = check.wake.filter((wake) =>
      wake === "new" ? !then
      : wake === "changed" ? then !== undefined && then.digest !== now.digest
      : now.matched === true && then?.matched !== true);
    if (why.length) items.push({ id: now.id, why, item });
  }
  counted({ items: seen.size, ...Object.fromEntries(check.wake.map((wake) => [wake, items.filter((i) => i.why.includes(wake)).length])) });
  const later = () => parts.db.prepare("update checks set words = ?, items = ? where task = ? and words = ? and items = ?")
    .run(words, JSON.stringify(remember()), task.name, before.words, JSON.stringify(before.items));
  if (items.length) return { woken: { items, read }, keep: () => void later() };
  saw();
  return { outcome: NOTHING_NEW };
}
