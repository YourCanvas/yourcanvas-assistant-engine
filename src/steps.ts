import type { Outcome } from "@yourcanvas/protocol/codes";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import { catalogFrom, chosen, listed, stepsAgainst, stepWords, unfitInput, type Catalog } from "@yourcanvas/protocol/widget/steps";
import { isEachSetting, isListStep, referencesIn, type EachFrom, type ListStep, type Reference, type Step, type Task, type TaskStep } from "@yourcanvas/protocol/widget/tasks";
import { withAi, type AiItem } from "./ai-step.ts";
import type { Store } from "./store.ts";
import { resolveSettings } from "@yourcanvas/protocol/widget/settings";
import { inputDigest, type Actions, type AskedAction } from "./actions.ts";
import { at, looseCanonical as canonical } from "@yourcanvas/protocol/widget/values";
import type { Woken } from "./check.ts";
import type { Clock } from "./clock.ts";
import { ConnectionLost, engineRefused, Refused, type ConnectionEngine } from "./connection-engine.ts";
import { Cancelled, Ends, outcomeOf, stoppedAtLimit } from "./errors.ts";
import type { UsedOperation } from "./log.ts";
import { taskZone } from "./person-zone.ts";
import { callRead, changedTool, cutOff, onlyViaBrowser, sessions as sessionsOf, toolChanged, type ReadOutput, type SessionParts } from "./reads.ts";
import { RECONNECT } from "./tiles.ts";

export async function catalogOf(connection: ConnectionEngine): Promise<Catalog> {
  const [accounts, operations] = await Promise.all([connection.request("GET", "/accounts"), connection.request("GET", "/operations")]);
  return catalogFrom(accounts, operations);
}

class Unfit extends Error {}

class NotDone extends Plain {
  readonly action?: { id: string; status: "denied" | "expired" | "failed" | "gone" | "uncertain" };
  constructor(message: string, action?: NotDone["action"]) {
    super(message);
    this.action = action;
  }
}

const stepOutcome = (step: Step, error: Unfit | NotDone, words: string): Outcome =>
  error instanceof NotDone && error.action ? { kind: "action not done", action: error.action.id, status: error.action.status }
    : { kind: "step stopped", step: step.id, detail: `${words}: ${error.message}` };

function resolved(input: unknown, outputs: Map<string, unknown>, item: unknown): unknown {
  const value = (ref: Reference) => {
    const [got, path, of] = "$item" in ref ? [at(item, ref.$item), ref.$item, "the item"] : [at(outputs.get(ref.$from), ref.path), ref.path, `the step ${JSON.stringify(ref.$from)}`];
    if (got === undefined) throw new Unfit(`${of} has no "${path}"`);
    return got;
  };
  const walk = (v: unknown): unknown => {
    if (referencesIn(v).length === 0) return v;
    if (referencesIn(v)[0].at === "") return value(v as Reference);
    if (Array.isArray(v)) return v.map(walk);
    return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, walk(x)]));
  };
  return walk(input);
}

interface EachOutput {
  done: Array<{ item: unknown; output: unknown }>;
  skipped: Array<{ item: unknown; reason: Outcome }>;
}

export interface Stepped {
  steps: Array<{ step: TaskStep; words: string; output: unknown; each?: EachOutput; end?: boolean }>;
  readBy?: number;
}

export interface Again {
  run: number;
  steps: Record<string, unknown>;
  ends?: Record<string, boolean>;
  id: string;
  ask: string;
}

interface StepParts extends SessionParts {
  clock: Clock;
  db: Store;
  actions: Actions;
  askAi?: (step: ListStep, items: AiItem[]) => Promise<Record<string, unknown>>;
  readsOnly?: true;
  answers?: Map<string, unknown>;
  again?: Again;
  person?: boolean;
  zone: () => string;
}

const NOT_DONE: Record<string, string> = {
  denied: "you denied it", expired: "nobody approved it in time", failed: "it failed", gone: "the connection engine no longer has it",
  uncertain: "it may or may not have happened: only you can settle that",
};

