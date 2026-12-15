import type { Actions } from "./actions.ts";
import { ModelRefused, type AgentRun, type ConversationTurn, type OneQuestion } from "./agent-run.ts";
import type { Assistant, Assistants, SwitchReason } from "./assistant.ts";
import type { Outcome } from "@yourcanvas/protocol/codes";
import { runCheck, type Woken } from "./check.ts";
import type { Clock } from "./clock.ts";
import type { ConnectionEngine } from "./connection-engine.ts";
import { Cancelled, Ends, fine, outcomeOf } from "./errors.ts";
import { changedTool } from "./reads.ts";
import { answerAsResult } from "./tiles.ts";
import { LimitWait } from "./limits.ts";
import type { Due, Listed, RunLog, Trigger, UsedOperation } from "./log.ts";
import { taskZone } from "./person-zone.ts";
import { questionPrompt } from "./prompt.ts";
import type { Memory } from "./memory.ts";
import { MEMORY_SLICE, reads } from "@yourcanvas/protocol/memory";
import type { HarnessQueue } from "./queue.ts";
import type { Refresher } from "./refresher.ts";
import type { Models } from "./models.ts";
import { misfit } from "./models.ts";
import type { Results } from "./results.ts";
import { runSteps, type Again, type Stepped } from "./steps.ts";
import type { Store } from "./store.ts";
import type { Harness, ModelChoice } from "./driver.ts";
import { isListStep, type ListStep, type OperationCall, type Task } from "@yourcanvas/protocol/widget/tasks";
import { aiPrompt, answerValues, type AiItem } from "./ai-step.ts";

export const DONE: Outcome = { kind: "done" };

export interface RunParts {
  connection: ConnectionEngine;
  db: Store;
  log: RunLog;
  results: Results;
  clock: Clock;
  agentRun: AgentRun;
  oneQuestion: OneQuestion;
  signedIn: (harness: Harness, choice: ModelChoice) => void;
  assistants: Assistants;
  pin: (task: string) => Assistant | undefined;
  models: Pick<Models, "atHand">;
  actions: Actions;
  queue: HarnessQueue;
  refresher: Pick<Refresher, "ready" | "held">;
  operatorLog: (line: string) => void;
  going: Map<number, Going>;
  mapsJson: (task: string) => boolean;
  city: () => string | null;
  zone: () => string;
  memory: Memory;
}

export interface Going {
  cancel: AbortController;
  ended: Promise<RunEnd>;
}

export function cancelRun(parts: Pick<RunParts, "going">, run: number): Promise<RunEnd> | undefined {
  const going = parts.going.get(run);
  going?.cancel.abort();
  return going?.ended;
}

const goingOn = (cancel: AbortSignal) => {
  if (cancel.aborted) throw new Cancelled();
};

const chosen = ({ model, effort }: ModelChoice): ModelChoice => ({ ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) });

export const startsHarness = (task: Task) => task.kind !== "fixed run";

export const isDone = (outcome: Outcome | null) => outcome?.kind === "done";

async function readWords(connection: ConnectionEngine): Promise<(call: OperationCall) => string> {
  let accounts: unknown = [];
  let operations: unknown = [];
  try {
    [accounts, operations] = await Promise.all([connection.request("GET", "/accounts"), connection.request("GET", "/operations")]);
  } catch {
  }
  const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);
  return (call) => {
    const account = list(accounts).find((a) => a?.id === call.account);
    const title = account && list(operations).find((o) => o?.source === account.source && o?.id === call.operation)?.title;
    return `${typeof title === "string" ? title : call.operation} on ${typeof account?.name === "string" ? account.name : call.account}`;
  };
}

const times = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

async function fixedRun(parts: RunParts, task: Task & { kind: "fixed run" }, run: number, startedAt: number, stepped: Stepped, cancel: AbortSignal, woken?: Woken): Promise<Outcome> {
  const made = await fixedResult(parts.connection, stepped, woken);
  goingOn(cancel);
  parts.results.set({ task: task.name, run: stepped.readBy ?? run, at: startedAt, ...made });
  parts.log.wrote(run, "result");
  return DONE;
}

