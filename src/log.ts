import type { Outcome } from "@yourcanvas/protocol/codes";
import { actionsByRun, type ActionStatus, type FollowedAction } from "./actions.ts";
import { outcomeLine } from "./errors.ts";
import type { SwitchReason } from "./assistant.ts";
import type { Asked } from "./filter.ts";
import { harnessName, type ModelChoice } from "./driver.ts";
import type { Store } from "./store.ts";
import type { Task } from "@yourcanvas/protocol/widget/tasks";
import type { Harness } from "./tasks.ts";

export type Trigger = "person" | "schedule";

const CUT_OFF: Outcome = { kind: "cut off by a restart", of: "engine" };

export interface Due {
  dueAt: number;
  missed: number;
  times: number;
}

export interface Listed extends Asked {
  forwarded?: true;
}

export interface UsedOperation {
  account?: string;
  operation: string;
  outcome: string;
}

export interface CheckCounts {
  items: number;
  new?: number;
  changed?: number;
  matches?: number;
}

export interface Run {
  id: number;
  task: string;
  trigger: Trigger;
  kind: Task["kind"];
  startedAt: number;
  endedAt: number | null;
  outcome: Outcome | null;
  operations: UsedOperation[];
  approvals: FollowedAction[];
  addresses: Listed[];
  lessShielded: string[];
  toolsLeft: string[];
  check: CheckCounts | null;
  dueAt: number | null;
  missed: number;
  dueTimes: number;
  turns: number | null;
  harness: Harness | null;
  switchedFrom: { harness: Harness; reason: SwitchReason } | null;
  model: string | null;
  effort: string | null;
  answeredBy: string | null;
  effortSent: string | null;
  queued: number | null;
  queuedAt: number | null;
  harnessAt: number | null;
  limitNearly: Harness | null;
  notesChanged: boolean;
  resultSet: boolean;
}

interface Row {
  id: number; task: string; trigger: Trigger; kind: Task["kind"]; started_at: number; ended_at: number | null; outcome: string | null; operations: string;
  addresses: string; less_shielded: string; tools_left: string; check_counts: string | null;
  due_at: number | null; missed: number; due_times: number; turns: number | null; queued: number | null; queued_at: number | null; harness_at: number | null; limit_nearly: Harness | null; notes_changed: number; result_set: number;
  model: string | null; effort: string | null; answered_by: string | null;
  harness: Harness | null; effort_sent: string | null; switched_from: string | null; switched_at: number | null; asked_again: number;
}

const toRun = (r: Row, approvals: FollowedAction[] = []): Run => ({
  id: r.id, task: r.task, trigger: r.trigger, kind: r.kind, startedAt: r.started_at, endedAt: r.ended_at, outcome: r.outcome === null ? null : JSON.parse(r.outcome), operations: JSON.parse(r.operations),
  approvals,
  addresses: JSON.parse(r.addresses),
  lessShielded: JSON.parse(r.less_shielded),
  toolsLeft: JSON.parse(r.tools_left),
  check: r.check_counts === null ? null : JSON.parse(r.check_counts),
  dueAt: r.due_at, missed: r.missed, dueTimes: r.due_times,
  turns: r.turns, harness: r.harness, switchedFrom: r.switched_from === null ? null : JSON.parse(r.switched_from),
  model: r.model, effort: r.effort, answeredBy: r.answered_by, effortSent: r.effort_sent, queued: r.queued, queuedAt: r.queued_at, harnessAt: r.harness_at, limitNearly: r.limit_nearly, notesChanged: r.notes_changed === 1, resultSet: r.result_set === 1,
});

export interface RunLog {
  start(task: Task, trigger: Trigger, at: number, due?: Due, askedAgain?: boolean, quiet?: boolean): number;
  used(run: number, operations: UsedOperation[]): void;
  asked(run: number, addresses: Listed[]): void;
  shielded(run: number, settings: string[]): void;
  toolsLeft(run: number, tools: string[]): void;
  checked(run: number, counts: CheckCounts): void;
  turns(run: number, turns: number): void;
  assistant(run: number, harness: Harness, choice: ModelChoice): void;
  switched(run: number, from: { harness: Harness; reason: SwitchReason }, at: number): void;
  sent(run: number, efforts: string[]): void;
  answered(run: number, model: string): void;
  waiting(run: number, at: number): void;
  queued(run: number, ms: number, at: number): void;
  nearly(run: number, harness: Harness): void;
  harnessRuns(task: string, since: number): number;
  wrote(run: number, what: "notes" | "result"): void;
  end(run: number, outcome: Outcome, at: number): void;
  cutOff(at: number): Array<Run & { askedAgain: boolean }>;
  page(of: { task?: string; before?: number; limit: number }): { runs: Run[]; more: boolean };
  open(): Run[];
  last(task: string): Run | undefined;
  lastEnded(task: string): Run | undefined;
  get(run: number): Run | undefined;
}