export async function runSteps(parts: StepParts, task: Task & { what: { steps: TaskStep[] } }, run: number, startedAt: number, used: (o: UsedOperation) => void, cancel: AbortSignal, woken?: Woken): Promise<Stepped> {
  const goingOn = () => {
    if (cancel.aborted) throw new Cancelled();
  };
  let catalog: Catalog;
  try {
    catalog = await catalogOf(parts.connection);
  } catch (error) {
    if (error instanceof Refused) throw engineRefused(`its list of accounts or operations: ${error.message}`);
    throw error;
  }
  const wrong = stepsAgainst(task, catalog);
  if (wrong) throw new Ends(`${wrong[0].toLowerCase()}${wrong.slice(1).replace(/\.$/, "")}`, { kind: "task invalid", detail: wrong });
  const steps = resolveSettings(task.what.steps, task.settings);
  const timeZone = taskZone(task, parts.zone());
  const held = sessionsOf(parts, task.accounts, { person: parts.person, timeZone, signal: cancel });
  let left = task.limits.seconds * 1000;
  let since = parts.clock.now();
  const session = async () => {
    left -= parts.clock.now() - since;
    since = parts.clock.now();
    if (left <= 0) throw stoppedAtLimit();
    return held.get(left);
  };
  const outputs = new Map<string, unknown>();
  const done: Stepped["steps"] = [];

  const read = ({ output, end }: ReadOutput) => ({ output, ...(typeof end === "boolean" ? { end } : {}) });
  async function call(step: Step, input: Record<string, unknown>): Promise<{ output: unknown; end?: boolean }> {
    const listed = catalog.operation(step.account, step.operation);
    const unfit = unfitInput(listed, input);
    if (unfit) throw new Unfit(unfit);
    goingOn();
    if (parts.readsOnly && listed?.source?.startsWith("mcp:")) {
      if (parts.answers?.has(step.id)) return { output: parts.answers.get(step.id) };
      throw new Unfit("it is a tool of an MCP server, and a preview calls none");
    }
    try {
      if (listed?.effect !== "action") {
        if (woken && !step.each && referencesIn(step.input).length === 0 && woken.read.account === step.account && woken.read.operation === step.operation && canonical(woken.read.input) === canonical(input)) {
          return read(woken.read);
        }
        return read(await callRead((await session()).session, { account: step.account, operation: step.operation, input }, used));
      }
      if (parts.readsOnly) throw new Unfit("it is an action, and a preview only reads");
      return { output: await act(step, input) };
    } catch (error) {
      if (listed?.source?.startsWith("mcp:") && !(error instanceof Cancelled) && outcomeOf(error)?.kind !== "tool changed") await changedTool(parts.connection, [step]);
      throw error;
    }
  }

  async function act(step: Step, input: Record<string, unknown>): Promise<unknown> {
    const digest = inputDigest(input);
    let id = (await parts.actions.takeOver(task.name, run, step.account, step.operation, digest))?.id;
    if (id === undefined) {
      const { session: s, token } = await session();
      const key = parts.actions.key(run, { account: step.account, operation: step.operation, inputDigest: digest });
      const asking = parts.actions.asking(run, { account: step.account, operation: step.operation, inputDigest: digest, token: token.id });
      let answer;
      try {
        answer = await s.call("ask_action", { account: step.account, operation: step.operation, input, key });
      } catch (error) {
        used({ account: step.account, operation: step.operation, outcome: "no answer" });
        throw error instanceof ConnectionLost ? cutOff() : error;
      }
      if (answer.refused !== undefined) {
        parts.actions.unasked(asking);
        used({ account: step.account, operation: step.operation, outcome: "refused" });
        if (answer.code === "only via browser") throw onlyViaBrowser(step.account, step.operation);
        throw new NotDone(`the connection engine refused it: ${answer.refused}`);
      }
      const { id: made, account, operation, expiresAt, status } = (answer.data ?? {}) as Record<string, unknown>;
      const expiry = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
      if (typeof made !== "string" || typeof account !== "string" || typeof operation !== "string" || Number.isNaN(expiry)) {
        parts.actions.unasked(asking);
        throw new NotDone("the connection engine's answer named no action");
      }
      parts.actions.answered(asking, { id: made, account, operation, expiresAt: expiry, inputDigest: digest, ...(status === "running" || status === "asking" ? { status } : {}) } satisfies AskedAction);
      used({ account: step.account, operation: step.operation, outcome: "asked" });
      id = made;
    }
    left -= parts.clock.now() - since;
    await held.close();
    const status = await parts.actions.settled(id, cancel);
    since = parts.clock.now();
    if (status === "failed") await failedAction(step, id);
    if (status !== "done") {
      throw new NotDone(`action ${id} was not done: ${NOT_DONE[status] ?? status}`, status in NOT_DONE ? { id, status: status as NonNullable<NotDone["action"]>["status"] } : undefined);
    }
    try {
      return (await parts.connection.request("GET", `/actions/${encodeURIComponent(id)}`))?.receipt ?? null;
    } catch (error) {
      if (error instanceof ConnectionLost) throw cutOff();
      throw new NotDone(`action ${id} was done, and its receipt could not be read`);
    }
  }

  async function failedAction(step: Step, id: string): Promise<void> {
    const mcp = catalog.operation(step.account, step.operation)?.source?.startsWith("mcp:");
    let reason: unknown;
    let accounts: Array<{ id: string; name?: unknown }> | undefined;
    try {
      const got = await parts.connection.request("GET", `/actions/${encodeURIComponent(id)}`);
      reason = got?.reason;
      if (mcp && RECONNECT.includes(String(reason))) accounts = await parts.connection.request("GET", "/accounts");
    } catch (error) {
      if (error instanceof ConnectionLost) throw cutOff();
      return;
    }
    if (reason === "only via browser") throw onlyViaBrowser(step.account, step.operation);
    if (!mcp) return;
    if (reason === "changed") throw toolChanged(step.account, step.operation);
    if (RECONNECT.includes(String(reason))) {
      const name = accounts?.find((a) => a.id === step.account)?.name;
      const account = typeof name === "string" ? name : step.account;
      throw new Ends(`signed out of ${account}`, { kind: "signed out", account });
    }
  }

  try {
    for (const step of steps) {
      goingOn();
      const words = stepWords(catalog, step);
      if (isListStep(step)) {
        let output: unknown;
        try {
          output = listed(step, outputs, { now: startedAt, timeZone });
        } catch (error) {
          if (!(error instanceof Plain)) throw error;
          throw new Ends(`the step ${JSON.stringify(step.id)} (${words}) stopped: ${error.message}`, { kind: "step stopped", step: step.id, detail: `${words}: ${error.message}` });
        }
        if (step.list.ai) {
          const ask = parts.readsOnly || !parts.askAi ? undefined : async (items: AiItem[]) => {
            left -= parts.clock.now() - since;
            await held.close();
            try {
              return await parts.askAi!(step, items);
            } finally {
              since = parts.clock.now();
            }
          };
          output = await withAi(parts.db, parts.clock, task.name, step, output as { items: unknown[] }, ask, parts.again && { id: parts.again.id, ask: parts.again.ask });
        }
        outputs.set(step.id, output);
        done.push({ step, words, output });
        continue;
      }
      if (parts.again) {
        const output = parts.again.steps[step.id];
        if (output === undefined) throw new Ends(`the latest result has no output of the step ${JSON.stringify(step.id)}: run the task again first`, { kind: "step stopped", step: step.id, detail: `${words}: the latest result has none of its output` });
        outputs.set(step.id, output);
        const end = parts.again.ends?.[step.id];
        done.push({ step, words, output, ...(step.each ? { each: { done: output as EachOutput["done"], skipped: [] } } : {}), ...(end === undefined ? {} : { end }) });
        continue;
      }
      if (!step.each) {
        let output: unknown;
        let end: boolean | undefined;
        try {
          ({ output, end } = await call(step, resolved(step.input, outputs, undefined) as Record<string, unknown>));
        } catch (error) {
          if (error instanceof Unfit || error instanceof NotDone) throw new Ends(`the step ${JSON.stringify(step.id)} (${words}) stopped: ${error.message}`, stepOutcome(step, error, words));
          throw error;
        }
        outputs.set(step.id, output);
        done.push({ step, words, output, ...(end === undefined ? {} : { end }) });
        continue;
      }
      const list = isEachSetting(step.each) ? step.each.values ?? [] : at(outputs.get(step.each.$from), step.each.items);
      if (!Array.isArray(list)) {
        const { $from, items } = step.each as EachFrom;
        const why = `the step ${JSON.stringify($from)} gave no list at "${items}"`;
        throw new Ends(`the step ${JSON.stringify(step.id)} (${words}) stopped: ${why}`, { kind: "step stopped", step: step.id, detail: `${words}: ${why}` });
      }
      const each: EachOutput = { done: [], skipped: [] };
      for (const { key, item } of chosen(list, step.each)) {
        goingOn();
        try {
          each.done.push({ item: key, output: (await call(step, resolved(step.input, outputs, item) as Record<string, unknown>)).output });
        } catch (error) {
          const stops = !(error instanceof Plain || error instanceof Unfit) || error instanceof ConnectionLost || error instanceof Cancelled || outcomeOf(error)?.kind === "at limit" || outcomeOf(error)?.kind === "tool changed" || outcomeOf(error)?.kind === "only via browser";
          if (stops) throw error;
          each.skipped.push({ item: key, reason: error instanceof Unfit || error instanceof NotDone ? stepOutcome(step, error, words) : outcomeOf(error)! });
        }
      }
      outputs.set(step.id, each.done);
      done.push({ step, words, output: each.done, each });
    }
  } finally {
    await held.close();
  }
  return { steps: done, ...(parts.again ? { readBy: parts.again.run } : {}) };
}
