import type { ModelChoice } from "./driver.ts";
import type { Clock } from "./clock.ts";
import type { ConnectionEngine } from "./connection-engine.ts";
import { ConnectionLost } from "./connection-engine.ts";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import type { Limits } from "./limits.ts";
import type { Due } from "./log.ts";
import { runTask, startsHarness, type ByHand, type RunEnd, type RunParts } from "./runs.ts";
import { scheduleTimes } from "@yourcanvas/protocol/widget/rrule";
import type { Store } from "./store.ts";
import type { Again } from "./steps.ts";
import { usesAI, type Task } from "@yourcanvas/protocol/widget/tasks";
import type { Harness, Tasks } from "./tasks.ts";

const ON_TIME_MS = 60_000;
const RETRY_MS = 60_000;

interface Standing {
  savedAt: number;
  handledUntil: number;
  owedSince: number | null;
  owedMissed: number;
}

interface Schedule {
  start(): void;
  stop(): void;
  fresh(name: string): void;
  forget(name: string): void;
  changed(): void;
  next(task: Task): number | undefined;
  running(name: string): boolean;
  held(harness: Harness): number;
  runByHand(task: Task, given?: ModelChoice, again?: Again, person?: boolean, hand?: ByHand): Promise<RunEnd>;
}

export const holdRefusal = () => new Plain("Your home is about to restart. Run it again once it is back.", "refused", { code: "home restarting" });

