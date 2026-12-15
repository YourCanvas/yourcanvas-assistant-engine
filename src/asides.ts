import { createHash } from "node:crypto";
import { asideBack, keyedItems, type Result, type Tile } from "@yourcanvas/protocol/widget/tiles";
import { looseCanonical as canonical } from "@yourcanvas/protocol/widget/values";
import type { Clock } from "./clock.ts";
import type { Store } from "./store.ts";

export const backOf = (tile: Tile, item: unknown) => createHash("sha256").update(canonical(asideBack(tile, item) ?? [])).digest("hex");

interface Row {
  key: string;
  back: string;
  action: string;
  status: string;
  expires_at: number;
}

function shown(row: Row, now: number): "hidden" | "waiting" | undefined {
  if (row.status === "done") return "hidden";
  if (row.status === "running" || row.status === "asking" || (row.status === "pending" && row.expires_at > now)) return "waiting";
  return undefined;
}

export interface Asides {
  stateOf(task: string, tile: Tile, result: Result | undefined): ((key: string) => "hidden" | "waiting" | undefined) | undefined;
  prune(task: string, tiles: Tile[], result: Result): void;
  forget(task: string): void;
  actionOf(task: string, key: string): string | undefined;
}

export function asides(db: Store, clock: Clock): Asides {
  const rows = (task: string) => db.prepare("select key, back, action, status, expires_at from asides where task = ?").all(task) as unknown as Row[];
  return {
    stateOf(task, tile, result) {
      if (!tile.aside) return undefined;
      const kept = new Map(rows(task).map((r) => [r.key, r]));
      if (kept.size === 0) return () => undefined;
      const items = keyedItems(tile, result);
      const now = clock.now();
      return (key) => {
        const row = kept.get(key);
        if (!row || !items.has(key) || backOf(tile, items.get(key)) !== row.back) return undefined;
        return shown(row, now);
      };
    },
    prune(task, tiles, result) {
      const kept = rows(task);
      if (kept.length === 0) return;
      const asiding = tiles.filter((t) => t.aside);
      const now = clock.now();
      const stays = (row: Row) => shown(row, now) !== undefined && asiding.some((tile) => {
        const item = keyedItems(tile, result).get(row.key);
        return item !== undefined && backOf(tile, item) === row.back;
      });
      const gone = kept.filter((r) => !stays(r));
      const remove = db.prepare("delete from asides where task = ? and key = ?");
      for (const row of gone) remove.run(task, row.key);
    },
    forget(task) {
      db.prepare("delete from asides where task = ?").run(task);
    },
    actionOf(task, key) {
      return (db.prepare("select action from asides where task = ? and key = ?").get(task, key) as { action: string } | undefined)?.action;
    },
  };
}
