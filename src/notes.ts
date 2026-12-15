import type { Store } from "./store.ts";

export const MAX_NOTES_BYTES = 16 * 1024;

export interface Notes {
  get(task: string): string | undefined;
  set(task: string, text: string): void;
  remove(task: string): void;
}

export function notes(db: Store): Notes {
  return {
    get(task) {
      return (db.prepare("select text from notes where task = ?").get(task) as { text: string } | undefined)?.text;
    },
    set(task, text) {
      db.prepare("insert into notes (task, text) values (?, ?) on conflict (task) do update set text = excluded.text").run(task, text);
    },
    remove(task) {
      db.prepare("delete from notes where task = ?").run(task);
    },
  };
}
