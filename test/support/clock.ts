import type { Clock } from "../../src/clock.ts";

export interface TestClock extends Clock {
  advance(ms: number): void;
  late(ms: number): void;
}

export function testClock(start = Date.parse("2026-11-22T08:00:00Z")): TestClock {
  let now = start;
  const waiting = new Set<{ time: number; fn: () => void }>();
  return {
    now: () => now,
    at(time, fn) {
      const entry = { time, fn };
      waiting.add(entry);
      return () => waiting.delete(entry);
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...waiting].filter((w) => w.time <= end).sort((a, b) => a.time - b.time)[0];
        if (!next) break;
        waiting.delete(next);
        now = Math.max(now, next.time);
        next.fn();
      }
      now = end;
    },
    late(ms) {
      now += ms;
    },
  };
}
