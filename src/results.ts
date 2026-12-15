import type { Result } from "@yourcanvas/protocol/widget/tiles";
import { plainTime } from "./log.ts";
import type { Store } from "./store.ts";

export interface Results {
  set(result: Result): void;
  get(task: string): Result | undefined;
  remove(task: string): void;
}

export function results(db: Store): Results {
  return {
    set({ task, run, at, markdown, json }) {
      db.prepare(`insert into results (task, run, at, markdown, json) values (?, ?, ?, ?, ?)
                  on conflict (task) do update set run = excluded.run, at = excluded.at, markdown = excluded.markdown, json = excluded.json`)
        .run(task, run, at, markdown, json === undefined ? null : JSON.stringify(json));
    },
    remove(task) {
      db.prepare("delete from results where task = ?").run(task);
    },
    get(task) {
      const row = db.prepare("select * from results where task = ?").get(task) as { task: string; run: number; at: number; markdown: string; json: string | null } | undefined;
      return row && { task: row.task, run: row.run, at: row.at, markdown: row.markdown, ...(row.json === null ? {} : { json: JSON.parse(row.json) }) };
    },
  };
}

export function formatResult(result: Result): string {
  const json = result.json === undefined ? "" : `\n\n${JSON.stringify(result.json, null, 2)}`;
  return `Run ${result.run} of ${JSON.stringify(result.task)}, ${plainTime(result.at)}:\n\n${result.markdown}${json}`;
}
