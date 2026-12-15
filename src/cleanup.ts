import type { Clock } from "./clock.ts";
import { inOne, type Store } from "./store.ts";

export const RUNS_PER_TASK = 100;

const DAY_MS = 86_400_000;

export function cleanUp(db: Store, now: number): { runs: number; actions: number } {
  const before = now - DAY_MS;
  return inOne(db, () => {
    const runs = Number(db.prepare(`
      delete from runs where (id in (
        select id from (select id, started_at, row_number() over (partition by task order by id desc) as n from runs where outcome is not null)
        where n > ? and started_at < ?)
      or (outcome is not null and started_at < ?
        and task not in (select name from tasks)
        and task not in (select 'conversation ' || id from conversations)
        and task not in (select 'task proposal ' || id from proposals)))
      and id not in (select run from actions where status in ('inflight', 'pending', 'running', 'asking') or asked_at >= ? or status_at >= ?)
      and id not in (select run from results)
      and id not in (select run from messages)
      and id not in (select from_run from proposals)
      and id not in (select from_run from source_proposals)
      and not exists (select 1 from schedules s where s.task = runs.task and s.owed_since is not null and coalesce(runs.due_at, runs.started_at) = s.owed_since)`).run(RUNS_PER_TASK, before, before, before, before).changes);
    const actions = Number(db.prepare("delete from actions where run not in (select id from runs)").run().changes);
    return { runs, actions };
  });
}

export function keepClean(db: Store, clock: Clock, log: (line: string) => void): () => void {
  let cancel = () => {};
  const round = () => {
    try {
      const { runs } = cleanUp(db, clock.now());
      if (runs) log(`Cleaned up ${runs} old run${runs === 1 ? "" : "s"} of the log.`);
    } catch (error) {
      log(`Cleaning up the log failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    cancel = clock.at(clock.now() + DAY_MS, round);
  };
  round();
  return () => cancel();
}