export async function fixedResult(connection: ConnectionEngine, stepped: Stepped, woken?: Woken): Promise<{ markdown: string; json: unknown }> {
  const words = await readWords(connection);
  const lines = stepped.steps.map(({ step, each, output }) => (isListStep(step)
    ? `- A list of ${times(step.list.from.length, "list")}: ${times((output as { items: unknown[] }).items.length, "item")}`
    : `- ${words(step)}${each ? `, ${times(each.done.length, "time")}` : ""}${each?.skipped.length ? `, ${each.skipped.length} skipped` : ""}`));
  const skipped = stepped.steps.filter((s) => s.each?.skipped.length).map((s) => [s.step.id, s.each!.skipped]);
  const ends = stepped.steps.filter((s) => s.end !== undefined).map((s) => [s.step.id, s.end]);
  const by = woken ? `, woken by ${times(woken.items.length, "item")} of the check` : "";
  return {
    markdown: `A fixed run of ${times(stepped.steps.length, "step")}${by}:\n${lines.join("\n")}`,
    json: {
      steps: Object.fromEntries(stepped.steps.map((s) => [s.step.id, s.output])),
      ...(skipped.length ? { skipped: Object.fromEntries(skipped) } : {}),
      ...(ends.length ? { ends: Object.fromEntries(ends) } : {}),
      ...(woken ? { woken: woken.items } : {}),
    },
  };
}

const questionLog = (parts: RunParts, run: number, harness: Harness, sent: (effort: string) => void) => ({
  asked: (addresses: Listed[]) => parts.log.asked(run, addresses),
  turns: (turns: number) => parts.log.turns(run, turns),
  answered: (model: string) => parts.log.answered(run, model),
  shielded: (settings: string[]) => parts.log.shielded(run, settings),
  nearly: () => parts.log.nearly(run, harness),
  sent,
  toolsLeft: (tools: string[]) => parts.log.toolsLeft(run, tools),
});

async function oneQuestion(parts: RunParts, task: Task & { kind: "one question" }, harness: Harness, run: number, startedAt: number, stepped: Stepped, cancel: AbortSignal, choice: ModelChoice, sent: (effort: string) => void, woken?: Woken): Promise<Outcome> {
  const log = questionLog(parts, run, harness, sent);
  const read = reads(parts.memory.uses(), "one question", task.personal);
  const personInstructions = read.instructions ? parts.memory.instructions().text : "";
  const memory = read.memory ? parts.memory.slice(task.accounts, MEMORY_SLICE.oneQuestion, false).block : undefined;
  const answer = await parts.oneQuestion(task, harness, run, log, async () => questionPrompt({ prompt: task.what.prompt, steps: stepped, woken: woken?.items, city: parts.city() ?? undefined, timeZone: parts.zone(), taskZone: taskZone(task, parts.zone()), ...(personInstructions ? { personInstructions } : {}), ...(memory ? { memory } : {}) }), cancel, choice);
  const { markdown, json } = answerAsResult(answer);
  if (json === undefined && parts.mapsJson(task.name)) throw new Ends("the answer holds no JSON, which a tile of the task maps", { kind: "failed", detail: "the answer holds no JSON, which a tile of the task maps" });
  parts.results.set({ task: task.name, run, at: startedAt, markdown, ...(json === undefined ? {} : { json }) });
  parts.log.wrote(run, "result");
  return DONE;
}

