import type { Clock } from "./clock.ts";
import { Cancelled, Ends } from "./errors.ts";
import { LimitWait, type Limits } from "./limits.ts";
import type { RunLog } from "./log.ts";
import { HARNESSES as HARNESS_LIST, type Harness } from "./driver.ts";
import type { Task } from "@yourcanvas/protocol/widget/tasks";

const DAY_MS = 24 * 3_600_000;

export interface HarnessQueue {
  enter(harness: Harness, task: Task, run: number, dueAt: number, cancel?: AbortSignal, ahead?: boolean): Promise<() => void>;
  signIn(cancel?: AbortSignal): Promise<() => void>;
  state(): Record<Harness, { has: number[]; waiting: number[] }>;
}

interface Holder {
  run?: number;
  harness?: Harness;
  ahead: boolean;
}

interface Waiting extends Holder {
  dueAt: number;
  order: number;
  go(): void;
}

export function harnessQueue({ clock, limits, log, agentVms = 1 }: { clock: Clock; limits: Limits; log: RunLog; agentVms?: number }): HarnessQueue {
  const placed = new Set<Holder>();
  const waiting: Waiting[] = [];
  let arrivals = 0;
  const forTasks = agentVms > 1 ? agentVms - 1 : agentVms;

  const free = (ahead: boolean) => placed.size < agentVms && (ahead || [...placed].filter((h) => !h.ahead).length < forTasks);

  const next = (holder: Holder) => {
    placed.delete(holder);
    const at = waiting.findIndex((w) => free(w.ahead));
    if (at < 0) return;
    const [first] = waiting.splice(at, 1);
    placed.add(first!);
    first!.go();
  };

  const place = async (holder: Holder, dueAt: number, cancel?: AbortSignal): Promise<Holder> => {
    if (free(holder.ahead)) {
      placed.add(holder);
      return holder;
    }
    let entry!: Waiting;
    await new Promise<void>((go, stop) => {
      entry = { ...holder, dueAt, order: arrivals++, go };
      waiting.push(entry);
      waiting.sort((a, b) => Number(b.ahead) - Number(a.ahead) || (a.ahead ? 0 : a.dueAt - b.dueAt) || a.order - b.order);
      cancel?.addEventListener("abort", () => {
        const at = waiting.indexOf(entry);
        if (at < 0) return;
        waiting.splice(at, 1);
        stop(new Cancelled());
      }, { once: true });
    });
    return entry;
  };

  const ender = (holder: Holder) => {
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      next(holder);
    };
  };

  const held = (harness: Harness) => {
    const back = limits.backAt(harness);
    if (back !== undefined) throw new LimitWait(harness, back);
  };

  return {
    async enter(harness, task, run, dueAt, cancel, ahead = false) {
      held(harness);
      const perDay = task.limits.harnessRunsPerDay;
      if (perDay !== "off" && log.harnessRuns(task.name, clock.now() - DAY_MS) >= perDay) {
        throw new Ends(`stopped at its limit of ${perDay} run${perDay === 1 ? "" : "s"} a day that start a harness`, { kind: "day limit", runs: perDay });
      }
      if (cancel?.aborted) throw new Cancelled();
      const arrived = clock.now();
      log.waiting(run, arrived);
      const holder = await place({ run, harness, ahead }, dueAt, cancel);
      try {
        held(harness);
      } catch (error) {
        next(holder);
        throw error;
      }
      if (cancel?.aborted) {
        next(holder);
        throw new Cancelled();
      }
      log.queued(run, clock.now() - arrived, clock.now());
      return ender(holder);
    },
    async signIn(cancel) {
      if (cancel?.aborted) throw new Cancelled();
      const holder = await place({ ahead: true }, clock.now(), cancel);
      if (cancel?.aborted) {
        next(holder);
        throw new Cancelled();
      }
      return ender(holder);
    },
    state() {
      const of = (harness: Harness) => ({
        has: [...placed].flatMap((h) => (h.harness === harness && h.run !== undefined ? [h.run] : [])),
        waiting: waiting.flatMap((w) => (w.harness === harness && w.run !== undefined ? [w.run] : [])),
      });
      return Object.fromEntries(HARNESS_LIST.map((h) => [h, of(h)])) as ReturnType<HarnessQueue["state"]>;
    },
  };
}
