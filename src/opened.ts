import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { seal, unseal, writeWhole } from "@yourcanvas/protocol/sealed";
import { looseCanonical as canonical } from "@yourcanvas/protocol/widget/values";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import type { Outcome } from "@yourcanvas/protocol/codes";
import type { Clock } from "./clock.ts";
import type { ConnectionEngine } from "./connection-engine.ts";
import { Ends } from "./errors.ts";
import { callRead, sessions } from "./reads.ts";

export const OPEN_KEEP_MS = 10 * 60_000;
const OPEN_MS = 2 * 60_000;

export interface ItemRead {
  account: string;
  operation: string;
  input: Record<string, unknown>;
}

export const PAGES = "pages";

export interface Opened {
  read(tile: number, task: string, key: string, read: ItemRead, o?: { again?: boolean; row?: unknown; cursor?: string }): Promise<{ output: unknown; at: number; end?: boolean; cursor?: string; kept?: true }>;
  kept(tile: number, task: string, key: string, read: ItemRead): { output: unknown; at: number; end?: boolean } | undefined;
  forget(task: string): void;
  close(): Promise<void>;
}

const failed = (outcome: Outcome) => new Plain(`Opening the item needed a read, and it did not go well (${outcome.kind}).`, "refused", { code: "open failed", outcome });

export function opened({ folder, clock, connection, operatorLog, zoneOf }: { folder: string; clock: Clock; connection: ConnectionEngine; operatorLog: (line: string) => void; zoneOf: (task: string) => string }): Opened {
  const key = randomBytes(32);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const kept = new Map<string, { task: string; at: number; pages: boolean }>();
  const waiting = new Map<string, { replaced: boolean; stop: () => Promise<void> }>();
  const forgotten = new Map<string, number>();
  let closed = false;
  const going = new Set<Promise<unknown>>();

  const drop = (name: string) => {
    kept.delete(name);
    rmSync(path.join(folder, name), { force: true });
  };
  const fresh = () => {
    for (const [name, { at }] of kept) if (clock.now() - at >= OPEN_KEEP_MS) drop(name);
  };
  const nameOf = (tile: number, item: string, read: ItemRead, row?: unknown) =>
    createHash("sha256").update(canonical({ tile, item, read, ...(row === undefined ? {} : { row }) })).digest("hex");
  const keptAs = (name: string, task: string): { output: unknown; at: number; end?: boolean } | undefined => {
    const had = kept.get(name);
    if (!had || had.task !== task) return undefined;
    try {
      const { output, end } = JSON.parse(unseal(key, name, readFileSync(path.join(folder, name), "utf8")).toString("utf8"));
      return { output, at: had.at, ...(typeof end === "boolean" ? { end } : {}) };
    } catch {
      drop(name);
      return undefined;
    }
  };

  return {
    async read(tile, task, item, read, o = {}) {
      if (closed) throw failed({ kind: "cancelled" });
      const generation = forgotten.get(task) ?? 0;
      const slot = item === PAGES ? `${tile} ${PAGES}` : String(tile);
      const before = waiting.get(slot);
      const prior = before ? ((before.replaced = true), before.stop()) : Promise.resolve();
      const mine = { replaced: false, stop: () => prior };
      waiting.set(slot, mine);
      const held = sessions({ connection, operatorLog }, [read.account], { person: true, timeZone: zoneOf(task) });
      const done = (async () => {
        try {
          await prior;
          if (mine.replaced || closed) throw failed({ kind: "cancelled" });
          fresh();
          const name = nameOf(tile, item, read, o.row);
          const had = o.again ? undefined : keptAs(name, task);
          if (had) return { ...had, kept: true as const };
          mine.stop = () => held.close();
          const { session } = await held.get(OPEN_MS);
          if (mine.replaced || closed) throw failed({ kind: "cancelled" });
          const at = clock.now();
          const { output, end: said, cursor } = await callRead(session, read, () => {}, o.cursor);
          const end = typeof said === "boolean" ? said : undefined;
          if (mine.replaced || closed) throw failed({ kind: "cancelled" });
          if (item !== PAGES || (forgotten.get(task) ?? 0) === generation) {
            writeWhole(path.join(folder, name), seal(key, name, JSON.stringify({ output: output ?? null, ...(end === undefined ? {} : { end }) })));
            kept.set(name, { task, at, pages: item === PAGES });
          }
          return { output: output ?? null, at, ...(end === undefined ? {} : { end }), ...(cursor === undefined ? {} : { cursor }) };
        } catch (error) {
          if (mine.replaced || closed) throw failed({ kind: "cancelled" });
          if (error instanceof Ends) throw failed(error.outcome);
          throw error;
        } finally {
          if (waiting.get(slot) === mine) waiting.delete(slot);
          await held.close();
        }
      })();
      going.add(done);
      try {
        return await done;
      } finally {
        going.delete(done);
      }
    },
    kept(tile, task, item, read) {
      if (closed) return undefined;
      fresh();
      return keptAs(nameOf(tile, item, read), task);
    },
    forget(task) {
      forgotten.set(task, (forgotten.get(task) ?? 0) + 1);
      for (const [name, entry] of kept) if (entry.task === task && entry.pages) drop(name);
    },
    async close() {
      closed = true;
      kept.clear();
      const stopping = [...waiting.values()].map((w) => ((w.replaced = true), w.stop()));
      await Promise.allSettled([...going, ...stopping]);
      rmSync(folder, { recursive: true, force: true });
    },
  };
}
