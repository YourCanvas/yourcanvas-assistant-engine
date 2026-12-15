import type { Clock } from "./clock.ts";
import { DRIVERS, HARNESSES, type Harness, type ModelChoice } from "./driver.ts";
import type { Store } from "./store.ts";

type CannotRunWhy = "harness not signed in" | "harness sign-in refused" | "no model" | "waits for limit";

export type SwitchReason = CannotRunWhy | "model refused";

export interface Assistant extends ModelChoice {
  harness: Harness;
  typed?: boolean;
}

export type CannotRun = "wait" | "switch";

interface DefaultAssistant {
  harness: Harness;
  cannotRun: CannotRun;
  switchTo: Harness | null;
  changedAt: number;
}

export const assistantOut = (a: Assistant) => ({ harness: a.harness, model: a.model ?? null, effort: a.effort ?? null, typed: a.typed === true });

export const assistantIn = (a: { harness: Harness; model?: string; effort?: string; typed?: boolean }): Assistant => ({
  harness: a.harness,
  ...(a.model === undefined ? {} : { model: a.model }),
  ...(a.effort === undefined ? {} : { effort: a.effort }),
  ...(a.typed && a.model !== undefined ? { typed: true } : {}),
});

type Route =
  | { assistant: Assistant; switched?: { from: Harness; reason: SwitchReason }; mayGo?: Assistant }
  | { hold: "no assistant" };

export interface Assistants {
  get(): DefaultAssistant | undefined;
  set(d: Omit<DefaultAssistant, "changedAt">, at: number): void;
  choice(harness: Harness): Assistant;
  choose(a: Assistant, at: number): void;
  cannotRun(harness: Harness): CannotRunWhy | undefined;
  until(harness: Harness): number | undefined;
  look(): void;
  stop(): void;
  route(of: { pin?: Assistant } | { conversation: Harness; fresh: boolean }): Route;
}

export function assistants({ db, clock, signedIn, refused, waitsUntil, changed }: {
  db: Store;
  clock: Clock;
  signedIn: (harness: Harness) => boolean;
  refused: (harness: Harness) => boolean;
  waitsUntil: (harness: Harness) => number | undefined;
  changed: () => void;
}): Assistants {
  const get = (): DefaultAssistant | undefined => {
    const row = db.prepare("select harness, cannot_run, switch_to, changed_at from default_assistant where id = 1").get() as
      { harness: Harness; cannot_run: CannotRun; switch_to: Harness | null; changed_at: number } | undefined;
    return row && { harness: row.harness, cannotRun: row.cannot_run, switchTo: row.switch_to, changedAt: row.changed_at };
  };
  const choice = (harness: Harness): Assistant => {
    const row = db.prepare("select model, effort, typed from choices where harness = ?").get(harness) as
      { model: string | null; effort: string | null; typed: number } | undefined;
    return assistantIn({ harness, model: row?.model ?? undefined, effort: row?.effort ?? undefined, typed: row?.typed === 1 });
  };
  const cannotRun = (harness: Harness): CannotRunWhy | undefined => {
    if (!signedIn(harness)) return "harness not signed in";
    if (refused(harness)) return "harness sign-in refused";
    if (DRIVERS[harness].models.own === null && choice(harness).model === undefined) return "no model";
    if (waitsUntil(harness) !== undefined) return "waits for limit";
    return undefined;
  };
  const otherOf = (d: DefaultAssistant) => (d.cannotRun === "switch" ? d.switchTo ?? undefined : undefined);
  const fromDefault = (d: DefaultAssistant): Route => {
    const why = cannotRun(d.harness);
    const to = otherOf(d);
    if (why && to && !cannotRun(to)) return { assistant: choice(to), switched: { from: d.harness, reason: why } };
    return { assistant: choice(d.harness), ...(to ? { mayGo: choice(to) } : {}) };
  };
  let cancelLook: (() => void) | undefined;
  const look = () => {
    cancelLook?.();
    cancelLook = undefined;
    const at = clock.now();
    let any = false;
    let next = Infinity;
    for (const harness of HARNESSES) {
      let why: CannotRunWhy | undefined;
      try {
        why = cannotRun(harness);
      } catch {
        continue;
      }
      const until = why === undefined ? undefined : waitsUntil(harness);
      if (until !== undefined) next = Math.min(next, until);
      const row = db.prepare("select why, until from can_run where harness = ?").get(harness) as { why: string | null; until: number | null } | undefined;
      if (row && row.why === (why ?? null) && row.until === (until ?? null)) continue;
      db.prepare(`insert into can_run (harness, why, until, changed_at) values (?, ?, ?, ?)
                  on conflict (harness) do update set why = excluded.why, until = excluded.until, changed_at = excluded.changed_at, changes = changes + 1`)
        .run(harness, why ?? null, until ?? null, row ? at : null);
      any = true;
    }
    if (any) changed();
    if (next !== Infinity) cancelLook = clock.at(next, look);
  };
  const until = (harness: Harness) => (cannotRun(harness) === undefined ? undefined : waitsUntil(harness));
  return {
    get,
    set(d, at) {
      db.prepare(`insert into default_assistant (id, harness, cannot_run, switch_to, changed_at) values (1, ?, ?, ?, ?)
                  on conflict (id) do update set harness = excluded.harness, cannot_run = excluded.cannot_run, switch_to = excluded.switch_to, changed_at = excluded.changed_at`)
        .run(d.harness, d.cannotRun, d.switchTo, at);
      changed();
    },
    choice,
    choose(a, at) {
      db.prepare(`insert into choices (harness, model, effort, typed, changed_at) values (?, ?, ?, ?, ?)
                  on conflict (harness) do update set model = excluded.model, effort = excluded.effort, typed = excluded.typed, changed_at = excluded.changed_at`)
        .run(a.harness, a.model ?? null, a.effort ?? null, a.typed ? 1 : 0, at);
      changed();
      look();
    },
    cannotRun,
    until,
    look,
    stop: () => cancelLook?.(),
    route(of) {
      const d = get();
      if ("conversation" in of) {
        if (of.fresh && d && d.harness === of.conversation) return fromDefault(d);
        return { assistant: choice(of.conversation) };
      }
      if (of.pin) {
        const own = choice(of.pin.harness);
        return { assistant: of.pin.model === undefined ? assistantIn({ ...own, effort: of.pin.effort ?? own.effort }) : assistantIn({ ...of.pin, effort: of.pin.effort ?? own.effort }) };
      }
      return d ? fromDefault(d) : { hold: "no assistant" };
    },
  };
}