export function runLog(db: Store, changed: () => void = () => {}): RunLog {
  const withApprovals = (rows: Row[]) => {
    const approvals = actionsByRun(db, rows.map((r) => r.id));
    return rows.map((r) => toRun(r, approvals.get(r.id)));
  };
  return {
    start(task, trigger, at, due, askedAgain = false, quiet = false) {
      const row = db.prepare("insert into runs (task, trigger, kind, started_at, due_at, missed, due_times, asked_again, quiet) values (?, ?, ?, ?, ?, ?, ?, ?, ?) returning id")
        .get(task.name, trigger, task.kind, at, due?.dueAt ?? null, due?.missed ?? 0, due?.times ?? 0, askedAgain ? 1 : 0, quiet ? 1 : 0) as { id: number };
      changed();
      return row.id;
    },
    used(run, operations) {
      db.prepare("update runs set operations = ? where id = ?").run(JSON.stringify(operations), run);
    },
    asked(run, addresses) {
      db.prepare("update runs set addresses = ? where id = ?").run(JSON.stringify(addresses.map(({ host, port, allowed, forwarded }) => ({ host, port, allowed, ...(forwarded ? { forwarded } : {}) }))), run);
    },
    shielded(run, settings) {
      db.prepare("update runs set less_shielded = ? where id = ?").run(JSON.stringify(settings), run);
    },
    toolsLeft(run, tools) {
      db.prepare("update runs set tools_left = ? where id = ?").run(JSON.stringify(tools), run);
    },
    checked(run, counts) {
      db.prepare("update runs set check_counts = ? where id = ?").run(JSON.stringify(counts), run);
    },
    turns(run, turns) {
      db.prepare("update runs set turns = ? where id = ?").run(turns, run);
    },
    assistant(run, harness, { model, effort }) {
      db.prepare("update runs set harness = ?, model = ?, effort = ?, effort_sent = null where id = ?").run(harness, model ?? null, effort ?? null, run);
    },
    switched(run, from, at) {
      db.prepare("update runs set switched_from = ?, switched_at = ? where id = ?").run(JSON.stringify(from), at, run);
      changed();
    },
    sent(run, efforts) {
      db.prepare("update runs set effort_sent = ? where id = ?").run(efforts.join(", "), run);
    },
    answered(run, model) {
      db.prepare("update runs set answered_by = ? where id = ?").run(model, run);
    },
    waiting(run, at) {
      db.prepare("update runs set queued_at = ? where id = ?").run(at, run);
      changed();
    },
    queued(run, ms, at) {
      db.prepare("update runs set queued = ?, harness_at = ? where id = ?").run(ms, at, run);
      changed();
    },
    nearly(run, harness) {
      db.prepare("update runs set limit_nearly = ? where id = ?").run(harness, run);
    },
    harnessRuns(task, since) {
      return (db.prepare("select count(*) as n from runs where task = ? and harness_at > ? and id > coalesce((select since_run from tasks where name = ?), 0)").get(task, since, task) as { n: number }).n;
    },
    wrote(run, what) {
      db.prepare(`update runs set ${what === "notes" ? "notes_changed" : "result_set"} = 1 where id = ?`).run(run);
    },
    end(run, outcome, at) {
      db.prepare("update runs set outcome = ?, ended_at = ? where id = ?").run(JSON.stringify(outcome), at, run);
      changed();
    },
    cutOff(at) {
      const rows = db.prepare("update runs set outcome = ?, ended_at = ? where outcome is null returning *").all(JSON.stringify(CUT_OFF), at) as unknown as Row[];
      if (rows.length) changed();
      return rows.map((r) => ({ ...toRun(r), askedAgain: r.asked_again === 1 }));
    },
    page({ task, before, limit }) {
      // A task's runs through its index: the `? is null or` form would read the whole log for a task with few runs.
      const rows = (task === undefined
        ? db.prepare("select * from runs where (? is null or id < ?) order by id desc limit ?").all(before ?? null, before ?? null, limit + 1)
        : db.prepare("select * from runs where task = ? and (? is null or id < ?) order by id desc limit ?").all(task, before ?? null, before ?? null, limit + 1)) as unknown as Row[];
      return { runs: withApprovals(rows.slice(0, limit)), more: rows.length > limit };
    },
    open() {
      return withApprovals(db.prepare("select * from runs where outcome is null order by id").all() as unknown as Row[]);
    },
    last(task) {
      const row = db.prepare("select * from runs where task = ? and id > coalesce((select since_run from tasks where name = ?), 0) order by id desc limit 1").get(task, task) as unknown as Row | undefined;
      return row && toRun(row);
    },
    lastEnded(task) {
      const row = db.prepare("select * from runs where task = ? and outcome is not null and id > coalesce((select since_run from tasks where name = ?), 0) order by id desc limit 1").get(task, task) as unknown as Row | undefined;
      return row && toRun(row);
    },
    get(run) {
      const row = db.prepare("select * from runs where id = ?").get(run) as unknown as Row | undefined;
      return row && toRun(row, actionsByRun(db, [row.id]).get(row.id));
    },
  };
}

