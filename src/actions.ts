import { createHash } from "node:crypto";
import { looseCanonical as canonical } from "@yourcanvas/protocol/widget/values";
import type { Clock } from "./clock.ts";
import { ConnectionLost, Refused, type ConnectionEngine } from "./connection-engine.ts";
import { Cancelled } from "./errors.ts";
import { sealerOf } from "./at-rest.ts";
import type { Store } from "./store.ts";

export type ActionStatus = "pending" | "running" | "asking" | "denied" | "expired" | "done" | "failed" | "uncertain" | "gone";

export function afterwards(status: ActionStatus): { state: "done" | "did not work" | "not sure" | "stopped or declined" } | null {
  switch (status) {
    case "pending":
    case "running":
    case "asking":
      return null;
    case "done":
      return { state: "done" };
    case "failed":
      return { state: "did not work" };
    case "uncertain":
    case "gone":
      return { state: "not sure" };
    case "denied":
    case "expired":
      return { state: "stopped or declined" };
  }
}

const INFLIGHT = "inflight";

export const inputDigest = (input: unknown) => createHash("sha256").update(canonical(input ?? {})).digest("hex");

function digestOfText(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  try {
    return inputDigest(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function digestOfListed(action: { fields?: unknown; input?: unknown }): string | undefined {
  try {
    const signed = typeof action.fields === "string" ? JSON.parse(action.fields)?.inputSha256 : undefined;
    if (typeof signed === "string") return signed;
  } catch {
  }
  return digestOfText(action.input);
}

const KNOWN = new Set<string>(["pending", "running", "asking", "denied", "expired", "done", "failed", "uncertain"]);
const FINISHED = new Set<string>(["done", "failed", "uncertain"]);
const OPEN = ["pending", "running", "asking"];

const LONGEST_WAIT_MS = 6 * 3_600_000;

const SKEW_MS = 3_600_000;

const RETRY_MS = 60_000;

export const WAIT_LOOK_MS = 30_000;

const OCCURRENCE = (r: string) => `coalesce(${r}.due_at, ${r}.started_at)`;

const OUTCOMES_TAKEN_OVER = ["cut off by a restart", "sign in again", "waiting for limit"];

export interface AskedAction {
  id: string;
  account: string;
  operation: string;
  expiresAt: number;
  status?: ActionStatus;
  inputDigest?: string;
}

export interface FollowedAction extends AskedAction {
  run: number;
  status: ActionStatus;
  askedAt: number;
  statusAt: number | null;
}

interface Row {
  id: string; run: number; account: string; operation: string; expires_at: number; status: ActionStatus; asked_at: number; status_at: number | null; input_digest: string | null; asked_by: string | null;
}

const toAction = (r: Row): FollowedAction => ({
  id: r.id, run: r.run, account: r.account, operation: r.operation, expiresAt: r.expires_at, status: r.status, askedAt: r.asked_at, statusAt: r.status_at,
});

export function actionsByRun(db: Store, runs: number[]): Map<number, FollowedAction[]> {
  const byRun = new Map<number, FollowedAction[]>();
  if (runs.length === 0) return byRun;
  const rows = db.prepare("select * from actions where run in (select value from json_each(?)) and status != 'inflight' order by rowid").all(JSON.stringify(runs)) as unknown as Row[];
  for (const row of rows) {
    byRun.set(row.run, [...(byRun.get(row.run) ?? []), toAction(row)]);
  }
  return byRun;
}

export interface Actions {
  open(task: string, run: number, account: string, operation: string, inputDigest: string): { id: string; status: ActionStatus | typeof INFLIGHT } | undefined;
  key(run: number, ask: { account: string; operation: string; inputDigest: string }): string;
  asking(run: number, ask: { account: string; operation: string; inputDigest: string; token: string }): string;
  answered(asking: string, action: AskedAction): void;
  unasked(asking: string): void;
  ended(): void;
  look(): Promise<void>;
  takeOver(task: string, run: number, account: string, operation: string, inputDigest: string): Promise<{ id: string; status: ActionStatus } | undefined>;
  settled(id: string, cancel: AbortSignal): Promise<ActionStatus>;
  awaitingApproval(): Set<number>;
  waiting(run: number): Promise<string[]>;
  toContinue(): FollowedAction[];
  continued(id: string): void;
  aside(task: string, key: string, back: string, action: AskedAction): void;
  start(): void;
  stop(): void;
}

export function actions({ db, clock, connection, operatorLog, changed = () => {} }: {
  db: Store;
  clock: Clock;
  connection: ConnectionEngine;
  operatorLog: (line: string) => void;
  changed?: () => void;
}): Actions {
  let stopped = false;
  let stream: AbortController | undefined;
  const movePart = (run: number, from: string, to: string) => {
    const sealer = sealerOf(db);
    const update = db.prepare("update message_parts set part = ? where message = ? and seq = ?");
    for (const p of db.prepare("select p.message, p.seq, p.part from message_parts p join messages m on m.id = p.message where m.run = ?").all(run) as Array<{ message: number; seq: number; part: string }>) {
      const part = JSON.parse(sealer.out("message_parts", "part", p.part));
      if (part?.kind === "action" && part.action === from) update.run(sealer.in("message_parts", "part", JSON.stringify({ kind: "action", action: to })), p.message, p.seq);
    }
  };
  const timers = new Set<() => void>();
  const later = (time: number, fn: () => void) => {
    const cancel = clock.at(time, () => {
      timers.delete(cancel);
      if (!stopped) fn();
    });
    timers.add(cancel);
  };

  const open = () => db.prepare(`select id, status, expires_at, asked_at from actions where status in ('pending', 'running', 'asking')
                                 union all select action as id, status, expires_at, asked_at from asides where status in ('pending', 'running', 'asking')`).all() as unknown as Array<Pick<Row, "id" | "status" | "expires_at" | "asked_at">>;
  const uncertain = () => db.prepare("select * from actions where status = 'uncertain'").all() as unknown as Row[];
  const unanswered = () => db.prepare("select a.* from actions a join runs r on r.id = a.run where a.status = 'inflight' and r.outcome is not null").all() as unknown as Row[];
  let askings = 0;
  const waiters = new Map<string, Set<(status: ActionStatus) => void>>();
  const statusOf = (id: string) => (db.prepare("select status from actions where id = ?").get(id) as { status: ActionStatus } | undefined)?.status ?? "gone";
  function moved(): void {
    changed();
    for (const [id, waiting] of waiters) {
      const status = statusOf(id);
      if (OPEN.includes(status)) continue;
      waiters.delete(id);
      for (const resolve of waiting) resolve(status);
    }
  }
  function look(id: string): void {
    later(clock.now() + WAIT_LOOK_MS, async () => {
      if (!waiters.has(id)) return;
      try {
        update(id, (await connection.request("GET", `/actions/${encodeURIComponent(id)}`)).status);
      } catch (error) {
        if (stopped) return;
        if (error instanceof Refused && error.status === 404) update(id, "gone");
      }
      if (!stopped && waiters.has(id)) look(id);
    });
  }

  function update(id: string, status: string): void {
    if (status !== "gone" && !KNOWN.has(status)) return;
    const { changes } = db.prepare("update actions set status = ?, status_at = ? where id = ? and status in ('pending', 'running', 'asking') and status != ?").run(status, clock.now(), id, status);
    const aside = db.prepare("update asides set status = ?, status_at = ? where action = ? and status in ('pending', 'running', 'asking') and status != ?").run(status, clock.now(), id, status);
    if (changes || aside.changes) moved();
    if (!OPEN.includes(status) && open().length === 0) closeStream();
  }

  function closeStream(): void {
    stream?.abort();
    stream = undefined;
  }

  type ListedAction = { id: string; status: string; account?: string; operation?: string; input?: string; fields?: string; expiresAt?: string; askedAt?: string; askedBy?: string; askedAgain?: string | null };
  async function actionAt(id: string): Promise<ListedAction | "gone"> {
    try {
      return await connection.request("GET", `/actions/${encodeURIComponent(id)}`);
    } catch (error) {
      if (error instanceof Refused && error.status === 404) return "gone";
      throw error;
    }
  }

  async function catchUp(): Promise<void> {
    const opened = open();
    const before = opened.map((r) => r.id);
    const asks = unanswered();
    const listed = [...opened, ...asks];
    let list: ListedAction[] = [];
    if (listed.length > 0) {
      const since = new Date(Math.min(...listed.map((r) => Math.min(r.asked_at, r.expires_at - LONGEST_WAIT_MS))) - SKEW_MS).toISOString();
      list = await connection.request("GET", `/actions?since=${encodeURIComponent(since)}`);
      if (stopped) return;
      for (const id of before) update(id, list.find((a) => a.id === id)?.status ?? "gone");
      if (asks.length > 0) {
        const known = new Set((db.prepare("select id from actions").all() as Array<{ id: string }>).map((r) => r.id));
        for (const ask of asks) {
          const made = list.find((a) => !known.has(a.id) && a.askedBy === ask.asked_by && a.account === ask.account && a.operation === ask.operation && KNOWN.has(a.status)
            && Date.parse(a.askedAt ?? "") >= ask.asked_at - RETRY_MS && digestOfListed(a) === ask.input_digest);
          if (!made) {
            db.prepare("delete from actions where id = ?").run(ask.id);
            continue;
          }
          known.add(made.id);
          db.prepare("update actions set id = ?, status = ?, expires_at = ?, status_at = ? where id = ?").run(made.id, made.status, Date.parse(made.expiresAt ?? "") || ask.expires_at, clock.now(), ask.id);
          moved();
          if (made.status === "pending") expiry({ id: made.id, expires_at: Date.parse(made.expiresAt ?? "") || ask.expires_at });
        }
      }
    }
    const unsure = uncertain();
    if (listed.length === 0 && unsure.length === 0) return;
    for (const row of unsure) {
      const found = list.find((a) => a.id === row.id) ?? await actionAt(row.id);
      if (stopped) return;
      if (found === "gone") {
        const { changes } = db.prepare("update actions set status = 'gone', status_at = ? where id = ? and status = 'uncertain'").run(clock.now(), row.id);
        if (changes) moved();
        continue;
      }
      const again = found.askedAgain ? (list.find((a) => a.id === found.askedAgain) ?? await actionAt(found.askedAgain)) : undefined;
      if (stopped) return;
      if (again && again !== "gone" && KNOWN.has(again.status) && !db.prepare("select 1 from actions where id = ?").get(again.id)) {
        const expires = Date.parse(again.expiresAt ?? "") || row.expires_at;
        const { changes } = db.prepare("update actions set id = ?, status = ?, expires_at = ?, status_at = ?, continued = 0 where id = ? and status = 'uncertain'").run(again.id, again.status, expires, clock.now(), row.id);
        if (changes) {
          movePart(row.run, row.id, again.id);
          moved();
          if (again.status === "pending") expiry({ id: again.id, expires_at: expires });
        }
      } else if (found.status === "done") {
        const { changes } = db.prepare("update actions set status = 'done', status_at = ? where id = ? and status = 'uncertain'").run(clock.now(), row.id);
        if (changes) moved();
      }
    }
    follow();
  }

  async function atExpiry(id: string): Promise<void> {
    let status: string;
    try {
      status = (await connection.request("GET", `/actions/${encodeURIComponent(id)}`)).status;
    } catch (error) {
      if (stopped) return;
      if (error instanceof Refused && error.status === 404) return update(id, "gone");
      return later(clock.now() + RETRY_MS, () => void atExpiry(id));
    }
    if (stopped) return;
    update(id, status);
    if (status === "pending") later(clock.now() + RETRY_MS, () => void atExpiry(id));
  }

  function follow(): void {
    if (stopped || stream || open().length === 0) return;
    const ending = new AbortController();
    stream = ending;
    void (async () => {
      try {
        const events = await connection.events(ending.signal);
        await catchUp();
        for await (const { type, data } of events) {
          if (type === "run finished" && data?.kind === "action" && typeof data.action === "string" && FINISHED.has(data.outcome)) {
            update(data.action, data.outcome);
          }
          if (type === "action denied" && typeof data?.id === "string") update(data.id, "denied");
          if (type === "action asking" && typeof data?.id === "string") update(data.id, "asking");
        }
      } catch (error) {
        if (!ending.signal.aborted && !(error instanceof Refused) && !(error instanceof ConnectionLost)) {
          operatorLog(`following the actions failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      } finally {
        if (stream === ending) stream = undefined;
      }
      if (!ending.signal.aborted) later(clock.now() + RETRY_MS, follow);
    })();
  }

  const expiry = (row: { id: string; expires_at: number }) => later(row.expires_at, () => void atExpiry(row.id));

  function lookUpUnanswered(): void {
    if (!stopped && unanswered().length) catchUp().catch(() => later(clock.now() + RETRY_MS, lookUpUnanswered));
  }

  async function lookQuietly(): Promise<void> {
    try {
      await catchUp();
    } catch {
    }
  }

  function follows(run: number, action: AskedAction): void {
    const status = action.status && KNOWN.has(action.status) ? action.status : "pending";
    db.prepare("insert or ignore into actions (id, run, account, operation, expires_at, status, asked_at, input_digest) values (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(action.id, run, action.account, action.operation, action.expiresAt, status, clock.now(), action.inputDigest ?? null);
    changed();
    if (status === "pending") expiry({ id: action.id, expires_at: action.expiresAt });
    follow();
  }

  return {
    open(task, run, account, operation, inputDigest) {
      const row = db.prepare(`select a.* from actions a join runs r on r.id = a.run
                              where r.task = ? and a.account = ? and a.operation = ? and a.input_digest = ?
                                and r.id > coalesce((select since_run from tasks where name = ?), 0)
                                and ${OCCURRENCE("r")} = (select ${OCCURRENCE("o")} from runs o where o.id = ?)
                                and (a.status in ('inflight', 'running', 'asking', 'uncertain', 'done') or (a.status = 'pending' and a.expires_at > ?))
                              order by a.rowid desc limit 1`).get(task, account, operation, inputDigest, task, run, clock.now()) as unknown as Row | undefined;
      return row && { id: row.id, status: row.status };
    },
    key(run, { account, operation, inputDigest }) {
      const at = db.prepare(`select r.task, ${OCCURRENCE("r")} as occurrence, (select count(*) from actions a where a.run = r.id and a.account = ? and a.operation = ? and a.input_digest = ?) as asked
                             from runs r where r.id = ?`).get(account, operation, inputDigest, run) as { task: string; occurrence: number; asked: number };
      return createHash("sha256").update(JSON.stringify([at.task, at.occurrence, account, operation, inputDigest, at.asked])).digest("hex");
    },
    asking(run, { account, operation, inputDigest, token }) {
      const id = `asking:${clock.now()}:${++askings}`;
      db.prepare("insert into actions (id, run, account, operation, expires_at, status, asked_at, input_digest, asked_by) values (?, ?, ?, ?, ?, 'inflight', ?, ?, ?)")
        .run(id, run, account, operation, clock.now() + LONGEST_WAIT_MS, clock.now(), inputDigest, `token:${token}`);
      return id;
    },
    answered(asking, action) {
      const row = db.prepare("select run from actions where id = ? and status = 'inflight'").get(asking) as { run: number } | undefined;
      if (!row) return;
      db.prepare("delete from actions where id = ?").run(asking);
      follows(row.run, action);
    },
    unasked(asking) {
      db.prepare("delete from actions where id = ? and status = 'inflight'").run(asking);
    },
    async takeOver(task, run, account, operation, inputDigest) {
      try {
        await catchUp();
      } catch (error) {
        if (unanswered().length) throw error;
      }
      const row = db.prepare(`select a.* from actions a join runs r on r.id = a.run
                              where r.task = ? and a.account = ? and a.operation = ? and a.input_digest = ? and a.status != 'inflight'
                                and r.id > coalesce((select since_run from tasks where name = ?), 0)
                                and ${OCCURRENCE("r")} = (select ${OCCURRENCE("o")} from runs o where o.id = ?)
                                and (a.status in ('running', 'asking', 'uncertain') or (a.status = 'pending' and a.expires_at > ?)
                                     or json_extract(r.outcome, '$.kind') in (${OUTCOMES_TAKEN_OVER.map(() => "?").join(", ")}))
                              order by a.rowid limit 1`).get(task, account, operation, inputDigest, task, run, clock.now(), ...OUTCOMES_TAKEN_OVER) as unknown as Row | undefined;
      if (!row) return undefined;
      db.prepare("update actions set run = ? where id = ?").run(run, row.id);
      changed();
      return { id: row.id, status: row.status };
    },
    settled(id, cancel) {
      const now = statusOf(id);
      if (!OPEN.includes(now)) return Promise.resolve(now);
      return new Promise((resolve, reject) => {
        const done = (status: ActionStatus) => {
          cancel.removeEventListener("abort", cancelled);
          resolve(status);
        };
        const cancelled = () => {
          waiters.get(id)?.delete(done);
          if (waiters.get(id)?.size === 0) waiters.delete(id);
          reject(new Cancelled());
        };
        if (cancel.aborted) return cancelled();
        cancel.addEventListener("abort", cancelled, { once: true });
        const first = !waiters.has(id);
        waiters.set(id, (waiters.get(id) ?? new Set()).add(done));
        if (first) look(id);
        follow();
      });
    },
    awaitingApproval() {
      const rows = db.prepare("select run from actions where id in (select value from json_each(?)) and status = 'pending'").all(JSON.stringify([...waiters.keys()])) as Array<{ run: number }>;
      return new Set(rows.map((r) => r.run));
    },
    async waiting(run) {
      await lookQuietly();
      return (db.prepare("select id from actions where run = ? and status in ('pending', 'asking') order by rowid").all(run) as Array<{ id: string }>).map((r) => r.id);
    },
    toContinue() {
      return (db.prepare("select * from actions where continued = 0 and status in ('done', 'failed', 'uncertain') order by rowid").all() as unknown as Row[]).map(toAction);
    },
    continued(id) {
      db.prepare("update actions set continued = 1 where id = ?").run(id);
    },
    aside(task, key, back, action) {
      const status = action.status && KNOWN.has(action.status) ? action.status : "pending";
      db.prepare(`insert into asides (task, key, back, action, status, expires_at, asked_at) values (?, ?, ?, ?, ?, ?, ?)
                  on conflict (task, key) do update set back = excluded.back, action = excluded.action, status = excluded.status,
                    expires_at = excluded.expires_at, asked_at = excluded.asked_at, status_at = null`)
        .run(task, key, back, action.id, status, action.expiresAt, clock.now());
      changed();
      if (status === "pending") expiry({ id: action.id, expires_at: action.expiresAt });
      follow();
    },
    ended: lookUpUnanswered,
    look: lookQuietly,
    start() {
      for (const row of open()) if (row.status === "pending") expiry(row);
      follow();
      lookUpUnanswered();
    },
    stop() {
      stopped = true;
      closeStream();
      for (const cancel of timers) cancel();
      timers.clear();
    },
  };
}
