import { HARNESSES } from "./driver.ts";
import type { SignIns } from "./sign-ins.ts";
import { sealerOf } from "./at-rest.ts";
import type { Store } from "./store.ts";

type EventType =
  | "run started" | "run queued" | "run has its harness" | "run finished"
  | "task proposal made" | "action waiting" | "action settled" | "aside changed" | "sign-in renewed" | "sign-in refused" | "message part" | "canvas changed"
  | "library changed" | "default changed" | "choice changed" | "run switched" | "can run changed" | "source proposal made" | "source proposal settled" | "name changed" | "message waiting" | "gallery checked" | "memory changed";

export interface EngineEvent {
  id: string;
  type: EventType;
  at: number;
  data: Record<string, unknown>;
}

const ORDER: EventType[] = ["run started", "run switched", "run queued", "run has its harness", "message waiting", "message part", "task proposal made", "source proposal made", "source proposal settled", "action waiting", "action settled", "aside changed", "run finished", "sign-in renewed", "sign-in refused", "canvas changed", "library changed", "default changed", "choice changed", "can run changed", "name changed", "gallery checked", "memory changed"];

export function eventsSince(db: Store, signIns: SignIns, after: number): EngineEvent[] {
  const out: EngineEvent[] = [];
  const add = (type: EventType, key: string, at: number, data: Record<string, unknown>) => out.push({ id: `${type}:${key}`, type, at, data });
  type RunRow = {
    id: number; task: string; kind: string; trigger: string; started_at: number; queued_at: number | null; harness_at: number | null; ended_at: number | null; outcome: string | null;
    harness: string | null; switched_from: string | null; switched_at: number | null; quiet: number;
  };
  // `likelihood` tells SQLite that few runs are that recent, which it cannot know, so it does not read the whole log.
  const recent = (time: string) => `likelihood(${time} >= ?, 0.001)`;
  const runs = db.prepare(`select id, task, kind, trigger, started_at, queued_at, harness_at, ended_at, outcome, harness, switched_from, switched_at, quiet from runs
                           where ${["started_at", "queued_at", "harness_at", "ended_at", "switched_at"].map(recent).join(" or ")}`)
    .all(after, after, after, after, after) as unknown as RunRow[];
  for (const r of runs) {
    if (r.started_at >= after) add("run started", String(r.id), r.started_at, { run: r.id, task: r.task, kind: r.kind, trigger: r.trigger });
    if (r.switched_at !== null && r.switched_at >= after && r.switched_from !== null) {
      const from = JSON.parse(r.switched_from) as { harness: string; reason: string };
      add("run switched", String(r.id), r.switched_at, { run: r.id, task: r.task, from: from.harness, to: r.harness, reason: from.reason });
    }
    if (r.queued_at !== null && r.queued_at >= after) add("run queued", String(r.id), r.queued_at, { run: r.id, task: r.task });
    if (r.harness_at !== null && r.harness_at >= after) add("run has its harness", String(r.id), r.harness_at, { run: r.id, task: r.task });
    if (r.ended_at !== null && r.ended_at >= after) add("run finished", String(r.id), r.ended_at, { run: r.id, task: r.task, outcome: JSON.parse(r.outcome!), ...(r.quiet ? { quiet: true } : {}) });
  }
  type ProposalRow = { id: number; change: string; name: string; from_task: string; from_run: number; at: number };
  for (const p of db.prepare("select id, change, name, from_task, from_run, at from proposals where at >= ?").all(after) as unknown as ProposalRow[]) {
    add("task proposal made", String(p.id), p.at, { proposal: p.id, change: p.change, name: p.name, from: { task: p.from_task, run: p.from_run } });
  }
  type SourceRow = { id: number; source: string; state: string; from_task: string; from_run: number; at: number; settled_at: number | null };
  for (const p of db.prepare("select id, source, state, from_task, from_run, at, settled_at from source_proposals where at >= ? or settled_at >= ?").all(after, after) as unknown as SourceRow[]) {
    if (p.at >= after) add("source proposal made", String(p.id), p.at, { proposal: p.id, source: p.source, from: { task: p.from_task, run: p.from_run } });
    if (p.settled_at !== null && p.settled_at >= after) add("source proposal settled", String(p.id), p.settled_at, { proposal: p.id, source: p.source, state: p.state });
  }
  type ActionRow = { id: string; run: number; account: string; operation: string; expires_at: number; status: string; asked_at: number; status_at: number | null };
  for (const a of db.prepare("select id, run, account, operation, expires_at, status, asked_at, status_at from actions where status != 'inflight' and (asked_at >= ? or status_at >= ?)").all(after, after) as unknown as ActionRow[]) {
    if (a.asked_at >= after) add("action waiting", a.id, a.asked_at, { action: a.id, run: a.run, account: a.account, operation: a.operation, expiresAt: a.expires_at });
    if (a.status_at !== null && a.status_at >= after && a.status !== "pending") add("action settled", `${a.id}:${a.status}`, a.status_at, { action: a.id, run: a.run, status: a.status });
  }
  type AsideRow = { task: string; key: string; action: string; status: string; asked_at: number; status_at: number | null };
  for (const a of db.prepare("select task, key, action, status, asked_at, status_at from asides where asked_at >= ? or status_at >= ?").all(after, after) as unknown as AsideRow[]) {
    const at = Math.max(a.asked_at, a.status_at ?? 0);
    add("aside changed", `${a.action}:${a.status}`, at, { task: a.task, action: a.action, status: a.status });
  }
  type PartRow = { message: number; seq: number; at: number; part: string; conversation: number; run: number };
  for (const p of db.prepare("select p.message, p.seq, p.at, p.part, m.conversation, m.run from message_parts p join messages m on m.id = p.message where p.at >= ?").all(after) as unknown as PartRow[]) {
    const part = sealerOf(db).out("message_parts", "part", p.part);
    add("message part", `${p.message}:${p.seq}:${part.length}`, p.at, { conversation: p.conversation, message: p.message, run: p.run, part: JSON.parse(part) });
  }
  type WaitingRow = { conversation: number; state: string; message: number | null; run: number | null; changed_at: number; changes: number };
  for (const w of db.prepare("select conversation, state, message, run, changed_at, changes from waiting_messages where changed_at >= ?").all(after) as unknown as WaitingRow[]) {
    add("message waiting", `${w.conversation}:${w.changes}`, w.changed_at, { conversation: w.conversation, state: w.state, message: w.message, run: w.run });
  }
  for (const c of db.prepare("select id, changed_at, changes, removed from canvases where changed_at >= ?").all(after) as Array<{ id: number; changed_at: number; changes: number; removed: number }>) {
    add("canvas changed", `${c.id}:${c.changes}`, c.changed_at, { canvas: c.id, removed: c.removed === 1 });
  }
  const l = db.prepare("select changed_at, changes from library where changed_at >= ?").get(after) as { changed_at: number; changes: number } | undefined;
  if (l) add("library changed", String(l.changes), l.changed_at, {});
  const d = db.prepare("select harness, changed_at from default_assistant where changed_at >= ?").get(after) as { harness: string; changed_at: number } | undefined;
  if (d) add("default changed", String(d.changed_at), d.changed_at, { harness: d.harness });
  const n = db.prepare("select name, changed_at, changes from person_name where changed_at >= ?").get(after) as { name: string | null; changed_at: number; changes: number } | undefined;
  if (n) add("name changed", String(n.changes), n.changed_at, { name: sealerOf(db).out("person_name", "name", n.name) });
  const g = db.prepare("select serial, changed_at, changes from gallery_checks where changed_at >= ?").get(after) as { serial: number; changed_at: number; changes: number } | undefined;
  if (g) add("gallery checked", String(g.changes), g.changed_at, { serial: g.serial });
  const m = db.prepare("select changed_at, changes from memory_changes where changed_at >= ?").get(after) as { changed_at: number; changes: number } | undefined;
  if (m) add("memory changed", String(m.changes), m.changed_at, { changes: m.changes });
  for (const c of db.prepare("select harness, changed_at from choices where changed_at >= ?").all(after) as Array<{ harness: string; changed_at: number }>) {
    add("choice changed", `${c.harness}:${c.changed_at}`, c.changed_at, { harness: c.harness });
  }
  for (const c of db.prepare("select harness, why, until, changed_at, changes from can_run where changed_at >= ?").all(after) as Array<{ harness: string; why: string | null; until: number | null; changed_at: number; changes: number }>) {
    add("can run changed", `${c.harness}:${c.changes}`, c.changed_at, { harness: c.harness, canRun: c.why === null, why: c.why, until: c.until });
  }
  for (const harness of HARNESSES) {
    let kept: ReturnType<SignIns["get"]>;
    try {
      kept = signIns.get(harness);
    } catch {
      continue;
    }
    const refused = Date.parse(kept?.refused ?? "");
    const renewed = Date.parse(kept?.renewed ?? "");
    if (refused >= after) add("sign-in refused", `${harness}:${refused}`, refused, { harness });
    else if (!kept?.refused && renewed >= after) add("sign-in renewed", `${harness}:${renewed}`, renewed, { harness });
  }
  return out.sort((a, b) => a.at - b.at || ORDER.indexOf(a.type) - ORDER.indexOf(b.type) || a.id.localeCompare(b.id, "en", { numeric: true }));
}

interface EventHub {
  changed(): void;
  follow(after: number | undefined, send: (event: EngineEvent) => void, closed: AbortSignal): number;
}

export function eventHub(db: Store, signIns: () => SignIns, now: () => number): EventHub {
  const looks = new Set<() => void>();
  let pending = false;
  return {
    changed() {
      if (pending || looks.size === 0) return;
      pending = true;
      queueMicrotask(() => {
        pending = false;
        for (const look of looks) look();
      });
    },
    follow(after, send, closed) {
      const began = now();
      let since = after ?? began;
      let sentAtSince = new Set<string>();
      const look = () => {
        if (closed.aborted) return;
        for (const event of eventsSince(db, signIns(), since)) {
          if (event.at === since && sentAtSince.has(event.id)) continue;
          if (event.at > since) {
            since = event.at;
            sentAtSince = new Set();
          }
          sentAtSince.add(event.id);
          send(event);
        }
      };
      if (after === undefined) for (const event of eventsSince(db, signIns(), since)) sentAtSince.add(event.id);
      looks.add(look);
      closed.addEventListener("abort", () => looks.delete(look), { once: true });
      look();
      return began;
    },
  };
}