async function ranKind(parts: RunParts, task: Task, harness: Harness, run: number, startedAt: number, used: (o: UsedOperation) => void, cancel: AbortSignal, choice: ModelChoice, sent: (effort: string) => void, woken?: Woken, conversation?: ConversationTurn, stepped?: Stepped): Promise<Outcome> {
  if (task.kind === "agent run") {
    await parts.actions.look();
    await parts.agentRun(task, harness, run, {
      asked: (addresses) => parts.log.asked(run, addresses),
      used,
      turns: (turns) => parts.log.turns(run, turns),
      answered: (model) => parts.log.answered(run, model),
      shielded: (settings) => parts.log.shielded(run, settings),
      nearly: () => parts.log.nearly(run, harness),
      sent,
      wrote: (what) => parts.log.wrote(run, what),
      actions: {
        open: (account, operation, inputDigest) => parts.actions.open(task.name, run, account, operation, inputDigest),
        key: (ask) => parts.actions.key(run, ask),
        asking: (ask) => parts.actions.asking(run, ask),
        answered: (asking, action) => parts.actions.answered(asking, action),
        unasked: (asking) => parts.actions.unasked(asking),
      },
    }, cancel, choice, woken, conversation);
    const waiting = await parts.actions.waiting(run);
    return waiting.length ? { kind: "waiting for you", actions: waiting } : DONE;
  }
  if (task.kind === "one question") return oneQuestion(parts, task, harness, run, startedAt, stepped!, cancel, choice, sent, woken);
  return fixedRun(parts, task, run, startedAt, stepped!, cancel, woken);
}

async function queued(parts: RunParts, task: Task, harness: Harness | undefined, run: number, dueAt: number, cancel: AbortSignal, go: () => Promise<Outcome>, ahead: boolean): Promise<Outcome> {
  if (!harness) return go();
  const end = await parts.queue.enter(harness, task, run, dueAt, cancel, ahead);
  try {
    return await go();
  } finally {
    end();
  }
}

export interface RunEnd {
  run: number;
  outcome: Outcome;
  ok: boolean;
  waitingForLimit: boolean;
  signInAgain: boolean;
}

export interface ByHand {
  begun?(run: number): void;
  quiet?: boolean;
}

