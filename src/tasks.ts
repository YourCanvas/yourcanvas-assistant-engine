import { Plain } from "@yourcanvas/protocol/widget/errors";
import type { Task } from "@yourcanvas/protocol/widget/tasks";
import type { Assistant } from "./assistant.ts";
import type { Store } from "./store.ts";

export type { Harness } from "./driver.ts";

export interface Tasks {
  add(task: Task, at: number): void;
  get(name: string): Task | undefined;
  replace(task: Task): void;
  pin(name: string): Assistant | undefined;
  setPin(name: string, pin: Assistant | null): void;
  offByHand(name: string): boolean;
  setOffByHand(name: string, byHand: boolean): void;
  remove(name: string): void;
  list(): Task[];
}

export function tasks(db: Store): Tasks {
  return {
    add(task, at) {
      const done = db.prepare("insert into tasks (name, task, added_at, since_run) values (?, ?, ?, coalesce((select max(id) from runs), 0)) on conflict do nothing").run(task.name, JSON.stringify(task), at);
      if (done.changes !== 1) throw new Plain(`There is already a task named "${task.name}".`, "refused", { code: "task exists", task: task.name });
    },
    get(name) {
      const row = db.prepare("select task from tasks where name = ?").get(name) as { task: string } | undefined;
      return row && JSON.parse(row.task);
    },
    replace(task) {
      db.prepare("update tasks set task = ? where name = ?").run(JSON.stringify(task), task.name);
    },
    pin(name) {
      const row = db.prepare("select pin from tasks where name = ?").get(name) as { pin: string | null } | undefined;
      return row?.pin ? JSON.parse(row.pin) : undefined;
    },
    setPin(name, pin) {
      db.prepare("update tasks set pin = ? where name = ?").run(pin === null ? null : JSON.stringify(pin), name);
    },
    offByHand(name) {
      const row = db.prepare("select off_by_hand from tasks where name = ?").get(name) as { off_by_hand: number } | undefined;
      return row?.off_by_hand === 1;
    },
    setOffByHand(name, byHand) {
      db.prepare("update tasks set off_by_hand = ? where name = ?").run(byHand ? 1 : 0, name);
    },
    remove(name) {
      db.prepare("delete from tasks where name = ?").run(name);
    },
    list() {
      return (db.prepare("select task from tasks order by name").all() as Array<{ task: string }>).map((r) => JSON.parse(r.task));
    },
  };
}
