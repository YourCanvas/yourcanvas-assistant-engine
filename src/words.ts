import { readFileSync } from "node:fs";
import path from "node:path";
import { openStream, request, type Answer } from "./command-socket.ts";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import type { EngineEvent } from "./events.ts";
import { formatRun, plainTime, type Run } from "./log.ts";
import type { Proposal } from "./proposals.ts";
import type { Result } from "@yourcanvas/protocol/widget/tiles";
import { formatResult } from "./results.ts";
import type { Outcome } from "@yourcanvas/protocol/codes";
import { outcomeLine, refusalLine } from "./errors.ts";
import type { Flow } from "@yourcanvas/protocol/widget/steps";
import { DRIVERS, harnessName, harnessNamed } from "./driver.ts";
import { PROVIDERS, type ProviderId } from "./providers/provider.ts";
import type { Task } from "@yourcanvas/protocol/widget/tasks";
import type { Harness } from "./tasks.ts";

export interface Said {
  ok: boolean;
  output: string;
}

interface Spoken {
  command: string;
  input: object;
  say(data: any): string | { failed: string };
  first?: { command: string; input: object; into(data: any): object };
  accept?: string;
}

const quoted = (name: string) => JSON.stringify(name);
const runsNext = (next: number | null) => (next === null ? "" : ` It runs next at ${plainTime(next)}.`);