export async function runTask(
  parts: RunParts, task: Task, trigger: Trigger, due?: Due,
  conversation?: ConversationTurn & { harness: Harness; fresh: boolean; begun(run: number): void; switched(harness: Harness): void },
  given: ModelChoice = {}, again?: Again, person = false, hand: ByHand = {},
): Promise<RunEnd> {
  const startedAt = parts.clock.now();
  const run = parts.log.start(task, trigger, startedAt, due, again !== undefined, hand.quiet);
  conversation?.begun(run);
  hand.begun?.(run);
  const cancel = new AbortController();
  let ended!: (end: RunEnd) => void;
  parts.going.set(run, { cancel, ended: new Promise<RunEnd>((resolve) => (ended = resolve)) });
  const signal = cancel.signal;
  const operations: UsedOperation[] = [];
  const used = (o: UsedOperation) => {
    operations.push(o);
    parts.log.used(run, operations);
  };
  let outcome: Outcome;
  let ok = true;
  let waitingForLimit = false;
  let signInAgain = false;
  let keep: (() => void) | undefined;
  let use: Assistant | undefined;
  let choice: ModelChoice = {};
  let sentEfforts = new Set<string>();
  const sent = (effort: string) => {
    if (sentEfforts.has(effort)) return;
    sentEfforts.add(effort);
    parts.log.sent(run, [...sentEfforts]);
  };
  const take = (a: Assistant, from?: { harness: Harness; reason: SwitchReason }) => {
    use = a;
    choice = chosen({ model: a.model, effort: a.effort, ...chosen(given) });
    sentEfforts = new Set();
    parts.log.assistant(run, a.harness, choice);
    if (from) {
      parts.log.switched(run, from, parts.clock.now());
      conversation?.switched(a.harness);
    }
  };
  try {
    let route: ReturnType<RunParts["assistants"]["route"]> | undefined;
    const fits = (a: Assistant) => {
      if (given.model || given.effort) return;
      const list = parts.models.atHand(a.harness);
      const wrong = list?.binding ? misfit(a, list) : undefined;
      if (wrong) throw wrong;
    };
    const other = () => {
      const to = route && "assistant" in route ? route.mayGo : undefined;
      return to && to.harness !== use?.harness && !signal.aborted && !parts.assistants.cannotRun(to.harness) ? to : undefined;
    };
    const harness = () => use?.harness;
    const ready = () => parts.refresher.ready(harness()!, parts.clock.now() + task.limits.seconds * 1000);
    const takeHarness = async () => {
      const to = parts.assistants.route(conversation ? { conversation: conversation.harness, fresh: conversation.fresh } : { pin: parts.pin(task.name) });
      route = to;
      if ("hold" in to) throw new Ends("choose your assistant in Settings", { kind: "no assistant" });
      take(to.assistant, to.switched && { harness: to.switched.from, reason: to.switched.reason });
      fits(to.assistant);
      try {
        await ready();
      } catch (error) {
        const other_ = outcomeOf(error)?.kind === "sign in again" ? other() : undefined;
        if (!other_) throw error;
        take(other_, { harness: harness()!, reason: "harness sign-in refused" });
        fits(other_);
        await ready();
      }
    };
    if (startsHarness(task)) await takeHarness();
    const askAi = async (step: ListStep, items: AiItem[]): Promise<Record<string, unknown>> => {
      if (!use) await takeHarness();
      parts.signedIn(harness()!, choice);
      const ai = step.list.ai!;
      const asked = { ...task, kind: "one question" as const, what: { steps: [], prompt: ai.prompt } };
      let answer = "";
      await queued(parts, task, harness(), run, due?.dueAt ?? startedAt, signal, async () => {
        await ready();
        goingOn(signal);
        answer = await parts.oneQuestion(asked, harness()!, run, questionLog(parts, run, harness()!, sent), async () => aiPrompt(ai, items), signal, choice);
        return DONE;
      }, conversation !== undefined);
      return answerValues(answer);
    };
    goingOn(signal);
    if (!again) {
      await changedTool(parts.connection, [...(task.check ? [task.check.read] : []), ...("steps" in task.what ? task.what.steps.flatMap((s) => (isListStep(s) ? [] : [s])) : [])]);
    }
    const checked = task.check && !again ? await runCheck({ ...parts, person, signal }, { ...task, check: task.check }, used, (c) => parts.log.checked(run, c)) : undefined;
    goingOn(signal);
    if (checked && "outcome" in checked) outcome = checked.outcome;
    else {
      if (task.kind === "fixed run") keep = checked?.keep;
      if (task.kind === "one question") parts.signedIn(harness()!, choice);
      const stepped = task.kind === "agent run" ? undefined : await runSteps({ ...parts, askAi, ...(again ? { again } : {}), person }, task, run, startedAt, used, signal, checked?.woken);
      goingOn(signal);
      const turn = () => (task.kind === "fixed run" ? undefined : harness());
      const attempt = () => queued(parts, task, turn(), run, due?.dueAt ?? startedAt, signal, async () => {
        if (turn()) await ready();
        goingOn(signal);
        keep = checked?.keep;
        return ranKind(parts, task, harness()!, run, startedAt, used, signal, choice, sent, checked?.woken, conversation, stepped);
      }, conversation !== undefined);
      try {
        outcome = await attempt();
      } catch (error) {
        const to = error instanceof ModelRefused ? other() : undefined;
        if (!to) throw error;
        take(to, { harness: (error as ModelRefused).harness, reason: "model refused" });
        fits(to);
        if (task.kind === "one question") parts.signedIn(to.harness, choice);
        outcome = await attempt();
      }
    }
    goingOn(signal);
  } catch (error) {
    const ended = outcomeOf(error);
    if (signal.aborted) outcome = { kind: "cancelled" };
    else if (ended) {
      outcome = ended;
      waitingForLimit = error instanceof LimitWait;
      signInAgain = outcome.kind === "sign in again";
    } else {
      parts.operatorLog(`internal error in run ${run}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      outcome = { kind: "internal" };
    }
    ok = !signal.aborted && ended !== undefined && fine(outcome);
  }
  if (!waitingForLimit) keep?.();
  parts.log.end(run, outcome, parts.clock.now());
  parts.actions.ended();
  parts.going.delete(run);
  const end = { run, outcome, ok, waitingForLimit, signInAgain };
  ended(end);
  return end;
}
