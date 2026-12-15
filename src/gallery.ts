import { createHash } from "node:crypto";
import type { GalleryCheck, WidgetDerived } from "@yourcanvas/protocol/contracts/assistant-engine";
import { filesOf } from "@yourcanvas/protocol/widget/gallery";
import { looseCanonical as canonical } from "@yourcanvas/protocol/widget/values";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import type { Clock } from "./clock.ts";
import { ConnectionLost, Refused, type ConnectionEngine } from "./connection-engine.ts";
import type { Store } from "./store.ts";

export const RECHECK_MS = 60 * 60_000;
export const RETRY_MS = 10_000;

export interface CheckLists {
  operations: unknown;
  catalogue: { sources: unknown[]; problem?: unknown; failed?: unknown };
}

type Kept = GalleryCheck & { digest: string };

export interface GalleryChecks {
  take(index: { serial: number; widgets: unknown[] }): { serial: number };
  checks(): { serial: number | null; checking: boolean; checks: Record<string, GalleryCheck> };
  stop(): void;
}

const digestOf = (file: unknown) => createHash("sha256").update(canonical(file)).digest("hex");

const NOT_READY = new Set(["engine unreachable", "engine starting", "device not on key list", "home locked", "clock differs"]);

function failed(at: number, error: unknown, log: (line: string) => void): GalleryCheck {
  const code = error instanceof Plain ? error.coded?.code : undefined;
  if (error instanceof Refused || error instanceof ConnectionLost || (error instanceof Plain && error.kind === "unavailable") || (code !== undefined && NOT_READY.has(code))) {
    return { file: at, waiting: true, clock: code === "clock differs" };
  }
  if (code === "widget newer") return { file: at, newer: true };
  if (error instanceof Plain) return { file: at, refused: error.message, code: code ?? null };
  log(`checking a widget of the gallery failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  return { file: at, refused: "This widget could not be checked.", code: null };
}

export function galleryChecks({ db, clock, connection, lists, check, changed, settle, log }: {
  db: Store;
  clock: Clock;
  connection: ConnectionEngine;
  lists: () => Promise<CheckLists>;
  check: (file: unknown, lists: CheckLists, now: number) => object;
  changed: () => void;
  settle?: (checked: Array<{ id: string; file: unknown; check: GalleryCheck }>) => Promise<void>;
  log: (line: string) => void;
}): GalleryChecks {
  const row = db.prepare("select serial, checks from gallery_checks where id = 1").get() as { serial: number; checks: string } | undefined;
  let last: { serial: number | null; checks: Record<string, Kept> } = row ? { serial: row.serial, checks: JSON.parse(row.checks) } : { serial: null, checks: {} };
  let list: { serial: number; widgets: unknown[]; withdrawn: Set<string> } | undefined;
  let running = false;
  let again = false;
  let seenChecking = false;
  let stopped = false;
  let watching: AbortController | undefined;
  let watchedBefore = false;
  const timers = new Set<() => void>();
  const later = (ms: number, fn: () => void): (() => void) => {
    const cancel = clock.at(clock.now() + ms, () => {
      timers.delete(cancel);
      if (!stopped) fn();
    });
    timers.add(cancel);
    return () => (timers.delete(cancel), cancel());
  };
  let retry: (() => void) | undefined;
  let hourly = false;

  const shown = (checks: Record<string, Kept>) => Object.fromEntries(Object.entries(checks).map(([id, { digest: _, ...c }]) => [id, c as GalleryCheck]));

  async function checkAll(taken: { serial: number; widgets: unknown[] }): Promise<{ checks: Record<string, Kept>; files: Array<{ id: string; file: unknown }>; waiting: boolean }> {
    const now = clock.now();
    const { files } = filesOf({ widgets: taken.widgets });
    let read: CheckLists | undefined;
    let notRead: unknown;
    try {
      read = await lists();
    } catch (error) {
      notRead = error;
    }
    const out: Record<string, Kept> = {};
    let waiting = false;
    for (const { id, at, file } of files) {
      const digest = digestOf(file);
      let checked: GalleryCheck;
      try {
        if (!read) throw notRead;
        checked = { file: at, derived: check(file, read, now) as WidgetDerived };
      } catch (error) {
        checked = failed(at, error, log);
      }
      if ("waiting" in checked) waiting = true;
      const before = last.checks[id];
      out[id] = "waiting" in checked && before && before.digest === digest && !("waiting" in before) ? { ...before, file: at } : { ...checked, digest };
    }
    return { checks: out, files, waiting };
  }

  async function pass(): Promise<void> {
    if (!list || stopped) return;
    if (running) return void (again = true);
    running = true;
    try {
      do {
        again = false;
        const taken = list;
        const { checks, files, waiting } = await checkAll(taken);
        if (stopped) return;
        try {
          await settle?.(files.filter(({ id }) => !taken.withdrawn.has(id)).map(({ id, file }) => ({ id, file, check: checks[id]! })));
        } catch (error) {
          log(`taking newer versions of the gallery's widgets failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (stopped) return;
        const kept = Object.fromEntries(Object.entries(checks).filter(([, c]) => !("waiting" in c)));
        const differs = last.serial !== taken.serial || JSON.stringify(checks) !== JSON.stringify(last.checks);
        last = { serial: taken.serial, checks };
        if (differs || (seenChecking && !again)) {
          seenChecking = false;
          const at = clock.now();
          db.prepare(`insert into gallery_checks (id, serial, checks, changed_at, changes) values (1, ?, ?, ?, 1)
                      on conflict (id) do update set serial = excluded.serial, checks = excluded.checks, changed_at = excluded.changed_at, changes = changes + 1`)
            .run(taken.serial, JSON.stringify(kept), at);
          changed();
        }
        retry?.();
        retry = waiting ? later(RETRY_MS, () => void pass()) : undefined;
      } while (again && !stopped);
    } finally {
      running = false;
    }
  }

  function watch(): void {
    if (stopped || watching) return;
    const ending = new AbortController();
    watching = ending;
    void (async () => {
      try {
        const events = await connection.events(ending.signal);
        if (watchedBefore) void pass();
        watchedBefore = true;
        for await (const { type } of events) if (type.startsWith("source ") || type === "catalogue changed" || type === "mcp server changed") void pass();
      } catch (error) {
        if (!ending.signal.aborted && !(error instanceof Refused) && !(error instanceof ConnectionLost)) {
          log(`watching the sources for the gallery's widgets failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      } finally {
        if (watching === ending) watching = undefined;
      }
      if (!ending.signal.aborted) later(RETRY_MS, watch);
    })();
  }

  return {
    take(index) {
      const withdrawn = (index as { withdrawnWidgets?: unknown }).withdrawnWidgets;
      list = { serial: index.serial, widgets: index.widgets, withdrawn: new Set(Array.isArray(withdrawn) ? withdrawn.flatMap((w) => (typeof w?.widget === "string" ? [w.widget] : [])) : []) };
      if (!hourly) {
        hourly = true;
        const every = (): void => void later(RECHECK_MS, () => (void pass(), every()));
        every();
      }
      watch();
      void pass();
      return { serial: index.serial };
    },
    checks() {
      const checking = running || (list !== undefined && list.serial !== last.serial);
      if (checking) seenChecking = true;
      return { serial: last.serial, checking, checks: shown(last.checks) };
    },
    stop() {
      stopped = true;
      watching?.abort();
      for (const cancel of timers) cancel();
      timers.clear();
    },
  };
}
