import type { Clock } from "./clock.ts";
import { Ends } from "./errors.ts";
import { plainTime } from "./log.ts";
import type { Store } from "./store.ts";
import type { Harness } from "./tasks.ts";

const NO_TIME_MS = 3_600_000;

export class LimitWait extends Ends {
  readonly harness: Harness;
  readonly backAt: number;
  constructor(harness: Harness, backAt: number) {
    super(`waiting for the limit, back at ${plainTime(backAt)}`, { kind: "waiting for limit", until: backAt });
    this.harness = harness;
    this.backAt = backAt;
  }
}

export interface Limits {
  backAt(harness: Harness): number | undefined;
  reached(harness: Harness, backAt: number | undefined): number;
  forget(harness: Harness): void;
}

export function limits(db: Store, clock: Clock): Limits {
  return {
    backAt(harness) {
      const row = db.prepare("select back_at from limits where harness = ?").get(harness) as { back_at: number } | undefined;
      return row && row.back_at > clock.now() ? row.back_at : undefined;
    },
    reached(harness, given) {
      const now = clock.now();
      const back = given !== undefined && given > now ? given : now + NO_TIME_MS;
      db.prepare("insert into limits (harness, back_at) values (?, ?) on conflict (harness) do update set back_at = excluded.back_at").run(harness, back);
      return back;
    },
    forget(harness) {
      db.prepare("delete from limits where harness = ?").run(harness);
    },
  };
}