export function schedule({ db, clock, tasks, runs, connection, limits, holding = () => false }: {
  db: Store; clock: Clock; tasks: Tasks; runs: RunParts; connection: ConnectionEngine; limits: Limits; holding?: () => boolean;
}): Schedule {
  const busy = new Set<string>();
  const retryAt = new Map<string, number>();
  let cancel: (() => void) | undefined;
  let stopped = false;

  const standing = (name: string): Standing | undefined => {
    const row = db.prepare("select saved_at, handled_until, owed_since, owed_missed from schedules where task = ?").get(name) as
      { saved_at: number; handled_until: number; owed_since: number | null; owed_missed: number } | undefined;
    return row && { savedAt: row.saved_at, handledUntil: row.handled_until, owedSince: row.owed_since, owedMissed: row.owed_missed };
  };
  const owe = (name: string, since: number, times: number) => {
    db.prepare("update schedules set owed_since = min(coalesce(owed_since, ?), ?), owed_missed = owed_missed + ? where task = ?")
      .run(since, since, Math.max(times, 1), name);
  };

  function due(task: Task, at: Standing, now: number): Due | undefined {
    let dueAt = at.owedSince ?? undefined;
    let missed = at.owedSince === null ? 0 : at.owedMissed;
    let count = missed;
    if (task.when !== "by hand") {
      for (const time of scheduleTimes(task.when, at.savedAt).after(at.handledUntil)) {
        if (time > now) break;
        dueAt ??= time;
        count++;
        if (now - time > ON_TIME_MS) missed++;
      }
    }
    return count === 0 ? undefined : { dueAt: dueAt!, missed, times: count };
  }

  const goesTo = (task: Task, owed = false) => {
    if (!startsHarness(task) && !(owed && usesAI(task))) return undefined;
    const route = runs.assistants.route({ pin: runs.pin(task.name) });
    return "hold" in route ? null : route.assistant.harness;
  };
  const held = (task: Task, owed = false) => {
    const harness = goesTo(task, owed);
    return harness === null || (harness !== undefined && runs.refresher.held(harness));
  };

  const nextTime = (task: Task, at: Standing) =>
    task.when === "by hand" ? undefined : scheduleTimes(task.when, at.savedAt).after(at.handledUntil).next().value ?? undefined;

  async function answers(): Promise<boolean> {
    try {
      await connection.request("GET", "/tokens");
      return true;
    } catch (error) {
      return !(error instanceof ConnectionLost);
    }
  }

  function settle(task: Task, end: RunEnd, due?: Due) {
    if (!(end.waitingForLimit || end.signInAgain) || !standing(task.name)) return;
    const startedAt = (db.prepare("select started_at from runs where id = ?").get(end.run) as { started_at: number }).started_at;
    owe(task.name, due?.dueAt ?? startedAt, due?.times ?? 1);
  }

  function start(task: Task, at: Standing, after?: Promise<void>): Promise<void> {
    busy.add(task.name);
    let begun!: () => void;
    const begins = new Promise<void>((resolve) => (begun = resolve));
    void (async () => {
      try {
        if (after) await after;
        const asked = clock.now();
        if (at.owedSince !== null && !(await answers())) {
          retryAt.set(task.name, asked + RETRY_MS);
          return;
        }
        if (stopped || holding()) return;
        retryAt.delete(task.name);
        const fresh = standing(task.name);
        const current = tasks.get(task.name);
        if (!fresh || !current?.on || held(current, fresh.owedSince !== null)) return;
        const startedAt = clock.now();
        const dueNow = due(current, fresh, startedAt);
        if (!dueNow) return;
        db.prepare("update schedules set handled_until = ?, owed_since = null, owed_missed = 0 where task = ?").run(startedAt, current.name);
        const end = runTask(runs, current, "schedule", dueNow);
        begun();
        settle(current, await end, dueNow);
      } catch (error) {
        if (!stopped) runs.operatorLog(`the scheduled run of a task failed to start: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        begun();
        busy.delete(task.name);
        if (!stopped) look();
      }
    })();
    return begins;
  }

  function look(): void {
    if (stopped) return;
    if (db.isTransaction) return void setImmediate(look);
    cancel?.();
    cancel = undefined;
    if (holding()) return;
    const now = clock.now();
    let wake = Infinity;
    const dueNow: Array<{ task: Task; at: Standing; dueAt: number }> = [];
    for (const task of tasks.list()) {
      const at = standing(task.name);
      if (!at || !task.on || busy.has(task.name) || held(task, at.owedSince !== null)) continue;
      const retry = retryAt.get(task.name);
      if (retry !== undefined && retry > now) {
        wake = Math.min(wake, retry);
        continue;
      }
      const harness = goesTo(task, at.owedSince !== null);
      const back = harness && limits.backAt(harness);
      if (back && (!task.check || at.owedSince !== null)) {
        wake = Math.min(wake, back);
        continue;
      }
      const found = due(task, at, now);
      if (found) {
        dueNow.push({ task, at, dueAt: found.dueAt });
        continue;
      }
      const next = nextTime(task, at);
      if (next !== undefined) wake = Math.min(wake, next);
    }
    let after: Promise<void> | undefined;
    for (const { task, at } of dueNow.sort((a, b) => a.dueAt - b.dueAt)) after = start(task, at, after);
    if (wake !== Infinity) cancel = clock.at(wake, look);
  }

  return {
    start() {
      const now = clock.now();
      const parked = db.prepare("select 1 from actions where run = ? and status in ('inflight', 'pending') and expires_at > ?");
      for (const run of runs.log.cutOff(now)) {
        if (run.kind !== "agent run" && !run.askedAgain && standing(run.task) && parked.get(run.id, now)) owe(run.task, run.dueAt ?? run.startedAt, run.dueTimes);
      }
      look();
    },
    stop() {
      stopped = true;
      cancel?.();
    },
    fresh(name) {
      const now = clock.now();
      db.prepare(`insert into schedules (task, saved_at, handled_until, owed_since) values (?, ?, ?, null)
                  on conflict (task) do update set saved_at = excluded.saved_at, handled_until = excluded.handled_until, owed_since = null, owed_missed = 0`)
        .run(name, now, now);
      retryAt.delete(name);
      look();
    },
    forget(name) {
      db.prepare("delete from schedules where task = ?").run(name);
      retryAt.delete(name);
      look();
    },
    changed: () => look(),
    running: (name) => busy.has(name),
    held(harness) {
      if (!runs.assistants.cannotRun(harness)) return 0;
      const now = clock.now();
      return tasks.list().filter((task) => {
        const at = standing(task.name);
        return at !== undefined && task.on && goesTo(task, at.owedSince !== null) === harness && due(task, at, now) !== undefined;
      }).length;
    },
    next(task) {
      const at = standing(task.name);
      return at && task.on ? nextTime(task, at) : undefined;
    },
    async runByHand(task, given, again, person, hand) {
      if (busy.has(task.name)) throw new Plain(`The task ${JSON.stringify(task.name)} is running already.`, "refused", { code: "task running", task: task.name });
      if (holding()) throw holdRefusal();
      busy.add(task.name);
      try {
        const end = await runTask(runs, task, "person", undefined, undefined, given, again, person, hand);
        if (!again) settle(task, end);
        return end;
      } finally {
        busy.delete(task.name);
        if (!stopped) look();
      }
    },
  };
}