export const plainTime = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");

const WAKE_WORDS = { new: "new", changed: "changed", matches: "matching" } as const;

const checkLine = (c: CheckCounts) =>
  [`${c.items} item${c.items === 1 ? "" : "s"}`, ...(["new", "changed", "matches"] as const).filter((w) => c[w] !== undefined).map((w) => `${c[w]} ${WAKE_WORDS[w]}`)].join(", ");

const FATES: Record<ActionStatus, string> = {
  pending: "waiting for your approval",
  running: "approved, running",
  asking: "waiting for your answer",
  denied: "denied",
  expired: "expired",
  done: "done",
  failed: "failed",
  uncertain: "uncertain",
  gone: "gone from the connection engine",
};

const TRIGGERS: Record<Trigger, string> = { person: "the person", schedule: "the schedule" };

function modelLines(run: Run): string[] {
  const switched = run.switchedFrom && run.harness ? [`  assistant: ${harnessName(run.harness)}, in place of ${harnessName(run.switchedFrom.harness)}: ${run.switchedFrom.reason}`] : [];
  if (run.model === null && run.effort === null) return switched;
  const answered = run.answeredBy === null ? "" : `, answered by ${run.answeredBy}`;
  const sent = run.effortSent !== null && run.effortSent !== run.effort ? `, sent as ${run.effortSent}` : "";
  return [...switched, `  model: ${run.model ?? "its own"}${answered}`, ...(run.effort === null ? [] : [`  effort: ${run.effort}${sent}`])];
}

export function formatRun(run: Run): string {
  const took = run.endedAt === null ? "still running" : `${((run.endedAt - run.startedAt) / 1000).toFixed(1)} seconds`;
  const address = (a: Asked) => (a.port === 0 ? "something that is no address" : `${a.host.includes(":") ? `[${a.host}]` : a.host}:${a.port}`);
  const addresses = run.addresses.map((a) => `${address(a)} ${a.forwarded ? "through this engine" : a.allowed ? "allowed" : "refused"}`).join(", ") || "none";
  const operations = run.operations.map((o) => `${o.operation}${o.account === undefined ? "" : ` on ${o.account}`} (${o.outcome})`).join(", ") || "none";
  const approvals = run.approvals.map((a) => `${a.operation} on ${a.account}, action ${a.id}: ${FATES[a.status]}`).join("; ") || "none";
  return [
    `Run ${run.id} of ${JSON.stringify(run.task)}, ${plainTime(run.startedAt)}, ${took}`,
    `  started by: ${TRIGGERS[run.trigger]}`,
    `  kind: ${run.kind}`,
    ...(run.missed > 0 && run.dueAt !== null ? [`  late: due at ${plainTime(run.dueAt)}, missed ${run.missed} time${run.missed === 1 ? "" : "s"}`] : []),
    ...(run.queued ? [`  queued: ${(run.queued / 1000).toFixed(1)} seconds`] : []),
    `  operations: ${operations}`,
    `  approvals: ${approvals}`,
    ...(run.kind === "fixed run" ? [] : [`  addresses: ${addresses}`]),
    ...(run.lessShielded.length ? [`  less shielded: ${run.lessShielded.join(", ")}`] : []),
    ...(run.toolsLeft.length ? [`  tools left: ${run.toolsLeft.join(", ")}`] : []),
    ...(run.check ? [`  check: ${checkLine(run.check)}`] : []),
    ...modelLines(run),
    `  turns: ${run.turns ?? 0}`,
    ...(run.limitNearly ? [`  warning: the limit of ${harnessName(run.limitNearly)} is nearly used up`] : []),
    ...(run.notesChanged ? ["  notes: changed"] : []),
    ...(run.resultSet ? ["  result: set"] : []),
    `  outcome: ${outcomeLine(run.outcome)}`,
  ].join("\n");
}