function jsonFile(file: string, cwd: string, notJson: (file: string, error: Error) => string): unknown {
  const at = path.resolve(cwd, file);
  let text: string;
  try {
    text = readFileSync(at, "utf8");
  } catch {
    throw new Plain(`There is no file ${at}.`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Plain(notJson(at, error as Error));
  }
}

const UNACCEPTED = "It is saved or run only with these flows accepted.";

const ACCEPT = ["accept", "flows"];
const accepting = (args: string[]) => args.length > ACCEPT.length && args.slice(-ACCEPT.length).join(" ") === ACCEPT.join(" ");
const unaccepted = (args: string[]) => (accepting(args) ? args.slice(0, -ACCEPT.length) : args);

const taskFile = (args: string[], cwd: string, use: string) => {
  if (unaccepted(args).length !== 1) throw new Plain(`Give one file: task ${use} <file> [accept flows]`);
  return jsonFile(args[0], cwd, (_, error) => `This task cannot be saved. The file is not JSON: ${error.message}`);
};

const flowLines = (flows: Flow[]) =>
  flows.map((f) => `- "${f.from.path}" of ${f.from.operation} on ${f.from.account} goes into "${f.to.input}" of ${f.to.operation} on ${f.to.account}`);

const saving = (args: string[], cwd: string, use: "add" | "edit"): Spoken => {
  const task = taskFile(args, cwd, use);
  return {
    command: use === "add" ? "task.add" : "task.edit",
    input: { task },
    say: (data) => changed(use === "add" ? "new" : "change", data),
    ...(accepting(args) ? { first: { command: "task.flows", input: { task }, into: ({ flows }) => ({ flows }) } } : { accept: `task ${use} ${args[0]} accept flows` }),
  };
};

const oneTask = (args: string[], use: string) => {
  if (args.length !== 1) throw new Plain(`Give one task: ${use} <task>`);
  return args[0];
};

const chosenRun = (args: string[]): { name: string; model?: string; effort?: string } => {
  const use = "Give the task, then any of model <model> and effort <effort>: task run <task> [model <model>] [effort <effort>]";
  const [name, ...rest] = args;
  if (name === undefined) throw new Plain(use);
  const given: { model?: string; effort?: string } = {};
  for (let i = 0; i < rest.length; i += 2) {
    const [word, value] = [rest[i], rest[i + 1]];
    if ((word !== "model" && word !== "effort") || value === undefined || given[word] !== undefined) throw new Plain(use);
    given[word] = value;
  }
  return { name, ...given };
};

const oneNumber = (args: string[], use: string, what: string) => {
  if (args.length !== 1 || !/^\d+$/.test(args[0])) throw new Plain(`Give one ${what} by its number: ${use} <id>`);
  return Number(args[0]);
};

const harnessAndFile = (args: string[], cwd: string, use: string, kind: string): { harness: Harness; given: unknown } => {
  if (args.length < 2) throw new Plain(`Give the harness and the file: ${use}`);
  const harness = harnessNamed(args.slice(0, -1).join(" "));
  return { harness, given: jsonFile(args.at(-1)!, cwd, (file) => `The file ${file} is not ${kind}: it is not JSON.`) };
};

const whenWords = (when: Task["when"]) => (when === "by hand" ? "by hand" : `${when.rrule} (${when.timeZone})`);

function runEnd(data: { outcome: Outcome; ok: boolean }, shown: string, done: string) {
  const ended = `The run of ${shown} ended: ${outcomeLine(data.outcome)}.`;
  if (!data.ok) return { failed: ended };
  return data.outcome.kind === "done" ? done : ended;
}

function changed(change: "new" | "change" | "settings" | "off" | "remove", { name, next, tried }: { name: string; next: number | null; tried?: number | null }) {
  const n = quoted(name);
  const kept = tried == null ? "" : ` It starts with the result of its try, run ${tried}.`;
  if (change === "new") return `Saved the task ${n}.${runsNext(next)}${kept} Run it with: task run ${n}`;
  if (change === "change") return `Changed the task ${n}.${runsNext(next)}`;
  if (change === "settings") return `Changed the settings of the task ${n}; it runs once now.${runsNext(next)}`;
  if (change === "off") return `The task ${n} is off: it runs only by hand, until: task on ${n}`;
  return `Removed the task ${n}. Its runs stay in the log.`;
}

function formatProposal(p: Proposal & { changedFields: string[] | null; flows: Flow[] | null }) {
  const name = quoted(p.name);
  const changes = p.changedFields === null ? ", which is not there now" : ` (changes ${p.changedFields.join(", ")})`;
  const what = p.change === "new" ? `a new task ${name}` : p.change === "off" ? `turn the task ${name} off` : p.change === "remove" ? `remove the task ${name}`
    : p.change === "settings" ? `new values for the settings of the task ${name}: ${JSON.stringify(p.settings)}` : `a change to the task ${name}${changes}`;
  const task = p.task ? JSON.stringify(p.task, null, 2).split("\n").map((line) => `  ${line}`) : [];
  const flows = p.flows?.length ? p.flows : [];
  const then = `proposal yes ${p.id}${flows.length ? " accept flows" : ""}, or proposal no ${p.id}`;
  return [
    `Task proposal ${p.id}, from run ${p.from.run} of ${quoted(p.from.task)}, ${plainTime(p.at)}: ${what}.`,
    ...task,
    ...(flows.length ? ["It takes what it reads on one account to another:", ...flowLines(flows)] : []),
    ...(p.widget != null ? [`It changes widget ${p.widget}, on the canvases it stands on.`] : p.tile ? ["It comes with a tile: say yes where you choose the canvases it goes on."] : []),
    ...(p.options ? [`It offers ${p.options.length} tiles to choose from: ${p.options.map((o, i) => `${i}, ${o.why}`).join("; ")}. Choose one where you choose the canvases it goes on.`] : []),
    p.task ? `Run it by hand: proposal run ${p.id}${flows.length ? " accept flows" : ""}. Then: ${then}` : `Then: ${then}`,
  ].join("\n");
}

type Sub = (args: string[], cwd: string) => Spoken;

const TASK: Record<string, Sub> = {
  list: () => ({
    command: "task.list",
    input: {},
    say: ({ tasks }: { tasks: Array<{ name: string; kind: string; when: Task["when"]; on: boolean; next: number | null; last: { run: number; outcome: Outcome } | null; running: number | null }> }) =>
      tasks.length === 0 ? "No task." : tasks.map((t) => [
        `${quoted(t.name)}: ${t.kind}, ${whenWords(t.when)}${t.on ? "" : ", off"}.`,
        ...(t.next === null ? [] : [`  runs next at ${plainTime(t.next)}`]),
        `  last run: ${t.running !== null ? `run ${t.running}, still running` : t.last ? `run ${t.last.run}, ${outcomeLine(t.last.outcome)}` : "none"}`,
      ].join("\n")).join("\n"),
  }),
  show: (args) => ({
    command: "task.get",
    input: { name: oneTask(args, "task show") },
    say: ({ task, flows, next }: { task: Task; flows: Flow[]; next: number | null }) =>
      [JSON.stringify(task, null, 2), ...(flows.length ? ["It takes what it reads on one account to another:", ...flowLines(flows)] : []), ...(next === null ? [] : [`It runs next at ${plainTime(next)}.`])].join("\n"),
  }),
  add: (args, cwd) => saving(args, cwd, "add"),
  edit: (args, cwd) => saving(args, cwd, "edit"),
  on: (args) => ({
    command: "task.on",
    input: { name: oneTask(args, "task on") },
    say: ({ name, already, next }) => `The task ${quoted(name)} is on${already ? " already" : ""}.${runsNext(next)}`,
  }),
  off: (args) => ({ command: "task.off", input: { name: oneTask(args, "task off") }, say: (data) => changed("off", { ...data, next: null }) }),
  remove: (args) => ({ command: "task.remove", input: { name: oneTask(args, "task remove") }, say: (data) => changed("remove", { ...data, next: null }) }),
  run: (args) => ({
    command: "task.run",
    input: chosenRun(args),
    say: (data) => runEnd(data, quoted(data.task), `The run of ${quoted(data.task)} is done.${data.resultSet ? ` Its result: result ${quoted(data.task)}` : ""}`),
  }),
};

const proposalFlows = (args: string[], id: number, use: "run" | "yes"): Partial<Spoken> =>
  accepting(args)
    ? { first: { command: "proposal.list", input: {}, into: ({ proposals }) => ({ flows: proposals.find((p: { id: number }) => p.id === id)?.flows ?? [] }) } }
    : { accept: `proposal ${use} ${id} accept flows` };

const PROPOSAL: Record<string, Sub> = {
  run: (args) => {
    const id = oneNumber(unaccepted(args), "proposal run", "task proposal");
    return {
      command: "proposal.run",
      input: { id },
      say: (data: { task: string; outcome: Outcome; ok: boolean; resultSet: boolean; result: Result | null }) =>
        runEnd(data, data.task, data.result ? `The run of ${data.task} is done.\n\n${formatResult(data.result)}` : `The run of ${data.task} is done; it set no result.`),
      ...proposalFlows(args, id, "run"),
    };
  },
  yes: (args) => {
    const id = oneNumber(unaccepted(args), "proposal yes", "task proposal");
    return {
      command: "proposal.yes",
      input: { id },
      say: (data) => `Said yes to task proposal ${data.id}. ${changed(data.change, data)}`,
      ...proposalFlows(args, id, "yes"),
    };
  },
  no: (args) => ({ command: "proposal.no", input: { id: oneNumber(args, "proposal no", "task proposal") }, say: ({ id }) => `Said no to task proposal ${id}; no task changed.` }),
};

const RUN: Record<string, Sub> = {
  list: (args) => {
    const at = args.indexOf("before");
    const before = at < 0 ? undefined : args[at + 1];
    const rest = at < 0 ? args : [...args.slice(0, at), ...args.slice(at + 2)];
    if (rest.length > 1 || (at >= 0 && !/^\d+$/.test(before ?? ""))) throw new Plain("Use: run list [<task>] [before <run>]");
    const task = rest[0];
    return {
      command: "run.list",
      input: { ...(task === undefined ? {} : { task }), ...(before === undefined ? {} : { before: Number(before) }) },
      say: ({ runs, more }: { runs: Run[]; more: boolean }) => {
        if (runs.length === 0) return task === undefined ? "No run yet." : `No run of ${quoted(task)}.`;
        const then = more ? [`More: run list ${task === undefined ? "" : `${quoted(task)} `}before ${runs.at(-1)!.id}`] : [];
        return [...runs.map(formatRun), ...then].join("\n\n");
      },
    };
  },
  show: (args) => ({
    command: "run.get",
    input: { id: oneNumber(args, "run show", "run") },
    say: ({ lines, result }: { lines: string[]; result: Result | null }) => [lines.join("\n"), ...(result ? [formatResult(result)] : [])].join("\n\n"),
  }),
  cancel: (args) => ({
    command: "run.cancel",
    input: { id: oneNumber(args, "run cancel", "run") },
    say: ({ run, outcome }) => (outcome.kind === "cancelled" ? `Cancelled run ${run}.` : `Run ${run} ended before it was cancelled: ${outcomeLine(outcome)}.`),
  }),
};

const SIGN_IN: Record<string, Sub> = {
  take: (args, cwd) => {
    const { harness, given } = harnessAndFile(args, cwd, "sign-in take <harness> <file>", "a sign-in");
    return {
      command: "sign-in.take",
      input: { harness, signIn: given },
      say: ({ kind }) => {
        const kept = `Took in the sign-in for ${harnessName(harness)}. The engine keeps it in its home, readable only by you; it replaces any taken in before.`;
        return kind === "key" ? kept : `${kept} The engine refreshes it from now on, which ends it anywhere else: give it a sign-in made for the engine only.`;
      },
    };
  },
  status: (args) => {
    if (args.length) throw new Plain("Use: sign-in status");
    return {
      command: "sign-in.status",
      input: {},
      say: ({ signIns }: { signIns: Array<{ harness: Harness; state: string; kind: string | null; provider: ProviderId | null; goodUntil: number | null; renewedAt: number | null; refusedAt: number | null }> }) =>
        signIns.map((s) => {
          const name = harnessName(s.harness);
          if (s.state === "none" && DRIVERS[s.harness].signIn.none) return `${name}: no key, so it runs on its own free models; take one in with: sign-in take ${s.harness} <file>`;
          if (s.state === "none") return `${name}: no sign-in; take one in with: sign-in take ${s.harness} <file>`;
          if (s.state === "refused") return `${name}: the vendor refused it${s.refusedAt === null ? "" : ` at ${plainTime(s.refusedAt)}`}; its tasks hold until: sign-in take ${s.harness} <file>`;
          const since = s.renewedAt === null ? "" : `, taken in or refreshed at ${plainTime(s.renewedAt)}`;
          if (s.kind === "key") return DRIVERS[s.harness].signIn.keyNeedsAddress ? `${name}: a key for another model address${since}.` : `${name}: a key for ${PROVIDERS[s.provider!].name}${since}.`;
          return `${name}: a subscription sign-in, good until ${plainTime(s.goodUntil!)}${since}; the engine refreshes it before.`;
        }).join("\n"),
    };
  },
};

const SETTINGS: Record<string, Sub> = {
  take: (args, cwd) => {
    const { harness, given } = harnessAndFile(args, cwd, "settings take <harness> <file>", "settings");
    return {
      command: "settings.take",
      input: { harness, settings: given },
      say: ({ model, shielding }: { model: string | null; shielding: string[] }) => [
        `Took in the settings for ${harnessName(harness)}; from its next run they go over the generated ones and replace any taken in before.`,
        ...(model ? [`Its model calls go through the engine's forwarder to ${model} in place of the vendor.`] : []),
        ...(shielding.length ? [`Its runs are less shielded by: ${shielding.join(", ")}.`] : []),
      ].join(" "),
    };
  },
  show: (args) => {
    if (args.length) throw new Plain("Use: settings show");
    return {
      command: "settings.get",
      input: {},
      say: ({ settings }: { settings: Array<{ harness: Harness; settings: object | null; model: string | null; shielding: string[] }> }) =>
        settings.map((s) => {
          const name = harnessName(s.harness);
          if (!s.settings) return `${name}: no settings taken in.`;
          return [
            `${name}:`,
            ...JSON.stringify(s.settings, null, 2).split("\n").map((line) => `  ${line}`),
            ...(s.model ? [`  model calls go to ${s.model}, through the engine's forwarder`] : []),
            ...(s.shielding.length ? [`  less shielded by: ${s.shielding.join(", ")}`] : []),
          ].join("\n");
        }).join("\n\n"),
    };
  },
};

const withSubs = (word: string, subs: Record<string, Sub>, use = Object.keys(subs).map((c) => `${word} ${c}`).join(", ")) =>
  ([sub, ...args]: string[], cwd: string) => {
    const spoken = sub !== undefined && Object.hasOwn(subs, sub) ? subs[sub] : undefined;
    if (!spoken) throw new Plain(`Use: ${use}.`);
    return spoken(args, cwd);
  };

const WORDS: Record<string, Sub> = {
  task: withSubs("task", TASK),
  proposal(args, cwd) {
    if (args.length === 0) {
      return { command: "proposal.list", input: {}, say: ({ proposals }) => (proposals.length ? proposals.map(formatProposal).join("\n\n") : "No task proposal.") };
    }
    return withSubs("proposal", PROPOSAL, `proposal, ${Object.keys(PROPOSAL).map((c) => `proposal ${c} <id>`).join(", ")}`)(args, cwd);
  },
  result: (args) => ({ command: "result.get", input: { task: oneTask(args, "result") }, say: formatResult }),
  notes: (args) => ({ command: "notes.get", input: { task: oneTask(args, "notes") }, say: ({ text }) => text }),
  log: () => ({ command: "run.list", input: { limit: 100 }, say: () => "" }),
  run: withSubs("run", RUN),
  queue: () => ({
    command: "queue",
    input: {},
    say: ({ running, waiting }) => {
      type Q = { run: number; task: string; kind: string; harness: Harness | null; startedAt: number; queuedAt: number | null };
      const line = (q: Q) => `  run ${q.run} of ${quoted(q.task)}, ${q.kind}${q.harness ? ` on ${harnessName(q.harness)}` : ""}, started ${plainTime(q.startedAt)}`;
      if (running.length === 0 && waiting.length === 0) return "Nothing runs or waits.";
      return [
        ...(running.length ? ["Running:", ...running.map(line)] : []),
        ...(waiting.length ? ["Waiting for its harness:", ...waiting.map((q: Q) => `${line(q)}${q.queuedAt === null ? "" : `, waiting since ${plainTime(q.queuedAt)}`}`)] : []),
      ].join("\n");
    },
  }),
  settings: withSubs("settings", SETTINGS),
  "sign-in": withSubs("sign-in", SIGN_IN),
  health: () => ({ command: "health", input: {}, say: ({ version, startedAt }) => `The engine ${version} runs, since ${plainTime(startedAt)}.` }),
};

export function spoken(args: string[], cwd: string): Spoken {
  const [name, ...rest] = args;
  const words = name !== undefined && Object.hasOwn(WORDS, name) ? WORDS[name] : undefined;
  if (!words) throw new Plain(`There is no command ${quoted(name ?? "")}. The commands are: ${[...Object.keys(WORDS), "events"].join(", ")}.`);
  return words(rest, cwd);
}

function say(spoken: Spoken, answer: Answer): Said {
  if (!answer.ok) return { ok: false, output: spoken.accept && answer.error.message?.endsWith(UNACCEPTED) ? `${answer.error.message} To accept them: ${spoken.accept}` : refusalLine(answer.error) };
  const words = spoken.say(answer.data);
  return typeof words === "string" ? { ok: true, output: words } : { ok: false, output: words.failed };
}

async function sayLog(send: (command: string, input: object) => Promise<Answer>): Promise<Said> {
  const runs: Run[] = [];
  for (let before: number | undefined; ;) {
    const answer = await send("run.list", { limit: 100, ...(before === undefined ? {} : { before }) });
    if (!answer.ok) return { ok: false, output: refusalLine(answer.error) };
    const page = answer.data as { runs: Run[]; more: boolean };
    runs.push(...page.runs);
    if (!page.more) break;
    before = page.runs.at(-1)!.id;
  }
  return { ok: true, output: runs.length ? runs.reverse().map(formatRun).join("\n\n") : "No run yet." };
}

export async function command(home: string, args: string[], cwd = process.cwd(), send = (command: string, input: object) => request(home, command, input)): Promise<Said> {
  let asked: Spoken;
  try {
    asked = spoken(args, cwd);
  } catch (error) {
    if (error instanceof Plain) return { ok: false, output: error.message };
    throw error;
  }
  if (args[0] === "log") return sayLog(send);
  if (asked.first) {
    const first = await send(asked.first.command, asked.first.input);
    if (!first.ok) return { ok: false, output: refusalLine(first.error) };
    return say(asked, await send(asked.command, { ...asked.input, ...asked.first.into(first.data) }));
  }
  return say(asked, await send(asked.command, asked.input));
}

const formatEvent = (event: EngineEvent) => `${plainTime(event.at)} ${event.type}: ${JSON.stringify(event.data)}`;

export async function followEvents(home: string, args: string[], line: (text: string) => void): Promise<Said> {
  if (!(args.length === 0 || (args.length === 2 && args[0] === "after" && /^\d+$/.test(args[1])))) return { ok: false, output: "Use: events [after <ms since 1970>]" };
  const { answer, ended } = await openStream(home, "events", args.length ? { after: Number(args[1]) } : {}, (event) => line(formatEvent(event)));
  if (!answer.ok) return { ok: false, output: refusalLine(answer.error) };
  await ended;
  return { ok: true, output: "The engine ended the stream." };
}
