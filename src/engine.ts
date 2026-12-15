import { isTimeZone } from "@yourcanvas/protocol/format/templates";
import { actions as actionsOf, afterwards, inputDigest, type AskedAction, type FollowedAction } from "./actions.ts";
import { agentRunner, type AgentVm } from "./agent-run.ts";
import { assistantIn, assistantOut, assistants as assistantStore, type Assistant, type CannotRun } from "./assistant.ts";
import { canvases as canvasStore, sizesOf, DEFAULT_LOOK, DEFAULT_TEXT, DEFAULT_WALL, GREETING_LOOK, widgetParts, type KeptTile, type Origin, type Placement, type Purpose, type Sizes, type Wall, type WallIn } from "./canvases.ts";
import { UNIT, type Form, type Places } from "@yourcanvas/protocol/widget/grid";
import { looseCanonical as canonical } from "@yourcanvas/protocol/widget/values";
import { forgetCheck } from "./check.ts";
import { conversationFolder, conversationName, conversations as conversationStore, freshScratch, type AskedWidget, type Conversation, type Part } from "./conversations.ts";
import type { Clock } from "./clock.ts";
import { serveCommands, type Commands, type Streams } from "./command-socket.ts";
import { connectionEngine } from "./connection-engine.ts";
import { accountSources } from "./account-sources.ts";
import { PROTOCOL } from "@yourcanvas/protocol/signing";
import { Invalid, Plain } from "@yourcanvas/protocol/widget/errors";
import { Cancelled, Ends, fine, NotFound, outcomeLine, outcomeOf } from "./errors.ts";
import { eventHub } from "./events.ts";
import { type CheckLists, galleryChecks } from "./gallery.ts";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { homePaths, prepareHome } from "./home.ts";
import { limits as limitStore } from "./limits.ts";
import { formatRun, runLog, type Run, type UsedOperation } from "./log.ts";
import type { TaskTools, TextTools } from "./engine-tools.ts";
import { notes as noteStore } from "./notes.ts";
import { operatorLog } from "./operator-log.ts";
import { keepClean } from "./cleanup.ts";
import { keptHidden, proposalName, proposals as proposalStore, SUGGESTION, type Checked, type Proposal, type ProposedTile, type Suggestion } from "./proposals.ts";
import { factsOf, factsOfPackage, findIn, sourceProposals as sourceProposalStore, type ServerEntry, type SourceProposal } from "./source-proposals.ts";
import { mcpProposalOf, serversForAssistant } from "./mcp-servers.ts";
import { readShared } from "@yourcanvas/protocol/bundle";
import type { McpServer } from "@yourcanvas/protocol/contracts/connection-engine";
import { harnessQueue } from "./queue.ts";
import { results as resultStore } from "./results.ts";
import { goodUntil, refresher as refresherOf } from "./refresher.ts";
import { cancelRun, DONE, fixedResult, isDone, runTask, startsHarness, type Going, type RunEnd, type RunParts } from "./runs.ts";
import { inputsUnfit, settingsWith } from "./task-settings.ts";
import type { Outcome } from "@yourcanvas/protocol/codes";
import { misfit, models as modelLists } from "./models.ts";
import { holdRefusal, schedule as scheduleOf } from "./schedule.ts";
import { inUse, laid, masked, settingsStore } from "./settings.ts";
import { isKey, signIns as signInStore } from "./sign-ins.ts";
import { signInVms, startSignInVm } from "./harness-sign-in.ts";
import { catalogFrom, flowsOf, sameFlows, stepsAgainst, unfitInput, type Catalog, type Flow } from "@yourcanvas/protocol/widget/steps";
import { catalogOf, runSteps } from "./steps.ts";
import { look, pixelsOf, type ToDraw } from "./preview.ts";
import { drawAsked, MOST_ASKED, resultText, writtenInto, type Drawing } from "./asked.ts";
import { inOne, openStore } from "./store.ts";
import { keepAtRest, removeRunLeftovers } from "./at-rest.ts";
import { personNames } from "./person-name.ts";
import { lineChange, memoryStore, type Fact, type Memory, type Proposal as MemoryProposal, type Scope } from "./memory.ts";
import { FACTS_MOST } from "@yourcanvas/protocol/memory";
import { personCity } from "./person-city.ts";
import { personZone, taskZone } from "./person-zone.ts";
import { wallPhoto } from "./walls.ts";
import { canvasFile, MOST_BYTES, readCanvasFile, retarget, tooLarge } from "./canvas-file.ts";
import { createHash, randomUUID } from "node:crypto";
import { aiStepOf, isListStep, parseTask, referencesIn, TASK_SCHEMA, usesAI, type Step as CallStep, type Task, type TaskStep } from "@yourcanvas/protocol/widget/tasks";
import { INPUT_MOST, inputsIn } from "@yourcanvas/protocol/widget/blocks";
import { firstOpening } from "@yourcanvas/protocol/widget/resolve";
import { tasks as taskStore } from "./tasks.ts";
import { DRIVERS, harnessName, HARNESSES, providerIdOf, type Harness, type ModelChoice } from "./driver.ts";
import { modelAddressGuard, type Resolve } from "./model-address.ts";
import type { ProviderId } from "./providers/provider.ts";
import { asideInput, itemOf, keyedItems, openedItem, openedView, openingList, openInput, parseTile, plainText, resolveTile, tileAgainst, typedFields, typedWrong, withSettings, type Result, type Tile } from "@yourcanvas/protocol/widget/tiles";
import { resolveSettings } from "@yourcanvas/protocol/widget/settings";
import { opened as openedStore, PAGES, type ItemRead } from "./opened.ts";
import { itemCalls, mapsJson, onAccounts, problemOf } from "./tiles.ts";
import { asides as asideStore, backOf } from "./asides.ts";
import { forgetAi, idOf } from "./ai-step.ts";
import { parseWidget, widgetAgainst, widgetTask, type CatalogueEntry, type Making, type WidgetFile } from "@yourcanvas/protocol/widget";
import { carriedOver } from "@yourcanvas/protocol/widget/update";
import type { GalleryCheck, WidgetDerived } from "@yourcanvas/protocol/contracts/assistant-engine";
import { madeDigest, publishedDigests } from "./made.ts";
import { PUBLISHED } from "./published.ts";

const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

interface Addresses {
  connectionEngine: string;
  vendors: Record<ProviderId, string>;
  refresh: Partial<Record<ProviderId, string>>;
  agentVm: AgentVm;
  frontDoor?: string;
  resolve?: Resolve;
}

interface Parts {
  home: string;
  clock: Clock;
  addresses: Addresses;
  log?: (line: string) => void;
  agentVms?: number;
  key?: Buffer;
}

export interface Engine {
  stop(): Promise<void>;
}


const SIGN_IN_WAITS_MS = 10 * 60_000;

interface Asking {
  widgets: AskedWidget[];
  drawings: Drawing[];
  screen: { look: "glass" | "paper"; lang?: string; timeZone: string; now: number };
}

const MESSAGE_LIMITS = Object.fromEntries(Object.entries(TASK_SCHEMA.properties.limits.properties).map(([k, v]) => [k, (v as { default: unknown }).default])) as Task["limits"];

function dataBindings(view: unknown): string[] {
  const found: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v === null || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (["$from", "$result", "count", "cases", "widget"].some((k) => Object.hasOwn(o, k) && !(k === "widget" && (o.widget === null || typeof o.widget !== "object")))) {
      found.push(canonical(o));
      return;
    }
    Object.values(o).forEach(walk);
  };
  walk(view);
  return found;
}

export const afterApproval = (action: string, status: string) =>
  `The person approved the action you asked for (action ${action}); it ${status === "done" ? "is done" : status === "failed" ? "did not work" : "may or may not have happened"}. ` +
  "Call `get_action` with its id for what came of it, then go on with what you were doing for them. Answer in a few plain words.";

export const waited = (text: string, asked: boolean) =>
  "The person wrote the message below while you were still answering their message before it, so before they saw that answer. " +
  (asked ? "It is not their answer to the question you asked them there: if you still need that answer, ask again. " : "") +
  `Their message:\n\n${text}`;

export const answeringIt = (text: string) =>
  "The person wrote the message below after the question you asked them appeared, while you were still ending that answer: it is their answer to that question. " +
  `Their message:\n\n${text}`;

export const answersQuestion = (parts: { at: number; part: Part }[], sentAt: number): "answers" | "before it" | "no question" => {
  const question = parts.findLast((p) => p.part.kind === "question");
  return question === undefined ? "no question" : sentAt >= question.at ? "answers" : "before it";
};

export const AFTER_ADDING = "The person said yes: the widget you proposed stands on their canvas now. Say in one short line what you added. " +
  "Then offer at most three ideas for it with `suggest_changes`, each looked at with `preview_widget` first, or none when no idea is good enough, without saying so. Do nothing else.";

type WallGiven = Wall | { upload: string };

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

const CUT_TEXT = /^a text (has less room than a word|is cut through a line)/i;

export const FRESH_TRY = 15 * 60_000;

const tryName = (task: string) => `try of ${JSON.stringify(task)}`;

const notOnlyReads = (catalog: Catalog, step: TaskStep): "action" | "tool of an MCP server" | undefined => {
  const listed = isListStep(step) ? undefined : catalog.operation(step.account, step.operation);
  return listed?.effect === "action" ? "action" : listed?.source?.startsWith("mcp:") ? "tool of an MCP server" : undefined;
};

const mcpStep = (catalog: Catalog, step: TaskStep) => !isListStep(step) && !!catalog.operation(step.account, step.operation)?.source?.startsWith("mcp:");

const MAX_ANSWERS = 2 * 1024 * 1024;

function answersFor(answers: unknown, task: Task & { what: { steps: TaskStep[] } }, catalog: Catalog): Map<string, unknown> {
  if (answers === undefined) return new Map();
  if (!isObject(answers)) throw new Plain("answers is an object: per step on a tool of an MCP server, by its id, the tool's answer as you got it.");
  if (Buffer.byteLength(JSON.stringify(answers)) > MAX_ANSWERS) throw new Plain(`answers is at most ${MAX_ANSWERS / 1024} KiB.`);
  for (const id of Object.keys(answers)) {
    const step = task.what.steps.find((s) => s.id === id);
    if (!step || !mcpStep(catalog, step)) throw new Plain(`answers.${id} is not a step of this task on a tool of an MCP server: only those take an answer.`);
  }
  return new Map(Object.entries(answers));
}

const readsOnly = (task: Task, catalog: Catalog, listed: (account: string) => boolean) =>
  task.kind === "fixed run" && !usesAI(task) && task.accounts.every(listed)
  && task.what.steps.every((step) => isListStep(step) || (catalog.operation(step.account, step.operation) !== undefined && !notOnlyReads(catalog, step)))
  && (!task.check || (catalog.operation(task.check.read.account, task.check.read.operation) !== undefined && !notOnlyReads(catalog, { id: "check", ...task.check.read })));

export async function startEngine({ home, clock, addresses, log: also = (line) => console.error(line), agentVms = 1, key }: Parts): Promise<Engine> {
  prepareHome(home);
  const db = openStore(home);
  try {
    keepAtRest(db, home, key);
  } catch (error) {
    db.close();
    throw error;
  }
  const startedAt = clock.now();
  const log = operatorLog(home, clock.now, also);
  const sources = accountSources(db);
  const connection = connectionEngine({ home, clock, address: addresses.connectionEngine, key, listed: sources.seen });
  let lookAgain = () => {};
  const signIns = signInStore(home, { now: clock.now, changed: () => (events.changed(), lookAgain()), key });
  const events = eventHub(db, () => signIns, clock.now);
  const tasks = taskStore(db);
  const refresher = refresherOf({ signIns, clock, addresses: addresses.refresh, operatorLog: log });
  const guard = modelAddressGuard({ own: [addresses.connectionEngine, ...(addresses.frontDoor ? [addresses.frontDoor] : [])], resolve: addresses.resolve });
  const settings = settingsStore(home, guard);
  const results = resultStore(db);
  const notes = noteStore(db);
  const runsLog = runLog(db, events.changed);
  const fits = async (task: Task) => {
    let wrong: string | undefined;
    try {
      wrong = stepsAgainst(task, await catalogOf(connection));
    } catch {
      return task;
    }
    if (wrong) throw new Invalid(`This task cannot be saved. ${wrong}`, { code: "task invalid", detail: wrong });
    return task;
  };
  const withValues = async (task: Task, values: Record<string, unknown>): Promise<Task> => {
    const changed = await fits(parseTask({ ...task, settings: settingsWith(task, values) }, clock.now()));
    let catalog: Catalog | undefined;
    try {
      catalog = await catalogOf(connection);
    } catch {
    }
    const unfit = catalog && inputsUnfit(changed, catalog);
    if (unfit) throw new Invalid(`These settings cannot be saved. ${unfit}`, { code: "task invalid", detail: unfit });
    return changed;
  };
  const proposals = proposalStore(db, tasks, clock.now, events.changed, fits, (tile, task) => tileFits(tile, task), {
    get(id) {
      try {
        return boards.tile(id);
      } catch (error) {
        if (error instanceof NotFound) return undefined;
        throw error;
      }
    },
    of: (task) => boards.tilesOf(task),
  }, (task, values) => withValues(task, values));
  const accepted = (task: Task, before: Task | undefined, given: Flow[] | undefined) => {
    const flows = flowsOf(task);
    const words = (list: Flow[]) => list.map((f) => `"${f.from.path}" of ${f.from.operation} on ${f.from.account} goes into "${f.to.input}" of ${f.to.operation} on ${f.to.account}`).join("; ");
    if (given !== undefined) {
      if (!sameFlows(given, flows)) throw new Plain(`The flows you accepted are not this task's. ${flows.length ? `Its flows: ${words(flows)}.` : "It has none."}`);
    } else if (flows.length && !(before && sameFlows(flows, flowsOf(before)))) {
      throw new Plain(`This task takes what it reads on one account to another: ${words(flows)}. It is saved or run only with these flows accepted.`);
    }
  };
  const keptLimits = limitStore(db, clock);
  const harnessLimits: typeof keptLimits = {
    backAt: keptLimits.backAt,
    forget: keptLimits.forget,
    reached(harness, given) {
      const back = keptLimits.reached(harness, given);
      lookAgain();
      return back;
    },
  };
  const defaults = assistantStore({
    db,
    clock,
    signedIn: (h) => inUse(h, signIns, settings).signIn !== undefined,
    refused: (h) => inUse(h, signIns, settings).signIn?.refused !== undefined,
    waitsUntil: (h) => harnessLimits.backAt(h),
    changed: events.changed,
  });
  const models = modelLists({ signIns, settings, vendors: addresses.vendors, clock, guard });
  const taskState = (task: Task) => {
    const ended = runsLog.lastEnded(task.name);
    const open = runsLog.last(task.name);
    const going = open && open.outcome === null ? open : undefined;
    const last = ended?.outcome ? { run: ended.id, at: ended.endedAt ?? ended.startedAt, outcome: ended.outcome, ok: fine(ended.outcome) } : null;
    const pending = going && runsLog.get(going.id)?.approvals.find((a) => (a.status === "pending" && a.expiresAt > clock.now()) || a.status === "asking");
    const state = queue.state();
    const behind = going && HARNESSES.find((h) => state[h].waiting.includes(going.id));
    let waiting: { for: "approval"; run: number; action: string } | { for: "harness"; run: number; harness: Harness } | { for: "limit"; harness: Harness; until: number | null }
      | { for: "sign-in"; harness: Harness } | { for: "assistant" } | null = null;
    if (pending) waiting = { for: "approval", run: going!.id, action: pending.id };
    else if (behind) waiting = { for: "harness", run: going!.id, harness: behind };
    else if (task.on && startsHarness(task)) {
      const route = defaults.route({ pin: tasks.pin(task.name) });
      const harness = "assistant" in route && !route.switched ? route.assistant.harness : undefined;
      const noModel = harness !== undefined && "assistant" in route && DRIVERS[harness].models.own === null && route.assistant.model === undefined;
      let why = harness && defaults.cannotRun(harness);
      if (why === "no model" && !noModel) why = defaults.until(harness!) !== undefined ? "waits for limit" : undefined;
      if ("hold" in route || noModel) waiting = { for: "assistant" };
      else if (why === "waits for limit") waiting = { for: "limit", harness: harness!, until: defaults.until(harness!) ?? null };
      else if (why === "harness not signed in" || why === "harness sign-in refused") waiting = { for: "sign-in", harness: harness! };
    }
    const paused = task.on ? null : !tasks.offByHand(task.name) && boards.tilesOf(task.name).length > 0 && !seen(task.name) ? "on no canvas" : "by hand";
    return { last, running: going?.id ?? null, waiting, paused };
  };
  const taskTools: TaskTools = {
    list: () => tasks.list().map((task) => {
      const last = runsLog.last(task.name);
      return { name: task.name, kind: task.kind, when: task.when, on: task.on, lastOutcome: last ? (last.outcome === null ? "still running" : outcomeLine(last.outcome)) : null };
    }),
    get: (name) => tasks.get(name),
    tiles: (name) => boards.tilesOf(name).map(({ id, task: _, origin: _o, madeAt: _m, leftAt: _l, ...tile }) => ({ widget: id, tile })),
    propose: (input, from) => proposeOne(input, from),
    preview: (input, from) => preview(input, from),
    suggest: (input, from) => suggest(input, from),
    untold(conversation, only) {
      const rows = proposals.untold(conversation).filter((r) => only === undefined || r.widget === only);
      return {
        widgets: rows.flatMap((r) => {
          const shown = boards.placementsOf(r.widget).length > 0 ? boards.tilesOf(r.task).find((t) => t.id === r.widget) : undefined;
          return shown ? [{ widget: r.widget, task: r.task, ...(shown.label ? { label: shown.label } : {}) }] : [];
        }),
        told: () => proposals.told(rows.map((r) => r.id)),
      };
    },
  };
  const proposeOne = async (input: Record<string, unknown>, from: { task: string; run: number }) => {
    const id = await proposals.propose(input, from);
    const made = proposals.get(id)!;
    if (!/^conversation \d+$/.test(from.task)) return id;
    const about = (p: Proposal) => (p.widget === undefined ? `task ${p.name}` : `widget ${p.widget}`);
    for (const p of proposals.list()) {
      if (p.id === id || p.suggestion || p.from.task !== from.task || about(p) !== about(made)) continue;
      if (answered.has(p.id) || schedule.running(proposalName(p.id))) continue;
      settle(p);
    }
    return id;
  };
  const ideasOffered = new Map<string, number>();
  const suggest = async (input: Record<string, unknown>, from: { task: string; run: number }): Promise<number[]> => {
    const { widget, suggestions } = input;
    if (Object.keys(input).some((k) => k !== "widget" && k !== "suggestions")) throw new Plain("Give { \"widget\", \"suggestions\" }.");
    if (!Number.isInteger(widget)) throw new Plain("\"widget\" is the id of the widget the ideas are for, as get_task gives it.");
    const had = (() => {
      try {
        return boards.tile(widget as number);
      } catch (error) {
        if (error instanceof NotFound) return undefined;
        throw error;
      }
    })();
    if (!had || boards.placementsOf(widget as number).length === 0) throw new Plain(`Widget ${widget} stands on no canvas: ideas are for a widget the person has on a canvas.`);
    if (had.kind === "text" || had.task === null) throw new Plain(`Widget ${widget} is a text widget: change_text_widget changes it.`);
    const live = tasks.get(had.task)!;
    if (!Array.isArray(suggestions) || suggestions.length < 1 || suggestions.length > SUGGESTION.most) throw new Plain(`"suggestions" is one to ${SUGGESTION.most} ideas, each { "title", "why", "task", "tile" }.`);
    const offered = `${from.run} ${widget}`;
    const tooMany = (n: number) => (ideasOffered.get(offered) ?? 0) + n > SUGGESTION.most;
    const already = () => new Plain(`At most ${SUGGESTION.most} ideas for a widget in one answer: ${ideasOffered.get(offered) ?? 0} are offered already.`);
    if (tooMany(suggestions.length)) throw already();
    const line = (v: unknown, most: number) => typeof v === "string" && v.trim() !== "" && v === v.trim() && !/[\r\n]/.test(v) && v.length <= most;
    const { id: _i, origin: _o, madeAt: _m, leftAt: _l, ...now } = had;
    const made: Array<{ checked: Checked; suggestion: Suggestion }> = [];
    for (const [i, s] of suggestions.entries()) {
      const at = `suggestions[${i}]`;
      if (!isObject(s) || Object.keys(s).some((k) => !["title", "why", "task", "tile"].includes(k))) throw new Plain(`${at} is { "title", "why", "task", "tile" }.`);
      if (!line(s.title, SUGGESTION.title)) throw new Plain(`${at}.title is the idea in a few words on one line, at most ${SUGGESTION.title} characters.`);
      if (!line(s.why, SUGGESTION.why)) throw new Plain(`${at}.why is one line on what it changes, at most ${SUGGESTION.why} characters.`);
      if (!isObject(s.task) || s.task.name !== live.name) throw new Plain(`${at}.task is the task the widget shows, ${JSON.stringify(live.name)}, whole: changed, or as it is.`);
      const checked = await proposals.check({ change: "change", task: s.task, widget, tile: s.tile });
      const { hidden: off, ...shown } = keptHidden({ ...(checked.tile as Tile), task: had.task }, had);
      if (canonical(checked.task) === canonical(live) && canonical({ ...shown, ...(off?.length ? { hidden: off } : {}) }) === canonical(now)) throw new Plain(`${at} changes nothing: an idea is something the widget does not do yet.`);
      if (made.some((m) => canonical([m.checked.task, m.checked.tile]) === canonical([checked.task, checked.tile]))) throw new Plain(`${at} is the same change as another idea.`);
      made.push({ checked, suggestion: { title: s.title as string, why: s.why as string } });
    }
    if (tooMany(made.length)) throw already();
    ideasOffered.set(offered, (ideasOffered.get(offered) ?? 0) + made.length);
    return inOne(db, () => made.map((m) => proposals.keep(m.checked, from, m.suggestion)));
  };
  const preview = async (input: Record<string, unknown>, from: Parameters<TaskTools["preview"]>[1]) => {
    const { picture, result: given, answers, ...proposed } = input;
    if (picture !== undefined && typeof picture !== "boolean") throw new Plain("picture is true, for a picture of each drawing, or left out.");
    const c = await proposals.check(proposed);
    if (!c.task || (!c.tile && !c.options)) throw new Plain("A preview draws a widget: give the task with its tile or its options, as propose_task takes them.");
    const task = c.task;
    const runStop = going.get(from.run)?.cancel.signal;
    const outside = task.accounts.filter((a) => !from.accounts.includes(a));
    if (outside.length) throw new Plain(`This run may read only ${from.accounts.length ? from.accounts.join(", ") : "no account"}: a preview reads none other.`);
    const sizeOfWidget = (id: number): Pick<ToDraw, "size" | "phone"> => {
      const places = boards.placementsOf(id)[0]?.places;
      return places ? { size: { w: places.wide.w / UNIT.wide, h: places.wide.h / UNIT.wide }, phone: { w: places.narrow.w / UNIT.narrow, h: places.narrow.h / UNIT.narrow } } : { size: "square" };
    };
    const toDraw: ToDraw[] = c.options
      ? c.options.map((o, i) => ({ tile: withSettings(proposedTile(o.tile, task.name), task.settings), option: i, size: o.tile.size ?? "square" }))
      : [{ tile: withSettings(proposedTile(c.tile!, task.name), task.settings), ...(c.widget !== undefined ? sizeOfWidget(c.widget) : { size: c.tile!.size ?? "square" }) }];
    let result: Result | undefined;
    let ran: string;
    if (task.kind === "fixed run") {
      if (given !== undefined) throw new Plain("A fixed run is drawn with what its reads give now: leave result out.");
      if (flowsOf(task).length) throw new Plain("This task takes what it reads on one account to another, which the person accepts when they try it: propose it, and it is drawn with their try.");
      const catalog = await catalogOf(connection);
      const told = answersFor(answers, task, catalog);
      const stopper = (s: TaskStep) => told.has(s.id) ? undefined : mcpStep(catalog, s) ? "tool of an MCP server, whose answer you did not give in answers," : notOnlyReads(catalog, s);
      const first = task.what.steps.findIndex((s) => stopper(s) !== undefined);
      const steps = first === -1 ? task.what.steps : task.what.steps.slice(0, first);
      const stop = AbortSignal.any([AbortSignal.timeout(task.limits.seconds * 1000), ...(runStop ? [runStop] : [])]);
      try {
        const at = clock.now();
        const stepped = await runSteps({ ...runs, readsOnly: true, ...(told.size ? { answers: told } : {}) }, { ...task, what: { ...task.what, steps } }, from.run, at, (o) => from.used?.(o), stop);
        if (stop.aborted) throw new Cancelled();
        result = { task: task.name, run: from.run, at, ...(await fixedResult(connection, stepped)) };
      } catch (error) {
        if (error instanceof Ends || error instanceof Cancelled) throw new Plain(`The reads for the preview stopped: ${error instanceof Cancelled ? "the run ended, or they took longer than the task's limit" : error.message}.`);
        throw error;
      }
      ran = `The reads ran now: ${steps.map((s) => s.id).join(", ")}${told.size ? `, with your answers for ${[...told.keys()].join(", ")}` : ""}${first === -1 ? "" : `; from ${JSON.stringify(task.what.steps[first]!.id)} on, its ${stopper(task.what.steps[first]!)} and what follows did not run`}.`;
    } else if (answers !== undefined) {
      throw new Plain("answers is for a fixed run's steps on a tool of an MCP server.");
    } else if (given !== undefined) {
      if (!isObject(given) || (given.markdown !== undefined && typeof given.markdown !== "string")) throw new Plain("result is what a run of the task would set: { \"markdown\", \"json\" }.");
      result = { task: task.name, run: from.run, at: clock.now(), markdown: (given.markdown as string | undefined) ?? "", ...(given.json === undefined ? {} : { json: given.json }) };
      ran = "Drawn with the result you gave, as its run would set it.";
    } else {
      result = tasks.get(task.name) && (from.conversation || from.task === task.name) ? results.get(task.name) : undefined;
      if (!result) throw new Plain(`${task.kind === "agent run" ? "An" : "A"} ${task.kind}'s result comes from AI: give result, what its run would set ({ "markdown", "json" }), to draw it with.`);
      ran = "Drawn with the task's last result.";
    }
    if (runStop?.aborted) throw new Plain("The run ended before the preview was drawn.");
    const looked = await look({ render: (body) => connection.request("POST", "/render", body), look: from.look ?? "glass", timeZone: timeZoneOf(task) }, toDraw, result, picture === true);
    const cut = looked.tiles.flatMap((t) => (["computer", "phone"] as const).filter((w) => t[w]?.findings.some((f) => CUT_TEXT.test(f)))
      .map((w) => `${t.option === undefined ? "the tile" : `options[${t.option}]`} on a ${w}`));
    const fix = cut.length ? { fix: `A text is cut in ${cut.join(", ")}: fix the tree first (fewer lines, a side part of low priority, another block, a bigger size) and look again. Never propose a text cut.` } : {};
    return { data: { ran, tiles: looked.tiles, ...(looked.drawn ? { drawn: looked.drawn } : {}), ...fix }, pictures: looked.pictures };
  };
  const sourceProposals = sourceProposalStore(db, clock.now, events.changed);
  const catalogueNow = async (): Promise<{ sources: CatalogueEntry[]; servers: ServerEntry[]; problem?: NonNullable<Plain["coded"]> }> => {
    const listed = await connection.request("GET", "/catalogue");
    const sources: CatalogueEntry[] = Array.isArray(listed?.sources) ? listed.sources : [];
    const servers: ServerEntry[] = Array.isArray(listed?.mcpServers) ? listed.mcpServers : [];
    sourceProposals.settle(sources);
    return { sources, servers, ...(typeof listed?.problem?.code === "string" ? { problem: listed.problem } : {}) };
  };
  const catalogueForTools = async () => {
    let listed: Awaited<ReturnType<typeof catalogueNow>>;
    try {
      listed = await catalogueNow();
    } catch (error) {
      if (error instanceof Plain) throw new Plain(`The list of sources cannot be read now: ${error.message}`);
      throw error;
    }
    if (!listed.sources.length && listed.problem) throw new Plain(`The list of sources is not here yet (${listed.problem.code}): try again later.`);
    return listed;
  };
  let sourceFormat: string | undefined;
  const writtenFacts = new Map<number, ReturnType<typeof factsOfPackage> | null>();
  const factsOfWritten = (id: number) => {
    if (!writtenFacts.has(id)) {
      const file = sourceProposals.fileOf(id);
      let facts: ReturnType<typeof factsOfPackage> | null = null;
      try {
        facts = file ? factsOfPackage(readShared(Buffer.from(file, "utf8")).pkg) : null;
      } catch {
      }
      writtenFacts.set(id, facts);
    }
    return writtenFacts.get(id)!;
  };
  const mcpServersNow = async () => {
    try {
      return await connection.request("GET", "/mcp-servers") as McpServer[];
    } catch (error) {
      if (error instanceof Plain) throw new Plain(`The person's MCP servers cannot be read now: ${error.message}`);
      throw error;
    }
  };
  const sourceTools = {
    find: async (words: unknown) => {
      const { sources, servers } = await catalogueForTools();
      return findIn(sources, words, servers);
    },
    async propose(args: Record<string, unknown>, from: { task: string; run: number }) {
      const { sources, servers } = await catalogueForTools();
      const p = sourceProposals.propose(sources, args, from, servers);
      return { id: p.id, part: { kind: "source proposal" as const, proposal: p.id, source: p.source, why: p.why } };
    },
    format: () => (sourceFormat ??= readFileSync(new URL(import.meta.resolve("@yourcanvas/protocol/format/README.md")), "utf8")),
    async proposeWritten(args: Record<string, unknown>, from: { task: string; run: number }) {
      const { proposal: p, pkg } = sourceProposals.proposeWritten(args, from);
      writtenFacts.set(p.id, factsOfPackage(pkg));
      const have = (await connection.request("POST", "/packages/shared", { file: sourceProposals.fileOf(p.id) }).catch(() => undefined))?.have;
      return { id: p.id, source: p.source, have, part: { kind: "source proposal" as const, proposal: p.id, source: p.source, why: p.why, written: true as const } };
    },
    async testRead(args: Record<string, unknown>, accounts: string[]) {
      const { account, operation, draft, input } = args;
      if (typeof account !== "string" || !accounts.includes(account)) throw new Plain("Give an account id from your prompt: a test read runs only on an account of a source the person added.");
      return connection.request("POST", "/test-reads", { account, ...(operation === undefined ? {} : { operation }), ...(draft === undefined ? {} : { draft }), ...(input === undefined ? {} : { input }), timeZone: zones.now() });
    },
    mcpServers: async () => ({ servers: serversForAssistant(await mcpServersNow()) }),
    proposeMcp: async (args: Record<string, unknown>) => mcpProposalOf(args, await mcpServersNow()),
    async untold(task: string) {
      const asked = sourceProposals.waiting().some((p) => p.from.task === task) || sourceProposals.untold(task).length > 0;
      const named = asked ? ((await catalogueOrNot()) ?? []) : [];
      const added = sourceProposals.untold(task);
      return {
        sources: added.map((p) => {
          const name = p.written ? factsOfWritten(p.id)?.name : named.find((e) => e.id === p.source)?.name;
          return { id: p.source, ...(name === undefined ? {} : { name }) };
        }),
        told: () => sourceProposals.told(added.map((p) => p.id)),
      };
    },
  };
  const names = personNames(db, clock.now, events.changed);
  const city = personCity(db);
  const zones = personZone(db);
  const memory = memoryStore({ home, ...(key ? { key } : {}), db, now: clock.now, changed: events.changed });
  const wallIn = async (given: WallGiven): Promise<WallIn> => ("upload" in given ? { upload: await wallPhoto(given.upload) } : given);
  const atOwnAddress = (h: Harness) => DRIVERS[h].signIn.atAddress !== undefined && inUse(h, signIns, settings).signIn === DRIVERS[h].signIn.atAddress;
  const refresherForRuns = {
    ready: (h: Harness, until: number) => (atOwnAddress(h) ? Promise.resolve() : refresher.ready(h, until)),
    held: (h: Harness) => !atOwnAddress(h) && refresher.held(h),
  };
  const { agentRun, oneQuestion, signedIn } = agentRunner({
    home, clock, signIns, settings, vendors: addresses.vendors, guard, connection, connectionEngine: addresses.connectionEngine, agentVm: addresses.agentVm, notes, results, tasks: taskTools, sources: sourceTools, texts: (canvas) => textTools(canvas), limits: harnessLimits, operatorLog: log, name: names.get, city: city.get, zone: zones.now, memory, seen: (canvas) => boards.list().find((c) => c.id === canvas),
    ...(key ? { key } : {}),
  });
  const actions = actionsOf({ db, clock, connection, operatorLog: log, changed: () => (events.changed(), continueAll()) });
  const queue = harnessQueue({ clock, limits: harnessLimits, log: runsLog, agentVms });
  const talks = conversationStore(db, home, events.changed);
  const going = new Map<number, Going>();
  const opener = openedStore({ folder: homePaths(home).opened, clock, connection, operatorLog: log, zoneOf: (name) => timeZoneOf(tasks.get(name)) });
  const itemsAside = asideStore(db, clock);
  const runs: RunParts = {
    connection, db,
    log: { ...runsLog, start: (task, ...rest) => (opener.forget(task.name), runsLog.start(task, ...rest)) },
    results: { ...results, set: (result) => (results.set(result), itemsAside.prune(result.task, boards.tilesOf(result.task), result)) }, clock, agentRun, oneQuestion, signedIn, assistants: defaults, models, pin: (name) => tasks.pin(name), actions, queue, refresher: refresherForRuns, operatorLog: log, going,
    city: () => city.get(),
    zone: zones.now,
    memory,
    mapsJson: (name) => [...boards.tilesOf(name), ...proposals.list().filter((p) => proposalName(p.id) === name).flatMap((p) => [...(p.tile ? [p.tile] : []), ...(p.options ?? []).map((o) => o.tile)])].some(mapsJson),
  };
  let holding = false;
  const schedule = scheduleOf({ db, clock, tasks, runs, connection, limits: harnessLimits, holding: () => holding });
  const known = (name: string) => {
    const task = tasks.get(name);
    if (!task) throw new NotFound(`There is no task named ${JSON.stringify(name)}.`, { code: "no such task", task: name });
    return task;
  };
  const next = (task: Task) => schedule.next(task) ?? null;
  const boards = canvasStore(db, clock.now, events.changed);
  const seen = (name: string, going: ReadonlySet<number> = new Set()) => boards.tilesOf(name).some((t) => boards.placementsOf(t.id).some((p) => !going.has(p.id)));
  const onlyInLibrary = (name: string) => boards.tilesOf(name).length > 0 && !seen(name);

  const forgetKept = (name: string) => {
    results.remove(name);
    notes.remove(name);
    forgetCheck(db, name);
    forgetItems(name);
  };
  const forgetItems = (name: string) => {
    itemsAside.forget(name);
    forgetAi(db, name);
  };

  const change = {
    add(task: Task, byHand = true) {
      tasks.add(task, clock.now());
      tasks.setOffByHand(task.name, !task.on && byHand);
      schedule.fresh(task.name);
      return { name: task.name, next: next(task) };
    },
    edit(given: Task) {
      const before = known(given.name);
      const task = given.on && onlyInLibrary(given.name) ? { ...given, on: false } : given;
      tasks.replace(task);
      if (given.on || before.on) tasks.setOffByHand(task.name, !given.on);
      if (!usesAI(task)) tasks.setPin(task.name, null);
      if (canonical(task.check) !== canonical(before.check)) forgetCheck(db, task.name);
      if (JSON.stringify(task.when) !== JSON.stringify(before.when) || (task.on && !before.on)) schedule.fresh(task.name);
      else schedule.changed();
      return { name: task.name, next: next(task) };
    },
    off(task: Task, byHand = true) {
      if (task.on) {
        tasks.replace({ ...task, on: false });
        schedule.changed();
      }
      if (task.on || byHand) tasks.setOffByHand(task.name, byHand);
      return { name: task.name, next: null };
    },
    remove(task: Task) {
      if (schedule.running(task.name)) throw new Plain(`The task ${JSON.stringify(task.name)} is running: remove it when its run has ended.`, "refused", { code: "task running", task: task.name });
      const shown = boards.tilesOf(task.name);
      if (shown.length) {
        const where = shown.map((t) => {
          const on = boards.placementsOf(t.id).map((p) => JSON.stringify(boards.get(p.canvas).name));
          return `tile ${t.id} ${on.length ? `on ${on.join(" and ")}` : "on no canvas"}`;
        });
        throw new Plain(`The task ${JSON.stringify(task.name)} is shown by ${where.join(", ")}: throw ${shown.length === 1 ? "that tile away in the Library, which removes the task with it" : "those tiles away in the Library, which removes the task with the last of them"}.`, "refused", { code: "task shown by tiles", task: task.name, tiles: shown.length });
      }
      tasks.remove(task.name);
      forgetKept(task.name);
      schedule.forget(task.name);
      return { name: task.name, next: null };
    },
  };

  const catalogAtHand = async (): Promise<Catalog | undefined> => {
    try {
      return await catalogOf(connection);
    } catch {
      return undefined;
    }
  };
  const othersFit = (task: Task, catalog: Catalog | undefined, except?: number) => {
    const before = tasks.get(task.name);
    for (const tile of before ? boards.tilesOf(task.name) : []) {
      if (tile.id === except) continue;
      const wrong = tileAgainst(tile, task, catalog);
      if (wrong && tileAgainst(tile, before, catalog) === undefined) {
        log(`task.edit of ${JSON.stringify(task.name)} refused: widget ${tile.id}: ${wrong}`);
        const title = tile.label?.trim() || undefined;
        throw new Invalid(`${title ? `The widget ${JSON.stringify(title)}` : `Widget ${tile.id}`} would no longer fit the task as changed. Keep what the widget shows, or ask the assistant to change the task and its widget together.`,
          { code: "widget would not fit", tile: tile.id, ...(title ? { widget: title } : {}) });
      }
    }
  };
  const tileFits = async (tile: Tile, task?: Task) => {
    let catalog: Catalog | undefined;
    try {
      catalog = await catalogOf(connection);
    } catch {
    }
    const of = task ?? (tile.task === null ? undefined : known(tile.task));
    const wrong = tileAgainst(tile, of, catalog);
    if (wrong) throw new Invalid(`This tile cannot be saved. ${wrong}`, { code: "tile invalid", detail: wrong });
    return tile;
  };
  type Added = { done: ReturnType<typeof change.add>; kept: KeptTile; placed: Placement[] };
  const addWithTile = async (made: Task, given: Omit<Tile, "task">, canvases: number[], origin: Origin, { look = DEFAULT_LOOK, sizes, added }: { look?: string; sizes?: Sizes; added?: (made: Added) => void } = {}) => {
    const tile = await tileFits(parseTile({ ...given, task: made.name }), made);
    boards.room(canvases, undefined, sizes);
    return inOne(db, () => {
      const done = canvases.length ? change.add(made) : change.add({ ...made, on: false }, !made.on);
      const kept = boards.addTile(tile, origin);
      const placed = canvases.length ? boards.addPlacements(kept.id, canvases, look, undefined, sizes) : [];
      added?.({ done, kept, placed });
      return { done, kept, placed };
    });
  };
  const soleTask = (t: KeptTile) => (t.task !== null && boards.tilesOf(t.task).every((x) => x.id === t.id) ? tasks.get(t.task) : undefined);
  const replaceWithTile = async (made: Task, given: Omit<Tile, "task">, before: KeptTile, beforeTask: Task | undefined, origin: Origin, added?: (made: Added) => void) => {
    const id = before.id;
    const goesBefore = soleTask(before);
    const name = goesBefore?.name ?? made.name;
    const tile = await tileFits(parseTile({ ...given, task: name }), { ...made, name });
    const now = boards.tile(id);
    const goes = soleTask(now);
    const taskNow = now.task === null ? undefined : tasks.get(now.task);
    if (goes?.name !== goesBefore?.name || canonical(now) !== canonical(before) || canonical(taskNow ?? null) !== canonical(beforeTask ?? null)) {
      throw new Plain("This widget changed while its newer version was checked: try again.", "refused");
    }
    if (now.task !== null && schedule.running(now.task)) throw new Plain(`The task ${JSON.stringify(now.task)} is running: take the newer version when its run has ended.`, "refused", { code: "task running", task: now.task });
    return inOne(db, () => {
      let done: Added["done"];
      if (goes) {
        const byHand = tasks.offByHand(goes.name);
        tasks.remove(goes.name);
        forgetKept(goes.name);
        schedule.forget(goes.name);
        done = change.add({ ...made, name, on: goes.on }, byHand);
      } else done = change.add({ ...made, on: boards.placementsOf(id).length > 0 }, false);
      const kept = editShown(id, tile, origin);
      const placed = boards.placementsOf(id);
      added?.({ done, kept, placed });
      return { done, kept, placed };
    });
  };
  type Lists = Awaited<ReturnType<typeof listsNow>>;
  const makeFrom = async (file: WidgetFile, making: Making, { lists, catalogue, old, oldTask = old?.task ? tasks.get(old.task) : undefined, canvases = [], updated, added }: { lists: Lists; catalogue: CatalogueEntry[] | undefined; old?: KeptTile; oldTask?: Task; canvases?: number[]; updated?: number; added?: (made: Added) => void }) => {
    if (old && customised(old)) {
      const detail = `Widget ${old.id} was customised, so it stays on its version.`;
      throw new Invalid(`This widget cannot be made. ${detail}`, { code: "widget cannot make", detail });
    }
    if (old && !(old.origin?.from === "gallery" && old.origin.widget === file.id)) {
      const detail = `Widget ${old.id} was not made from the widget ${JSON.stringify(file.id)} of the gallery, so this one cannot take its place.`;
      throw new Invalid(`This widget cannot be made. ${detail}`, { code: "widget cannot make", detail });
    }
    if (old?.origin?.from === "gallery" && !(file.version > old.origin.version)) {
      const detail = `Widget ${old.id} shows version ${old.origin.version} of ${JSON.stringify(file.id)}: only a newer version takes its place.`;
      throw new Invalid(`This widget cannot be made. ${detail}`, { code: "widget cannot make", detail });
    }
    const goes = old && soleTask(old);
    const made = widgetTask(file, making, lists.accounts, lists.operations, tasks.list().map((t) => t.name).filter((name) => name !== goes?.name), catalogue);
    const task = await fits(parseTask(made.task, clock.now()));
    accepted(task, undefined, undefined);
    const origin: Origin = { from: "gallery", widget: file.id, version: file.version, lang: making.lang ?? "en", ...(updated === undefined ? {} : { updated }) };
    const sealed = (done: Added) => {
      const kept = boards.tile(done.kept.id);
      boards.setOrigin(kept.id, { ...origin, made: madeDigest(kept as unknown as Record<string, unknown>, tasks.get(done.done.name)) });
      added?.(done);
    };
    if (old) return replaceWithTile(task, made.tile, old, oldTask, origin, sealed);
    return addWithTile(task, made.tile, canvases, origin, { look: made.look, sizes: made.size, added: sealed });
  };
  const customised = (t: KeptTile) => t.origin?.from === "gallery" && t.origin.made !== madeDigest(t as unknown as Record<string, unknown>, t.task === null ? undefined : tasks.get(t.task));
  const adoptPublishedMade = (t: KeptTile, listed: unknown[]) => {
    const origin = t.origin;
    if (origin?.from !== "gallery" || origin.made !== undefined) return;
    const task = t.task === null ? undefined : tasks.get(t.task);
    const used = (task?.accounts ?? []).flatMap((id) => listed.filter((a): a is { name?: unknown; settings?: unknown } => (a as { id?: unknown })?.id === id));
    const names = used.flatMap((a) => (typeof a.name === "string" ? [a.name] : []));
    const answers = used.flatMap((a) => Object.values(a.settings && typeof a.settings === "object" ? a.settings : {}).filter((v): v is string => typeof v === "string"));
    const published = PUBLISHED[origin.widget] ?? [];
    if (!publishedDigests(t as unknown as Record<string, unknown>, task, { names, answers }).some((d) => published.includes(d))) return;
    boards.setOrigin(t.id, { ...origin, made: madeDigest(t as unknown as Record<string, unknown>, task) });
  };
  const originOut = (t: KeptTile) => (t.origin?.from === "gallery" ? (({ lang: _l, made: _m, ...shown }) => shown)(t.origin) : t.origin);
  const langFromTaskName = (file: WidgetFile, making: Omit<Making, "lang">, task: Task, lists: Lists, catalogue: CatalogueEntry[] | undefined) => {
    const named = ["en", ...Object.keys(file.i18n ?? {})].filter((lang) => {
      const name = widgetTask(file, { ...making, lang }, lists.accounts, lists.operations, [], catalogue).task.name;
      return task.name === name || task.name.replace(/ \d+$/, "") === name;
    });
    return named.length === 1 ? named[0] : undefined;
  };
  async function updateFromGallery(checked: Array<{ id: string; file: unknown; check: GalleryCheck }>): Promise<void> {
    const newest = new Map(checked.flatMap((c) => ("derived" in c.check ? [[c.id, { file: c.file as WidgetFile, derived: c.check.derived as WidgetDerived }] as const] : [])));
    const newer = () => boards.tiles().filter((t) => {
      const o = t.origin;
      return o?.from === "gallery" && t.task !== null && (newest.get(o.widget)?.file.version ?? 0) > o.version && boards.placementsOf(t.id).length > 0;
    });
    if (!newer().length) return;
    const lists = await listsNow();
    const listed = Array.isArray(lists.accounts) ? lists.accounts : [];
    for (const t of newer()) adoptPublishedMade(t, listed);
    const due = newer().filter((t) => !customised(t));
    if (!due.length) return;
    const catalogue = await catalogueOrNot();
    for (const tile of due) {
      const origin = tile.origin as Extract<Origin, { from: "gallery" }>;
      const { file: raw, derived } = newest.get(origin.widget)!;
      try {
        const task = tasks.get(tile.task!);
        if (!task) continue;
        const file = parseWidget(raw, clock.now());
        const carried = carriedOver(file, derived, { task, tile }, listed);
        if (carried.byHand) continue;
        const making = { answers: carried.answers, settings: carried.settings, accounts: carried.accounts, timeZone: typeof task.when === "object" ? task.when.timeZone : zones.now() };
        const lang = origin.lang ?? langFromTaskName(file, making, task, lists, catalogue);
        if (lang === undefined) continue;
        const { done } = await makeFrom(file, { ...making, lang }, { lists, catalogue, old: tile, oldTask: task, updated: clock.now() });
        const now = tasks.get(done.name);
        if (now?.on) schedule.runByHand(now).catch(() => {});
        log(`widget ${tile.id} took version ${file.version} of ${JSON.stringify(file.id)} from the gallery by itself`);
      } catch (error) {
        log(`widget ${tile.id} could not take a newer version of ${JSON.stringify(origin.widget)} by itself: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  const fromItsCanvas = (tile: Tile, id: number | undefined) => {
    const on = id === undefined ? [] : boards.placementsOf(id);
    for (const from of widgetParts(tile)) {
      let there: Placement | undefined;
      try {
        there = boards.placement(from);
      } catch (error) {
        if (!(error instanceof NotFound)) throw error;
      }
      const wrong = !there ? `there is no widget ${from} on a canvas`
        : there.tile === id ? `widget ${from} is this one`
        : !on.some((p) => p.canvas === there.canvas) ? `widget ${from} stands on a canvas this one is not on`
        : undefined;
      if (wrong) {
        const words = `A value from another widget comes from one on the same canvas: ${wrong}.`;
        throw new Invalid(`This tile cannot be saved. ${words}`, { code: "tile invalid", detail: words });
      }
    }
    return tile;
  };
  const listsNow = async () => {
    const [accounts, operations] = await Promise.all([connection.request("GET", "/accounts"), connection.request("GET", "/operations")]);
    return { accounts, operations };
  };
  const listedSources = (operations: unknown) => new Set((Array.isArray(operations) ? operations : []).map((o) => o?.source));
  const checkLists = async (): Promise<CheckLists> => {
    const [operations, catalogue] = await Promise.all([
      connection.request("GET", "/operations"),
      catalogueNow().catch((error: unknown) => ({ sources: [], failed: error })),
    ]);
    return { operations, catalogue };
  };
  const checkAgainst = (file: ReturnType<typeof parseWidget>, { operations, catalogue }: CheckLists, now: number) => {
    const listed = listedSources(operations);
    if (!catalogue.sources.length && file.steps.some((s) => "source" in s && !listed.has(s.source))) {
      if ("failed" in catalogue) throw catalogue.failed;
      const problem = catalogue.problem as NonNullable<Plain["coded"]> | undefined;
      if (problem) throw new Plain(`The list of sources is not here yet (${problem.code}).`, "unavailable", problem);
    }
    const entries = ((catalogue as { servers?: any[] }).servers ?? []).filter((s) => Array.isArray(s?.operations))
      .map((s) => ({ id: s.id, name: s.name, kind: "signed-in", operations: s.operations, added: s.added === true }));
    return widgetAgainst(file, operations as any, now, [...catalogue.sources, ...entries] as CatalogueEntry[]);
  };
  const gallery = galleryChecks({
    db, clock, connection, lists: checkLists, check: (file, lists, now) => checkAgainst(parseWidget(file, now), lists, now), changed: events.changed, log,
    settle: (checked) => updateFromGallery(checked),
  });
  const accountsNow = async (): Promise<any[] | undefined> => {
    try {
      const listed = await connection.request("GET", "/accounts");
      return Array.isArray(listed) ? listed : [];
    } catch {
      return undefined;
    }
  };
  const namesOf = (listed: any[] | undefined) => new Map<string, string | null>((listed ?? []).map((a) => [String(a.id), typeof a.name === "string" ? a.name : null]));
  const listedScope = async (scope: Scope) => {
    const listed = await accountsNow();
    if (scope !== "everywhere" && !listed?.some((a) => a.id === scope.account)) throw new NotFound(`The connection engine has no account ${scope.account}.`, { code: "no such account" });
    return namesOf(listed);
  };
  const accountName = (scope: Scope, names: Map<string, string | null>) => (scope === "everywhere" ? null : names.get(scope.account) ?? null);
  const factOut = (f: Fact, names: Map<string, string | null>) => ({
    id: f.id, text: f.text, scope: f.scope, account: accountName(f.scope, names), pinned: f.pinned, at: f.at,
    from: f.by, conversation: f.conversation !== undefined && talks.get(f.conversation) ? f.conversation : null,
  });
  const changesOut = (p: MemoryProposal, names: Map<string, string | null>) => p.changes!.map((c) =>
    "add" in c ? { add: c.add, scope: c.scope, account: accountName(c.scope, names) }
    : "change" in c ? { change: c.change, text: c.text, was: memory.fact(c.change)?.text ?? null }
    : { forget: c.forget, was: memory.fact(c.forget)?.text ?? null });
  const headerOf = (tile: Tile) => Object.fromEntries((["label", "sub", "foot"] as const).filter((k) => tile[k] !== undefined).map((k) => [k, tile[k]]));
  const listReadOn = (tile: Tile, task: Task, run: Run | undefined, account: string) => {
    if (!run) return false;
    const list = (firstOpening(tile.view) as { items?: Record<string, unknown> } | undefined)?.items;
    if (task.kind !== "fixed run" || typeof list?.$from !== "string") return run.operations.every((o) => o.account === undefined || o.account === account);
    const steps = new Map(task.what.steps.map((s) => [s.id, s]));
    const reads = (id: string, seen = new Set<string>()): TaskStep[] => {
      const step = steps.get(id);
      if (!step || seen.has(id)) return [];
      seen.add(id);
      return isListStep(step) ? step.list.from.flatMap((l) => reads(l.$from, seen)) : [step];
    };
    const from = list && typeof list.$from === "string" ? reads(list.$from) : [];
    return from.length > 0 && from.every((s) => {
      const same = run.operations.filter((o) => !isListStep(s) && o.operation === s.operation && o.account !== undefined);
      return !isListStep(s) && s.account === account && same.some((o) => o.outcome === "verified") && same.every((o) => o.account === account);
    });
  };
  const pagingOf = (tile: Tile, task: Task | undefined, catalog: Catalog | undefined) => {
    if (!task || task.kind !== "fixed run" || !catalog) return undefined;
    const ref = openingList(tile) as { $from?: unknown; path?: unknown } | undefined;
    if (typeof ref?.$from !== "string" || (ref.path !== undefined && typeof ref.path !== "string")) return undefined;
    const step = resolveSettings(task.what.steps, task.settings).find((s) => s.id === ref.$from);
    if (!step || isListStep(step) || step.each || referencesIn(step.input).length > 0) return undefined;
    const listed = catalog.operation(step.account, step.operation);
    const pages = listed?.effect === "read" ? listed.pages : undefined;
    if (!pages) return undefined;
    const own = step.input?.[pages.input];
    return { step, pages, path: ref.path as string | undefined, asked: typeof own === "number" && Number.isInteger(own) && own >= 1 ? own : pages.step };
  };
  const keyOf = (paging: { pages: { key?: string } }) => (paging.pages.key === undefined ? {} : { key: paging.pages.key });
  const rowsAt = (output: unknown, path: string | undefined) => {
    const got = (path ?? "").split(".").filter(Boolean).reduce<unknown>((x, k) => (x && typeof x === "object" && Object.hasOwn(x, k) ? (x as Record<string, unknown>)[k] : undefined), output);
    return Array.isArray(got) ? got.length : 0;
  };
  const pagesOut = (shown: number, asked: number, end: boolean | undefined, pages: { most: number; step: number }) => {
    const done = end === true || (end === undefined && shown < asked) || shown >= pages.most;
    return { shown, most: pages.most, ...(done ? {} : { next: Math.min(shown + pages.step, pages.most) }) };
  };
  const withStep = (result: Result, step: string, output: unknown): Result => {
    const json = (result.json && typeof result.json === "object" ? result.json : {}) as { steps?: Record<string, unknown> };
    return { ...result, json: { ...json, steps: { ...json.steps, [step]: output } } };
  };
  const furtherRead = (step: CallStep, field: string, limit: number): ItemRead => ({
    account: step.account, operation: step.operation, input: { ...(step.input ?? {}), [field]: limit },
  });
  const further = new Map<number, { run: number; limits: number[]; cursor?: string }>();
  const warmFor = (tile: Tile, task: Task) => {
    const steps = task.kind === "fixed run" ? resolveSettings(task.what.steps, task.settings) : [];
    const warmed = new Map<string, CallStep>();
    for (const step of steps) {
      if (isListStep(step) || step.each || referencesIn(step.input).length > 0 || warmed.has(step.account)) continue;
      warmed.set(step.account, step);
    }
    const open = tile.detail?.open?.read;
    const calls: Array<{ account: string; operation: string; input: Record<string, unknown> }> = [...warmed.values()].map((s) => ({ account: s.account, operation: s.operation, input: s.input ?? {} }));
    if (open && !warmed.has(open.account)) calls.push({ account: open.account, operation: open.operation, input: {} });
    for (const call of calls) void connection.warm(call.account, call.operation, call.input).catch(() => {});
  };
  const ASIDE_TOKEN_MS = 60_000;
  const asidesAsking = new Map<string, Promise<void>>();
  const itemFound = async (id: number, tile: Tile, task: Task, result: Result | undefined, item: string): Promise<{ found: unknown; of: Result | undefined }> => {
    let of = result;
    let found = itemOf(tile, result, item);
    const far = further.get(id);
    if (found === undefined && result && far?.run === result.run) {
      const paging = pagingOf(tile, task, await catalogOf(connection).catch(() => undefined));
      for (const rows of paging ? far.limits : []) {
        const output = opener.kept(id, task.name, PAGES, furtherRead(paging!.step as CallStep, paging!.pages.input, rows))?.output;
        found = output === undefined ? undefined : itemOf(tile, withStep(result, paging!.step.id, output), item);
        if (found !== undefined) {
          of = withStep(result, paging!.step.id, output);
          break;
        }
      }
    }
    if (found === undefined) throw new Plain(`The item ${item} is no longer in the latest result of tile ${id}.`, "refused", { code: "item gone" });
    return { found, of };
  };
  const askAside = async (task: Task, item: string, back: string, account: string, operation: string, input: Record<string, unknown>, first: boolean): Promise<AskedAction> => {
    let key = createHash("sha256").update(JSON.stringify(["aside", task.name, item, back, account, operation, inputDigest(input)])).digest("hex");
    const token = await connection.issueToken([account], ASIDE_TOKEN_MS);
    let answer;
    try {
      const session = await connection.openSession(token);
      try {
        const ask = () => session.call("ask_action", { account, operation, input, key, ...(first ? { first: true } : {}) });
        answer = await ask();
        const doneBeforeItLeftTheList = (got: Awaited<ReturnType<typeof ask>>) => {
          const had = (got.refused === undefined ? got.data : undefined) as { id?: unknown; status?: unknown } | undefined;
          return had?.status === "done" && had.id !== itemsAside.actionOf(task.name, item) ? had.id : undefined;
        };
        for (let id = doneBeforeItLeftTheList(answer); id !== undefined; id = doneBeforeItLeftTheList(answer)) {
          key = createHash("sha256").update(JSON.stringify([key, id])).digest("hex");
          answer = await ask();
        }
      } finally {
        await session.close().catch(() => {});
      }
    } finally {
      await connection.revokeToken(token.id).catch(() => {});
    }
    if (answer.refused !== undefined) {
      if (answer.code === "only via browser") throw new Plain(answer.refused, "refused", { code: "only via browser" });
      throw new Plain(`The connection engine refused setting the item aside: ${answer.refused}`, "refused", { code: "action refused", reason: answer.refused });
    }
    const { id, account: on, operation: op, expiresAt, status } = (answer.data ?? {}) as Record<string, unknown>;
    const expiry = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
    if (typeof id !== "string" || typeof on !== "string" || typeof op !== "string" || Number.isNaN(expiry)) throw new Error(`the connection engine's answer to ${task.name}'s set-aside named no action`);
    return { id, account: on, operation: op, expiresAt: expiry, inputDigest: inputDigest(input), ...(typeof status === "string" ? { status: status as AskedAction["status"] } : {}) };
  };
  const proposedTile = ({ size: _, ...tile }: ProposedTile, task: string): Tile => ({ ...tile, task });
  const timeZoneOf = (task: Task | undefined) => taskZone(task, zones.now());
  const asideOf = (tile: Tile, name: string | undefined, result: Result | undefined, of?: unknown) => {
    const aside = !of && name ? itemsAside.stateOf(name, tile, result) : undefined;
    return aside ? { aside } : {};
  };
  const drawTile = (tile: Tile & { id?: number }, accounts: any[] | undefined, of?: { task: Task; name: string; result?: Result }) => {
    const task = of?.task ?? (tile.task === null ? undefined : tasks.get(tile.task));
    const name = of?.name ?? task?.name;
    const result = of && Object.hasOwn(of, "result") ? of.result : name ? results.get(name) : undefined;
    const last = name ? runsLog.last(name) : undefined;
    const waits = last && last.outcome === null && runsLog.get(last.id)?.approvals.some((a) => a.status === "pending" || a.status === "asking");
    const approval = last && runsLog.get(last.id)?.approvals.find((a) => (a.status === "pending" && a.expiresAt > clock.now()) || a.status === "asking");
    return {
      ...(tile.id === undefined ? {} : { id: tile.id }),
      task: tile.task,
      ...resolveTile(tile, result, { timeZone: timeZoneOf(task), ...(of ? {} : { approval: !!approval }), ...(task?.settings ? { settings: task.settings } : {}), ...asideOf(tile, name, result, of) }),
      ...(tile.aside ? { aside: { verb: tile.aside.verb, ...(typedFields(tile).size ? { typed: true as const } : {}) } } : {}),
      ...(tile.kind === "text" ? { kind: "text" as const } : {}),
      ...headerOf(withSettings(tile, task?.settings)),
      at: result?.at ?? null, run: result?.run ?? null,
      problem: waits ? { kind: "waits for your approval", outcome: null }
        : problemOf(name ? (runsLog.lastEnded(name) ?? (result ? runsLog.get(result.run) : undefined)) : undefined),
      running: last !== undefined && last.outcome === null,
      approval: approval ? { action: approval.id, run: last!.id, trigger: last!.trigger } : null,
      ...(task ? (({ last, waiting, paused }) => ({ last, waiting, paused }))(taskState(task)) : { last: null, waiting: null, paused: null }),
      source: (task?.accounts ?? []).map((id) => {
        const a = accounts?.find((x) => x?.id === id);
        return { account: id, source: typeof a?.source === "string" ? a.source : sources.of(id) ?? null, name: typeof a?.name === "string" ? a.name : null };
      }),
    };
  };
  const offWhenUnseen = (name: string | null) => {
    if (name === null || seen(name)) return null;
    const task = tasks.get(name);
    if (!task?.on) return null;
    change.off(task, false);
    return task.name;
  };
  const onWhenSeen = (name: string | null, wasSeen: boolean) => {
    const task = name === null || wasSeen ? undefined : tasks.get(name);
    if (!task || task.on || tasks.offByHand(task.name) || !seen(task.name)) return null;
    const on = { ...task, on: true };
    tasks.replace(on);
    schedule.fresh(on.name);
    if (!usesAI(on)) schedule.runByHand(on).catch(() => {});
    return on.name;
  };
  const tileOut = (tile: KeptTile) => ({
    id: tile.id, task: tile.task, view: tile.view, ...(tile.detail ? { detail: tile.detail } : {}), ...(tile.aside ? { aside: tile.aside } : {}), ...(tile.kind === "text" ? { kind: "text" as const } : {}), ...headerOf(tile),
    ...(tile.hidden?.length ? { hidden: tile.hidden } : {}),
  });
  const placementOut = (p: Placement) => ({ id: p.id, canvas: p.canvas, tile: p.tile, look: p.look, places: p.places });
  const editShown = (id: number, checked: Tile, origin?: Origin) => {
    const before = boards.tile(id);
    const wasSeen = checked.task !== null && seen(checked.task);
    const after = boards.editTile(id, checked, origin);
    if (before.task !== null && canonical(before.aside ?? null) !== canonical(after.aside ?? null)) itemsAside.forget(before.task);
    if (before.task !== after.task) {
      offWhenUnseen(before.task);
      onWhenSeen(after.task, wasSeen) ?? offWhenUnseen(after.task);
    }
    return after;
  };
  const textTools = (canvas: number | undefined): TextTools => {
    const seenNow = () => {
      if (canvas === undefined) throw new Plain("The person sent this message with no canvas open: there is no text widget to see or change. Ask them to open the canvas.");
      try {
        return boards.get(canvas);
      } catch (error) {
        if (error instanceof NotFound) throw new Plain("The canvas the person saw as they sent this message is gone.");
        throw error;
      }
    };
    return {
      list() {
        const c = seenNow();
        const widgets = boards.placements(c.id).flatMap((p) => {
          const t = boards.tile(p.tile);
          return t.kind === "text" ? [{ widget: p.id, task: t.task, view: t.view, place: p.places.wide }] : [];
        });
        return { canvas: c.name, widgets };
      },
      async change(args, from) {
        const c = seenNow();
        const view = args.view;
        const given = dataBindings(view);
        const ownOnly = (had: Set<string>) => given.every((b) => had.has(b));
        if (args.widget === undefined) {
          if (args.task !== undefined || !ownOnly(new Set())) throw new Plain("A new text widget made this way has only your own words and local values. One with a value from a source is a new task with its tile: propose_task.");
          const tile = await tileFits(parseTile({ task: null, kind: "text", view }));
          seenNow();
          const [made] = inOne(db, () => boards.addPlacements(boards.addTile(tile, { from: "assistant" }).id, [c.id], GREETING_LOOK));
          return { made: made!.id };
        }
        let p: Placement | undefined;
        try {
          p = typeof args.widget === "number" ? boards.placement(args.widget) : undefined;
        } catch (error) {
          if (!(error instanceof NotFound)) throw error;
        }
        if (!p || p.canvas !== c.id) throw new Plain(`There is no widget ${JSON.stringify(args.widget ?? null)} on the canvas the person sees: list_text_widgets gives its text widgets.`);
        const was = boards.tile(p.tile);
        if (was.kind !== "text") throw new Plain(`Widget ${p.id} is not a text widget: only a text widget is changed this way. For any other, propose_task gives it a new tile by its id (widget).`);
        const alone = () => {
          if (boards.placementsOf(was.id).some((q) => q.canvas !== c.id)) throw new Plain(`Text widget ${p!.id} stands on another canvas too: the person changes it there with Edit text.`);
        };
        alone();
        const had = new Set(dataBindings(was.view));
        if (given.some((b) => b.startsWith('{"widget"') && !had.has(b))) {
          throw new Plain("A value from another widget is the person's to put in, with Edit text: keep those the widget has, and add none.");
        }
        if (args.task !== undefined) {
          const named = args.task !== null && typeof args.task === "object" ? (args.task as { name?: unknown }).name : undefined;
          const change = typeof named === "string" && tasks.get(named) ? "change" : "new";
          return { proposal: await proposeOne({ change, task: args.task, tile: { kind: "text", view }, widget: was.id }, from) };
        }
        if (!ownOnly(had)) {
          throw new Plain("A value, a count or cases the widget does not have yet comes with the task that reads it, for the person's yes: give task, the whole task, a new one or the one the widget shows.");
        }
        const checked = fromItsCanvas(await tileFits(parseTile({ task: was.task, kind: "text", view })), was.id);
        if (!boards.placementsOf(was.id).some((q) => q.id === p.id)) throw new Plain(`Widget ${p.id} was taken from the canvas meanwhile.`);
        alone();
        editShown(was.id, checked);
        return { changed: p.id };
      },
    };
  };
  const wouldLeave = (going: Array<{ id: number; tile: number }>) => {
    const gone = new Set(going.map((p) => p.id));
    const tiles = [...new Set(going.map((p) => p.tile))].map((id) => boards.tile(id));
    const tasksOff = [...new Set(tiles.flatMap((t) => (t.task !== null && tasks.get(t.task)?.on && !seen(t.task, gone) ? [t.task] : [])))];
    const thrownAway = tiles.filter((t) => t.task === null && t.kind === "text" && boards.placementsOf(t.id).every((p) => gone.has(p.id))).map((t) => t.id);
    return { tasksOff, thrownAway };
  };
  const leftOn = (id: number, tiles: KeptTile[], thrownAway: number[]) => ({ id, tasksOff: [...new Set(tiles.flatMap((t) => offWhenUnseen(t.task) ?? []))], thrownAway });

  const ended = (task: string, end: RunEnd) => ({ run: end.run, task, outcome: end.outcome, ok: end.ok, resultSet: runsLog.get(end.run)?.resultSet ?? false });

  const answered = new Set<number>();
  const proposal = (id: number, use: "run" | "yes" | "no") => {
    const found = proposals.get(id);
    if (!found) throw new NotFound(`There is no task proposal ${id}.`);
    if (answered.has(found.id)) throw new Plain(`Task proposal ${found.id} is being answered already.`, "refused");
    if (schedule.running(proposalName(found.id))) {
      throw new Plain(`Task proposal ${found.id} is running${use === "run" ? " already." : ": say yes or no when its run has ended."}`, "refused", { code: "proposal running" });
    }
    return found;
  };
  const keepTry = (p: Proposal, name: string) => {
    const tried = proposalName(p.id);
    const last = runsLog.lastEnded(tried);
    const result = results.get(tried);
    if (!last || !result || result.run !== last.id || !isDone(last.outcome)) return null;
    results.set({ ...result, task: name });
    return result.run;
  };
  const firstRun = (name: string, tried: number | null) => {
    const ended = tried === null ? undefined : runsLog.get(tried)?.endedAt;
    if (ended != null && clock.now() - ended <= FRESH_TRY) return;
    const task = tasks.get(name);
    if (task?.on) schedule.runByHand(task).catch(() => {});
  };
  const tileYes = async (p: Proposal, flows: Flow[] | undefined, canvases: number[] | undefined, option: number | undefined) => {
    if (canvases) throw new Plain(`Task proposal ${p.id} changes a widget there is: it names no canvases.`);
    if (option !== undefined) throw new Plain(`Task proposal ${p.id} offers no options.`);
    const gone = () => new Plain(`The widget task proposal ${p.id} changes is gone: say no to it.`);
    const there = () => {
      try {
        return boards.tile(p.widget!);
      } catch (error) {
        if (error instanceof NotFound) throw gone();
        throw error;
      }
    };
    const same = () => {
      const now = there();
      if ((now.kind === "text") !== (p.tile!.kind === "text")) throw gone();
      if (tasks.get(p.name) && now.task !== p.name) throw new Plain(`Widget ${p.widget} shows the task ${JSON.stringify(now.task)} now: say no to task proposal ${p.id}.`);
    };
    same();
    const made = await fits(parseTask(p.task, clock.now()));
    const live = tasks.get(made.name);
    accepted(made, live, flows);
    const checked = await tileFits(parseTile({ ...p.tile, task: made.name }), made);
    const tile = fromItsCanvas(Object.hasOwn(p.tile!, "hidden") ? checked : keptHidden(checked, there()), p.widget);
    const catalog = await catalogAtHand();
    same();
    if (p.change === "new" ? live : !live) throw new Plain(`The task ${JSON.stringify(made.name)} ${live ? "is there already" : "is gone"}: say no to task proposal ${p.id}.`);
    if (live) othersFit(made, catalog, p.widget);
    const changed = !live || canonical(made) !== canonical(live);
    const answer = inOne(db, () => {
      const done = live ? change.edit(made) : change.add(made);
      editShown(p.widget!, tile);
      const tried = changed ? keepTry(p, done.name) : null;
      settle(p);
      return { id: p.id, change: p.change, name: done.name, next: done.next, tile: p.widget!, placements: [], tried };
    });
    if (changed) firstRun(answer.name, answer.tried);
    return answer;
  };
  const yes = async (p: Proposal, flows: Flow[] | undefined, canvases: number[] | undefined, option: number | undefined) => {
    if (p.widget !== undefined) return tileYes(p, flows, canvases, option);
    if (p.change === "settings") {
      if (canvases || option !== undefined) throw new Plain(`Task proposal ${p.id} changes the settings of a task: it names no canvases and offers no options.`);
      const done = await applySettings(p.name, p.settings!, flows, () => settle(p));
      return { id: p.id, change: p.change, name: done.name, next: done.next, tile: null, placements: [], tried: null };
    }
    if (p.options && (option === undefined || !p.options[option])) throw new Plain(`Task proposal ${p.id} offers ${p.options.length} options: say which one the person chose ("option", from 0 to ${p.options.length - 1}).`);
    if (!p.options && option !== undefined) throw new Plain(`Task proposal ${p.id} offers no options.`);
    const chosen = p.options ? p.options[option!]!.tile : p.tile;
    if (chosen && !canvases) throw new Plain(`Task proposal ${p.id} comes with a tile: say on which canvases it goes ("canvases", none to keep it on no canvas).`);
    if (!chosen && canvases) throw new Plain(`Task proposal ${p.id} comes with no tile to place.`);
    const task = async () => {
      const task = await fits(parseTask(p.task, clock.now()));
      accepted(task, p.change === "change" ? tasks.get(task.name) : undefined, flows);
      return task;
    };
    if (chosen && canvases) {
      let tried: number | null = null;
      const { size, ...tile } = chosen;
      const sizes = size && sizesOf(size);
      const { done, kept, placed } = await addWithTile(await task(), tile, canvases, { from: "assistant" }, {
        sizes,
        added({ done, kept, placed }) {
          tried = keepTry(p, done.name);
          settle(p);
          if (placed.length && /^conversation \d+$/.test(p.from.task)) proposals.added(p.from.task, kept.id, done.name);
        },
      });
      if (placed.length) suggestAfterAdding(p.from.task, kept.id);
      firstRun(done.name, tried);
      return { id: p.id, change: p.change, name: done.name, next: done.next, tile: kept.id, placements: placed.map(placementOut), tried };
    }
    let changed = p.change === "new";
    const edited = async () => {
      const made = await task();
      othersFit(made, await catalogAtHand());
      changed = canonical(made) !== canonical(known(made.name));
      return change.edit(made);
    };
    const done = p.change === "new" ? change.add(await task()) : p.change === "change" ? await edited()
      : p.change === "off" ? change.off(known(p.name)) : change.remove(known(p.name));
    const tried = changed ? keepTry(p, done.name) : null;
    settle(p);
    if (changed) firstRun(done.name, tried);
    return { id: p.id, change: p.change, name: done.name, next: done.next, tile: null, placements: [], tried };
  };
  const settle = (p: Proposal) => {
    proposals.remove(p.id);
    forgetKept(proposalName(p.id));
  };
  const changedFields = (p: Proposal) => {
    const live = tasks.get(p.name) as Record<string, unknown> | undefined;
    if (p.change !== "change" || !live) return null;
    const proposed = p.task as unknown as Record<string, unknown>;
    return [...new Set([...Object.keys(proposed), ...Object.keys(live)])].filter((key) => canonical(proposed[key]) !== canonical(live[key]));
  };

  const aConversation = (id: number): Conversation => {
    const found = talks.get(id);
    if (!found) throw new NotFound(`There is no conversation ${id}.`);
    return found;
  };
  const answering = (c: Conversation) => {
    const run = talks.lastRun(c.id);
    return run !== undefined && going.has(run) ? run : null;
  };
  const choiceOut = (h: Harness) => {
    const { harness: _, ...choice } = assistantOut(defaults.choice(h));
    return choice;
  };
  const canRunOut = (h: Harness) => {
    const why = defaults.cannotRun(h);
    return { canRun: why === undefined, why: why ?? null, until: defaults.until(h) ?? null, held: schedule.held(h) };
  };
  const defaultOut = () => {
    defaults.look();
    const d = defaults.get();
    const conversations = Object.fromEntries(HARNESSES.map((h) => [h, 0])) as Record<Harness, number>;
    for (const c of talks.list()) conversations[c.harness]++;
    const now = d ? canRunOut(d.harness) : { canRun: null, why: null, until: null, held: 0 };
    const other = d && !now.canRun
      ? [d.switchTo, ...HARNESSES].find((h) => h && h !== d.harness && !defaults.cannotRun(h))
      : undefined;
    return {
      harness: d?.harness ?? null,
      cannotRun: d?.cannotRun ?? "wait",
      switchTo: d?.switchTo ?? null,
      changedAt: d?.changedAt ?? null,
      following: { tasks: tasks.list().filter((t) => usesAI(t) && !tasks.pin(t.name)).length, conversations },
      ...now,
      other: other ? assistantOut(defaults.choice(other)) : null,
      harnesses: Object.fromEntries(HARNESSES.map((h) => [h, { ...choiceOut(h), ...canRunOut(h) }])),
    };
  };
  const fitting = async (given: Parameters<typeof assistantIn>[0]): Promise<Assistant> => {
    const a = assistantIn(DRIVERS[given.harness].models.own === null ? { ...given, typed: true } : given);
    const wrong = a.typed ? undefined : misfit(a, await models.list(a.harness));
    if (wrong) throw wrong;
    return a;
  };
  const pinOut = (name: string) => {
    const pin = tasks.pin(name);
    return pin ? assistantOut(pin) : null;
  };

  const partNow = (part: Part, run: Run | undefined, accounts: any[] | undefined, catalogue: CatalogueEntry[] | undefined) => {
    if (part.kind === "source proposal") {
      const p = sourceProposals.get(part.proposal);
      return { now: { state: p?.state ?? "declined", source: part.written ? factsOfWritten(part.proposal) : factsIn(catalogue, part.source) } };
    }
    if (part.kind === "action") {
      const status = run?.approvals.find((a) => a.id === part.action)?.status ?? "gone";
      return { now: { status, outcome: afterwards(status) } };
    }
    if (part.kind === "instructions proposal" || part.kind === "memory proposal") {
      const m = memory.proposal(part.proposal);
      if (!m) return { now: { state: "replaced", stale: false, lines: null, changes: null } };
      const open = m.state === "waiting";
      return { now: { state: m.state, stale: open && memory.stale(m), lines: open && m.kind === "instructions" ? lineChange(m.base!, m.text!) : null, changes: open && m.kind === "memory" ? changesOut(m, namesOf(accounts)) : null } };
    }
    if (part.kind === "remembered") {
      const f = memory.fact(part.fact);
      return { now: { remembered: !f ? "gone" : f.by === "remembered" ? "kept" : "changed", text: f?.text ?? null } };
    }
    if (part.kind !== "proposal") return {};
    const p = proposals.get(part.proposal);
    if (!p) return { now: { waiting: false } };
    const name = proposalName(p.id);
    const draw = (tile: ProposedTile) => drawTile(proposedTile(tile, p.task!.name), accounts, { task: { ...p.task!, name }, name });
    const tile = p.tile && p.task ? draw(p.tile) : null;
    const options = p.options && p.task ? p.options.map((o) => ({ tile: draw(o.tile), why: o.why, size: o.tile.size ?? "square" })) : null;
    return { now: { waiting: true, change: p.change, name: p.name, tile, options, suggestion: p.suggestion ?? null, canvases: (tile || options) && p.widget === undefined ? boards.list().map((c) => c.id) : [] } };
  };
  const messagesOf = async (c: Conversation) => {
    const messages = talks.messages(c.id);
    const drawsATile = messages.some((m) => m.parts.some(({ part }) => (part.kind === "proposal" && (proposals.get(part.proposal)?.tile || proposals.get(part.proposal)?.options)) || part.kind === "memory proposal"));
    const accounts = drawsATile ? await accountsNow() : undefined;
    const catalogue = messages.some((m) => m.parts.some(({ part }) => part.kind === "source proposal")) ? await catalogueOrNot() : undefined;
    return messages.map((m) => {
      const run = runsLog.get(m.run);
      return {
        ...m,
        outcome: run?.outcome ?? null, queuedAt: run?.queuedAt ?? null, harnessAt: run?.harnessAt ?? null, endedAt: run?.endedAt ?? null,
        parts: m.parts.map((p) => ({ ...p, ...partNow(p.part, run, accounts, catalogue) })),
        widgets: m.widgets.map((w) => ({
          tile: w.tile, placement: w.placement, name: w.name, ...(w.text ? { kind: "text" as const } : {}), canvas: w.canvas, sources: w.sources,
          shows: w.shows ?? "", picture: w.picture, removed: boards.placementsOf(w.tile).length === 0,
        })),
      };
    });
  };

  const catalogueOrNot = () => catalogueNow().then((c) => c.sources, () => undefined);
  const factsIn = (catalogue: CatalogueEntry[] | undefined, source: string) => {
    const entry = catalogue?.find((e) => e.id === source);
    return entry ? factsOf(entry) : null;
  };
  const sourceProposalOut = (p: SourceProposal, catalogue: CatalogueEntry[] | undefined) => ({ ...p, facts: p.written ? factsOfWritten(p.id) : factsIn(catalogue, p.source) });

  const conversationOf = (c: Conversation) => {
    const w = talks.waiting(c.id);
    const waiting = w && { text: w.text, sentAt: w.sentAt, widgets: ((w.asked as Asking | null)?.widgets ?? []).map((a) => a.tile) };
    return { id: c.id, harness: c.harness, title: c.title, startedAt: c.startedAt, lastAt: talks.lastAt(c.id), messages: talks.count(c.id), running: answering(c), ...(waiting ? { waiting } : {}) };
  };

  const aRun = (id: number): Run => {
    const run = runsLog.get(id);
    if (!run) throw new NotFound(`There is no run ${id}.`);
    return run;
  };

  const signInVm = signInVms({
    folder: homePaths(home).signInVms, clock, timeoutMs: SIGN_IN_WAITS_MS, log,
    start: async (harness, folder, work, cancel) => {
      const done = await queue.signIn(cancel);
      try {
        const vm = await startSignInVm({
          agentVm: addresses.agentVm, harness, folder, work,
          asked: (a) => void (a.allowed || log(`The sign-in of ${harnessName(harness)}: the filter refused ${a.host}:${a.port}.`)),
        });
        void vm.exit.then(done, done);
        return vm;
      } catch (error) {
        done();
        throw error;
      }
    },
    take: takeIn,
  });

  const askingOf = async (widgets: Array<{ tile: number; width?: number; height?: number; written?: string[] }>, screen: { canvas?: number; look: "glass" | "paper"; narrow: boolean; lang?: string; timeZone?: string }): Promise<Asking> => {
    if (widgets.length > MOST_ASKED || new Set(widgets.map((w) => w.tile)).size !== widgets.length) throw new Plain(`A message is about at most ${MOST_ASKED} widgets, each once.`, "invalid");
    const [accounts, catalogue] = await Promise.all([accountsNow(), catalogueOrNot()]);
    const sourceName = (source: string | null) => (source === null ? undefined : catalogue?.find((e) => e.id === source)?.name ?? source);
    const kept: AskedWidget[] = [];
    const drawings: Drawing[] = [];
    for (const { tile: id, width, height, written = [] } of widgets) {
      const on = boards.placementsOf(id);
      const placement = on.find((p) => p.canvas === screen.canvas) ?? on[0];
      if (!placement) throw new Plain(`Widget ${id} is on no canvas any more.`, "refused", { code: "widget gone" });
      const stored = boards.tile(id);
      const task = stored.task === null ? undefined : tasks.get(stored.task);
      const tile = { ...stored, ...headerOf(withSettings(stored, task?.settings)) };
      const drawn = drawTile(tile, accounts);
      const lines = drawn.source.map((s) => [sourceName(s.source), s.name].filter(Boolean).join(", ")).filter(Boolean);
      const first = drawn.source[0];
      const line = first ? [sourceName(first.source), first.name].filter(Boolean).join(" · ") : "";
      const text = tile.kind === "text";
      const name = tile.label ?? (text ? "" : line || (tile.task ?? ""));
      const form = screen.narrow ? "narrow" : "wide";
      const units = { w: placement.places[form].w / UNIT[form], h: placement.places[form].h / UNIT[form] };
      const px = width !== undefined && height !== undefined ? { width, height } : pixelsOf(units)[screen.narrow ? "phone" : "computer"];
      const label = tile.label ?? (text || !line ? undefined : line.length <= 30 ? line : `${line.slice(0, 29)}…`);
      drawings.push({
        view: writtenInto(drawn.view, written, text) as unknown as Record<string, unknown>,
        ...(label ? { label } : {}), ...(tile.sub !== undefined ? { sub: tile.sub } : {}), ...(tile.foot !== undefined ? { foot: tile.foot } : {}),
        ...(text ? { bare: true } : {}), ...px,
      });
      kept.push({
        tile: id, placement: placement.id, name, text, canvas: boards.list().find((b) => b.id === placement.canvas)?.name ?? null, sources: lines,
        problem: drawn.problem?.kind ?? null, result: task ? resultText(results.get(task.name)) : null, shows: null, picture: null, width: null, height: null,
      });
    }
    const timeZone = screen.timeZone && isTimeZone(screen.timeZone) ? screen.timeZone : zones.now();
    return { widgets: kept, drawings, screen: { look: screen.look, ...(screen.lang ? { lang: screen.lang } : {}), timeZone, now: clock.now() } };
  };
  const drawThem = async (message: number, asked: Asking): Promise<AskedWidget[]> => {
    try {
      const drawn = await drawAsked((body) => connection.request("POST", "/render", body), asked.drawings, asked.screen);
      drawn.forEach((d, i) => d.picture && talks.drawn(message, i, { shows: d.shows, picture: d.picture, width: d.width, height: d.height }));
    } catch (error) {
      log(`The widgets of message ${message} could not be drawn: ${error instanceof Error ? error.message : "no answer"}.`);
    }
    return asked.widgets.map((_, i) => talks.widget(message, i)!);
  };

  const turnOf = (c: Conversation, text: string, { canvas, look, timeZone, suggests, continues, asked, prompt = text, sentAt }: { canvas?: number; look?: "glass" | "paper"; timeZone?: string; suggests?: number; continues?: string; asked?: Asking; prompt?: string; sentAt?: number }) => {
    const task: Task = {
      name: conversationName(c.id), kind: "agent run", what: { prompt },
      accounts: [], when: "by hand", limits: MESSAGE_LIMITS, on: true,
    };
    let message!: number;
    let run!: number;
    let drawn: Promise<AskedWidget[]> = Promise.resolve([]);
    const fresh = talks.count(c.id) === 0;
    const turn: Parameters<typeof runTask>[4] = {
      id: c.id,
      byPerson: suggests === undefined && continues === undefined,
      told: () => talks.told(c.id),
      tell: (hash) => talks.tell(c.id, hash),
      harness: c.harness,
      fresh,
      switched(harness) {
        talks.moved(c.id, harness);
        turn!.session = null;
      },
      folder: conversationFolder(home, c.id),
      session: c.session,
      ...(canvas === undefined ? {} : { canvas }),
      ...(look === undefined ? {} : { look }),
      ...(timeZone === undefined ? {} : { timeZone }),
      ...(suggests === undefined ? {} : { suggests }),
      begun(began) {
        run = began;
        message = talks.message(c.id, run, text, sentAt ?? clock.now(), { suggests, continues }, asked?.widgets);
        if (asked) drawn = drawThem(message, asked);
      },
      ...(asked ? { widgets: () => drawn } : {}),
      part: (part) => talks.part(message, part, clock.now()),
      writing: (text) => talks.writing(message, text, clock.now()),
      sessionIs: (session) => talks.session(c.id, session),
      answer: (answer) => talks.answer(message, answer),
    };
    runTask(runs, task, "person", undefined, turn).catch(() => {}).finally(() => {
      startWaiting(c.id);
      continueAll();
    });
    return { conversation: c.id, message, run };
  };
  const startWaiting = (id: number) => {
    if (ending || holding) return;
    const c = talks.get(id);
    const w = c && talks.waiting(id);
    if (!c || !w || answering(c) !== null) return;
    let canvas = w.canvas ?? undefined;
    try {
      if (canvas !== undefined) boards.get(canvas);
    } catch {
      canvas = undefined;
    }
    const question = answersQuestion(talks.messages(id).at(-1)?.parts ?? [], w.sentAt);
    const prompt = question === "answers" ? answeringIt(w.text) : waited(w.text, question === "before it");
    inOne(db, () => {
      const started = turnOf(c, w.text, { canvas, look: w.look ?? undefined, asked: (w.asked as Asking | null) ?? undefined, prompt, sentAt: w.sentAt });
      talks.settled(id, clock.now(), started);
    });
  };
  const continuing = new Set<string>();
  let ending = false;
  const continueAfter = async (a: FollowedAction) => {
    if (ending) return;
    const name = runsLog.get(a.run)?.task;
    const id = name === undefined ? undefined : /^conversation (\d+)$/.exec(name)?.[1];
    const c = id === undefined ? undefined : talks.get(Number(id));
    if (!c) return actions.continued(a.id);
    if (answering(c) !== null || talks.waiting(c.id) || continuing.has(a.id)) return;
    continuing.add(a.id);
    try {
      const now = await connection.request("GET", `/actions/${encodeURIComponent(a.id)}`);
      if (!now?.approvedBy || now.standing) return actions.continued(a.id);
      if (ending || holding || answering(c) !== null || talks.waiting(c.id) || !talks.get(c.id)) return;
      actions.continued(a.id);
      turnOf(c, afterApproval(a.id, a.status), { continues: a.id });
    } catch {
      const again = setTimeout(continueAll, 60_000);
      again.unref();
    } finally {
      continuing.delete(a.id);
    }
  };
  const continueAll = () => {
    if (ending || holding) return;
    for (const a of actions.toContinue()) void continueAfter(a);
  };
  const suggestAfterAdding = (from: string, widget: number) => {
    const id = /^conversation (\d+)$/.exec(from)?.[1];
    const c = id === undefined ? undefined : talks.get(Number(id));
    if (!c || holding || answering(c) !== null || talks.waiting(c.id)) return;
    turnOf(c, AFTER_ADDING, { suggests: widget });
  };

  const notRunning = (name: string) => {
    if (schedule.running(name)) throw new Plain(`The task ${JSON.stringify(name)} is running: change its settings when its run has ended.`, "refused", { code: "task running", task: name });
  };
  const applySettings = async (name: string, values: Record<string, unknown>, flows: Flow[] | undefined, also?: () => void) => {
    const before = known(name);
    notRunning(name);
    const task = await withValues(before, values);
    if (canonical(known(name)) !== canonical(before)) throw new Plain(`The task ${JSON.stringify(name)} changed meanwhile: try again.`, "refused");
    notRunning(name);
    accepted(task, before, flows);
    inOne(db, () => {
      tasks.replace(task);
      also?.();
    });
    schedule.changed();
    schedule.runByHand(task).catch(() => {});
    return { name: task.name, next: next(task) };
  };

  const commands: Commands = {
    async health() {
      return { version: VERSION, startedAt };
    },
    async "task.list"() {
      return {
        tasks: tasks.list().map((task) => ({ name: task.name, kind: task.kind, ai: usesAI(task), when: task.when, on: task.on, pin: pinOut(task.name), next: next(task), ...taskState(task) })),
      };
    },
    async "task.get"({ name }: { name: string }) {
      const task = known(name);
      return { task, pin: pinOut(task.name), flows: flowsOf(task), next: next(task), ...taskState(task) };
    },
    async "task.flows"({ task }: { task: unknown }) {
      return { flows: flowsOf(await fits(parseTask(task, clock.now()))) };
    },
    async "task.add"({ task: given, flows }: { task: unknown; flows?: Flow[] }) {
      const task = await fits(parseTask(given, clock.now()));
      accepted(task, undefined, flows);
      return change.add(task);
    },
    async "task.edit"({ task: given, flows }: { task: unknown; flows?: Flow[] }) {
      const task = await fits(parseTask(given, clock.now()));
      const catalog = await catalogAtHand();
      accepted(task, tasks.get(task.name), flows);
      othersFit(task, catalog);
      return change.edit(task);
    },
    async "task.settings"({ name, values, flows }: { name: string; values: Record<string, unknown>; flows?: Flow[] }) {
      return applySettings(name, values, flows);
    },
    async "task.try"({ name, values, tile: id }: { name: string; values: Record<string, unknown>; tile?: number }) {
      const live = known(name);
      if (live.kind !== "fixed run") throw new Plain(`The task ${JSON.stringify(name)} is a ${live.kind}: only a fixed run's reads are tried.`, "refused");
      notRunning(name);
      if (holding) throw holdRefusal();
      const shown = id === undefined ? undefined : boards.tile(id);
      if (shown && shown.task !== name) throw new Invalid(`Tile ${id} does not show the task ${JSON.stringify(name)}.`);
      const task = await withValues(live, values) as Task & { kind: "fixed run" };
      const catalog = await catalogOf(connection);
      const stop = task.what.steps.find((s) => notOnlyReads(catalog, s) !== undefined);
      if (stop) throw new Plain(`The task ${JSON.stringify(name)} has ${notOnlyReads(catalog, stop) === "action" ? "an action" : "a tool of an MCP server"} (the step ${JSON.stringify(stop.id)}): a try only reads.`, "refused");
      notRunning(name);
      if (holding) throw holdRefusal();
      const at = clock.now();
      const run = runsLog.start({ ...task, name: tryName(name) }, "person", at);
      const cancel = new AbortController();
      let ended!: (end: RunEnd) => void;
      going.set(run, { cancel, ended: new Promise<RunEnd>((resolve) => (ended = resolve)) });
      const used: UsedOperation[] = [];
      let outcome: Outcome = DONE;
      let result: Result | undefined;
      try {
        const stepped = await runSteps({ ...runs, readsOnly: true }, task, run, at, (o) => (used.push(o), runsLog.used(run, used)), AbortSignal.any([cancel.signal, AbortSignal.timeout(task.limits.seconds * 1000)]));
        if (cancel.signal.aborted) throw new Cancelled();
        result = { task: name, run, at, ...(await fixedResult(connection, stepped)) };
      } catch (error) {
        if (error instanceof Cancelled) outcome = { kind: "cancelled" };
        else if (outcomeOf(error)) outcome = outcomeOf(error)!;
        else {
          log(`internal error in run ${run}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
          outcome = { kind: "internal" };
        }
      }
      runsLog.end(run, outcome, clock.now());
      going.delete(run);
      ended({ run, outcome, ok: fine(outcome), waitingForLimit: false, signInAgain: false });
      const drawn = shown && { ...drawTile(shown, await accountsNow(), { task, name, result }), problem: problemOf(runsLog.get(run)) };
      return { outcome, ok: fine(outcome), result: result ?? null, tile: drawn ?? null };
    },
    async "task.on"({ name }: { name: string }) {
      const task = known(name);
      if (task.on) return { name: task.name, already: true, next: next(task) };
      if (onlyInLibrary(task.name)) throw new Plain(`The task ${JSON.stringify(task.name)} is shown only by tiles in the Library, on no canvas: put one on a canvas, which switches it on.`, "refused", { code: "task only in library", task: task.name });
      const on = { ...task, on: true };
      tasks.replace(on);
      tasks.setOffByHand(task.name, false);
      schedule.fresh(task.name);
      return { name: task.name, already: false, next: next(on) };
    },
    async "task.reconnect"({ name, from, to, flows }: { name: string; from: string; to: string; flows?: Flow[] }) {
      const task = known(name);
      if (from === to) throw new Invalid(`The task ${JSON.stringify(task.name)} reads ${to} already: name another account to read.`);
      if (!task.accounts.includes(from)) throw new Invalid(`The task ${JSON.stringify(task.name)} does not read the account ${from}.`);
      const [accounts, operations] = await Promise.all([connection.request("GET", "/accounts"), connection.request("GET", "/operations")]);
      const listed = (id: string) => (Array.isArray(accounts) ? accounts : []).find((a: any) => a?.id === id);
      const now = known(name);
      const target = listed(to);
      if (!target) throw new NotFound(`The connection engine has no account ${to}.`, { code: "no such account" });
      const source = listed(from)?.source ?? sources.of(from);
      if (source === undefined) throw new Plain(`Which source the account ${from} was of is not known: it went before this engine saw it listed.`, "refused", { code: "source unknown" });
      if (source !== target.source) throw new Plain(`The account ${to} is of ${target.source}, and the task read ${source} on ${from}.`, "refused", { code: "other source" });
      const swap = (account: string) => (account === from ? to : account);
      const moved: Task = {
        ...now,
        accounts: [...new Set(now.accounts.map(swap))],
        what: "steps" in now.what ? { ...now.what, steps: now.what.steps.map((step) => (isListStep(step) ? step : { ...step, account: swap(step.account) })) } : now.what,
        ...(now.check ? { check: { ...now.check, read: { ...now.check.read, account: swap(now.check.read.account) } } } : {}),
        ...(now.settings ? { settings: Object.fromEntries(Object.entries(now.settings).map(([id, s]) => [id, s.from ? { ...s, from: { ...s.from, account: swap(s.from.account) } } : s])) } : {}),
      } as Task;
      const tiles = boards.tilesOf(now.name).map(({ id, origin: _o, madeAt: _m, leftAt: _l, ...tile }) => ({ id, before: tile, tile: onAccounts(tile, swap) }));
      const used = new Set([
        ...("steps" in now.what ? now.what.steps.flatMap((step) => (!isListStep(step) && step.account === from ? [step.operation] : [])) : []),
        ...(now.check?.read.account === from ? [now.check.read.operation] : []),
        ...Object.values(now.settings ?? {}).flatMap((s) => (s.from?.account === from ? [s.from.operation] : [])),
        ...tiles.flatMap(({ before }) => itemCalls(before).filter((c) => c.account === from).map((c) => c.operation)),
      ]);
      const catalog = catalogFrom(accounts, operations);
      const ready = readsOnly(moved, catalog, (id) => listed(id) !== undefined);
      moved.on = ready || now.on;
      const [first, ...more] = [...used].filter((operation) => !catalog.operation(to, operation));
      const lacks = first === undefined ? undefined : [first, ...more] as [string, ...string[]];
      if (lacks) throw new Plain(`The account ${to} does not offer ${lacks.join(", ")}, which the task reads.`, "refused", { code: "account lacks operations", operations: lacks });
      const all = moved.accounts.every((id) => listed(id) !== undefined);
      const wrong = all ? stepsAgainst(moved, catalog) : undefined;
      if (wrong) throw new Invalid(`This task cannot be saved. ${wrong}`, { code: "task invalid", detail: wrong });
      for (const { id, tile } of tiles) {
        const misfit = tileAgainst(tile, moved, all ? catalog : undefined);
        if (misfit) throw new Invalid(`Widget ${id} would no longer fit the task: ${misfit}`, { code: "widget would not fit", tile: id });
      }
      accepted(moved, now, flows);
      if (schedule.running(now.name)) throw new Plain(`The task ${JSON.stringify(now.name)} is running: reconnect it when its run has ended.`, "refused", { code: "task running", task: now.name });
      const done = inOne(db, () => {
        for (const { id, tile, before } of tiles) if (canonical(tile) !== canonical(before)) boards.editTile(id, tile);
        forgetCheck(db, now.name);
        forgetItems(now.name);
        return change.edit(moved);
      });
      if (ready) schedule.runByHand(tasks.get(now.name)!).catch(() => {});
      return done;
    },
    async "task.off"({ name }: { name: string }) {
      return { name: change.off(known(name)).name };
    },
    async "task.remove"({ name }: { name: string }) {
      return { name: change.remove(known(name)).name };
    },
    async "task.run"({ name, model, effort, started, quiet }: { name: string; started?: boolean; quiet?: boolean } & ModelChoice) {
      const task = known(name);
      if (task.kind === "fixed run" && (model !== undefined || effort !== undefined)) {
        throw new Plain(`The task ${JSON.stringify(task.name)} is a fixed run: it starts no harness, so it takes no model or effort.`);
      }
      if (!started) return ended(task.name, await schedule.runByHand(task, { model, effort }, undefined, true, { quiet }));
      return new Promise<{ run: number }>((answer, refuse) => {
        schedule.runByHand(task, { model, effort }, undefined, true, { quiet, begun: (run) => answer({ run }) }).catch(refuse);
      });
    },
    async "task.pin"({ name, pin }: { name: string; pin: Parameters<typeof assistantIn>[0] | null }) {
      const task = known(name);
      if (!usesAI(task)) throw new Plain(`The task ${JSON.stringify(task.name)} is a fixed run: it starts no assistant, so it has none to pin.`);
      const a = pin === null ? null : await fitting(pin);
      known(task.name);
      tasks.setPin(task.name, a);
      schedule.changed();
      return { name: task.name, pin: a && assistantOut(a) };
    },
    async "default.get"() {
      return defaultOut();
    },
    async "default.set"({ harness, cannotRun = "wait", switchTo }: { harness: Harness; cannotRun?: CannotRun; switchTo?: Harness }) {
      if (cannotRun === "switch" && !switchTo) throw new Invalid("Name the harness to switch to (switchTo).");
      if (cannotRun === "wait" && switchTo) throw new Invalid('A harness to switch to is named only with "cannotRun": "switch".');
      if (switchTo === harness) throw new Invalid("The harness to switch to must be another one than the default.");
      defaults.set({ harness, cannotRun, switchTo: switchTo ?? null }, clock.now());
      schedule.changed();
      return defaultOut();
    },
    async "harness.choose"(given: Parameters<typeof assistantIn>[0]) {
      const a = await fitting(given);
      defaults.choose(a, clock.now());
      schedule.changed();
      return assistantOut(a);
    },
    async "models.list"({ harness }: { harness: Harness }) {
      const { binding: _, ...list } = await models.list(harness);
      return list;
    },
    async "proposal.list"() {
      return { proposals: proposals.list().map((p) => ({ ...p, tile: p.tile ?? null, options: p.options ?? null, widget: p.widget ?? null, suggestion: p.suggestion ?? null, changedFields: changedFields(p), flows: p.task ? flowsOf(p.task) : null, settings: p.settings ?? null })) };
    },
    async "proposal.run"({ id, flows }: { id: number; flows?: Flow[] }) {
      const p = proposal(id, "run");
      if (!p.task) throw new Plain(`Task proposal ${p.id} ${p.change === "settings" ? "changes the settings of" : p.change === "off" ? "turns" : "removes"} the task ${JSON.stringify(p.name)}${p.change === "off" ? " off" : ""}: there is nothing to run.`);
      accepted(p.task, p.change === "change" ? tasks.get(p.name) : undefined, flows);
      const name = proposalName(p.id);
      const end = ended(name, await schedule.runByHand({ ...p.task, name }));
      const result = results.get(name);
      const accounts = p.tile || p.options ? await accountsNow() : undefined;
      const had = p.widget === undefined ? undefined : boards.tiles().find((t) => t.id === p.widget);
      const draw = (tile: ProposedTile) => drawTile(had ? keptHidden(proposedTile(tile, p.task!.name), had) : proposedTile(tile, p.task!.name), accounts, { task: { ...p.task!, name }, name });
      return { ...end, result: end.resultSet && result?.run === end.run ? result : null, tile: p.tile ? draw(p.tile) : null, options: p.options ? p.options.map((o) => draw(o.tile)) : null };
    },
    async "proposal.yes"({ id, flows, canvases, option }: { id: number; flows?: Flow[]; canvases?: number[]; option?: number }) {
      const p = proposal(id, "yes");
      answered.add(p.id);
      try {
        return await yes(p, flows, canvases, option);
      } finally {
        answered.delete(p.id);
      }
    },
    async "proposal.no"({ id }: { id: number }) {
      settle(proposal(id, "no"));
      return { id };
    },
    async "source-proposal.list"() {
      const catalogue = sourceProposals.waiting().length ? await catalogueOrNot() : undefined;
      return { proposals: sourceProposals.waiting().map((p) => sourceProposalOut(p, catalogue)) };
    },
    async "source-proposal.added"({ id }: { id: number }) {
      const known = sourceProposals.get(id);
      if (known?.written) {
        const have = async (file: string) => (await connection.request("POST", "/packages/shared", { file })).have as string;
        return sourceProposalOut(await sourceProposals.addedWritten(id, have), undefined);
      }
      const catalogue = known?.state === "waiting" ? (await catalogueNow()).sources : await catalogueOrNot();
      return sourceProposalOut(sourceProposals.added(id, catalogue ?? []), catalogue);
    },
    async "source-proposal.file"({ id }: { id: number }) {
      const file = sourceProposals.get(id) ? sourceProposals.fileOf(id) : undefined;
      if (!sourceProposals.get(id)) throw new NotFound(`There is no source proposal ${id}.`);
      if (!file) throw new Plain(`Source proposal ${id} is a source from the list: it has no file.`, "refused");
      return { file };
    },
    async "source-proposal.no"({ id }: { id: number }) {
      return sourceProposalOut(sourceProposals.declined(id), await catalogueOrNot());
    },
    async "result.get"({ task: name }: { task: string }) {
      const task = known(name);
      const result = results.get(task.name);
      if (!result) throw new NotFound(`The task ${JSON.stringify(task.name)} has no result yet.`);
      return result;
    },
    async "notes.get"({ task: name }: { task: string }) {
      const task = known(name);
      const text = notes.get(task.name);
      if (!text) throw new NotFound(`The task ${JSON.stringify(task.name)} has no notes yet.`);
      return { task: task.name, text };
    },
    async "run.list"({ task, before, limit }: { task?: string; before?: number; limit: number }) {
      return runsLog.page({ task, before, limit });
    },
    async "run.get"({ id }: { id: number }) {
      const run = aRun(id);
      const result = run.resultSet ? results.get(run.task) : undefined;
      return { run, lines: formatRun(run).split("\n"), result: result?.run === run.id ? result : null };
    },
    async "run.cancel"({ id }: { id: number }) {
      const run = aRun(id);
      const end = cancelRun(runs, run.id);
      if (!end) throw new Plain(`Run ${run.id} has ended already: ${run.outcome ? outcomeLine(run.outcome) : "it was going on in an engine that stopped"}.`);
      return { run: run.id, outcome: (await end).outcome };
    },
    async queue() {
      const state = queue.state();
      const waiting = new Set(HARNESSES.flatMap((h) => state[h].waiting));
      const harnessOfRun = new Map(HARNESSES.flatMap((h) => [...state[h].has, ...state[h].waiting].map((id) => [id, h] as const)));
      const open = new Map(runsLog.open().map((r) => [r.id, r]));
      const entry = (run: Run) => ({ run: run.id, task: run.task, kind: run.kind, harness: harnessOfRun.get(run.id) ?? null, startedAt: run.startedAt, queuedAt: run.queuedAt });
      return {
        running: [...open.values()].filter((r) => !waiting.has(r.id)).map(entry),
        waiting: HARNESSES.flatMap((h) => state[h].waiting.flatMap((id) => (open.has(id) ? [entry(open.get(id)!)] : []))),
      };
    },
    async "sign-in.status"() {
      return {
        signIns: HARNESSES.map((harness) => {
          const kept = signIns.get(harness);
          const time = (iso: string | undefined) => (iso === undefined || Number.isNaN(Date.parse(iso)) ? null : Date.parse(iso));
          if (!kept) return { harness, state: "none", kind: null, provider: null, goodUntil: null, renewedAt: null, refusedAt: null };
          const key = isKey(harness, kept);
          return {
            harness,
            state: kept.refused ? "refused" : "present",
            kind: key ? "key" : "subscription",
            provider: providerIdOf(harness, kept),
            goodUntil: key ? null : goodUntil(harness, kept),
            renewedAt: time(kept.renewed),
            refusedAt: time(kept.refused),
          };
        }),
      };
    },
    async "sign-in.take"({ harness, signIn }: { harness: Harness; signIn: unknown }) {
      takeIn(harness, signIn);
      const kept = signIns.get(harness)!;
      return { harness, kind: isKey(harness, kept) ? "key" : "subscription", provider: providerIdOf(harness, kept) };
    },
    async "sign-in.list"() {
      return { signIns: signInVm.list() };
    },
    async "sign-in.start"({ harness }: { harness: "claude code" | "codex" | "opencode" }) {
      return signInVm.start(harness);
    },
    async "sign-in.answer"({ harness, code }: { harness: "claude code" | "codex" | "opencode"; code: string }) {
      return signInVm.answer(harness, code);
    },
    async "sign-in.cancel"({ harness }: { harness: "claude code" | "codex" | "opencode" }) {
      return signInVm.cancel(harness);
    },
    async "sign-in.remove"({ harness }: { harness: Harness }) {
      const kept = signIns.get(harness);
      if (!kept) throw new NotFound(`${harnessName(harness)} has no sign-in to remove.`, { code: "harness sign-in none", harness });
      if (!isKey(harness, kept)) throw new Plain(`${harnessName(harness)}'s sign-in is a subscription, which the engine refreshes: take in another in its place.`, "refused", { code: "harness sign-in refreshed", harness });
      signIns.remove(harness);
      models.forget(harness);
      harnessLimits.forget(harness);
      lookAgain();
      return { harness };
    },
    async "settings.get"() {
      return {
        settings: HARNESSES.map((harness) => {
          const given = settings.get(harness);
          if (!given) return { harness, settings: null, model: null, shielding: [] };
          const { model, shielding } = laid(harness, given);
          return { harness, settings: masked(harness, given), model: model ?? null, shielding };
        }),
      };
    },
    async "settings.take"({ harness, settings: given }: { harness: Harness; settings: unknown }) {
      const { shielding, model } = settings.take(harness, given);
      models.forget(harness);
      lookAgain();
      schedule.changed();
      return { harness, model: model ?? null, shielding };
    },
    async "conversation.start"({ title }: { title?: string }) {
      const d = defaults.get();
      if (!d) throw new Plain("Choose your assistant in Settings first.", "refused", { code: "no assistant" });
      return { conversation: conversationOf(talks.start(d.harness, title ?? null, clock.now())) };
    },
    async "conversation.list"() {
      return { conversations: talks.list().map(conversationOf) };
    },
    async "conversation.get"({ id }: { id: number }) {
      const c = aConversation(id);
      return { conversation: conversationOf(c), messages: await messagesOf(c) };
    },
    async "conversation.send"({ id, text, canvas, look, widgets, narrow, lang, timeZone }: { id: number; text: string; canvas?: number; look?: "glass" | "paper"; widgets?: Array<{ tile: number; width?: number; height?: number; written?: string[] }>; narrow?: boolean; lang?: string; timeZone?: string }) {
      const c = aConversation(id);
      if (canvas !== undefined) boards.get(canvas);
      const oneWaits = () => new Plain(`A message waits in conversation ${c.id} already: take it back to send another.`, "refused", { code: "message waiting" });
      if (talks.waiting(c.id)) throw oneWaits();
      const asked = widgets?.length ? await askingOf(widgets, { canvas, look: look ?? "glass", narrow: narrow === true, lang, timeZone }) : undefined;
      const now = aConversation(id);
      if (talks.waiting(now.id)) throw oneWaits();
      if (answering(now) === null && !holding) return turnOf(now, text, { canvas, look, timeZone: timeZone && isTimeZone(timeZone) ? timeZone : undefined, asked });
      talks.wait(now.id, { text, sentAt: clock.now(), canvas: canvas ?? null, look: look ?? null, asked: asked ?? null }, clock.now());
      return { conversation: now.id, waiting: true as const };
    },
    async "conversation.picture"({ message, index }: { message: number; index: number }) {
      const w = talks.widget(message, index);
      if (!w?.picture) throw new NotFound(`Message ${message} has no picture of a widget at ${index}.`);
      return { picture: w.picture, width: w.width!, height: w.height! };
    },
    async "conversation.cancel"({ id }: { id: number }) {
      const c = aConversation(id);
      const run = answering(c);
      const end = run === null ? undefined : cancelRun(runs, run);
      if (!end) throw new Plain(`Conversation ${c.id} is not answering a message now.`, "refused", { code: "conversation idle" });
      return { run: run!, outcome: (await end).outcome };
    },
    async "conversation.take-back"({ id }: { id: number }) {
      const c = aConversation(id);
      const w = talks.waiting(c.id);
      if (!w) throw new Plain(`No message waits in conversation ${c.id}.`, "refused", { code: "nothing waiting" });
      talks.settled(c.id, clock.now());
      return { conversation: c.id, text: w.text, widgets: ((w.asked as Asking | null)?.widgets ?? []).map((a) => a.tile) };
    },
    async "conversation.delete"({ id }: { id: number }) {
      const c = aConversation(id);
      if (answering(c) !== null) throw new Plain(`Conversation ${c.id} is answering a message: delete it when its answer has come, or cancel it first.`, "refused", { code: "conversation busy" });
      talks.remove(c.id);
      proposals.forget(conversationName(c.id));
      memory.forgetConversation(c.id);
      return { id: c.id };
    },
    async "canvas.list"() {
      return { canvases: boards.list() };
    },
    async "canvas.get"({ id }: { id: number }) {
      const canvas = boards.get(id);
      const accounts = await accountsNow();
      return { canvas, placements: boards.placements(canvas.id).map((p) => ({ ...placementOut(p), tile: drawTile(boards.tile(p.tile), accounts) })) };
    },
    async "canvas.add"({ name, wall, text, purpose, greeting }: { name: string; wall?: WallGiven; text?: string; purpose?: Purpose; greeting?: boolean }) {
      return { canvas: boards.add(name, wall ? await wallIn(wall) : DEFAULT_WALL, text ?? DEFAULT_TEXT, purpose ?? null, { greeting: greeting !== false }) };
    },
    async "canvas.rename"({ id, name }: { id: number; name: string }) {
      return { canvas: boards.rename(id, name) };
    },
    async "canvas.move"({ id, position }: { id: number; position: number }) {
      return { canvas: boards.move(id, position) };
    },
    async "canvas.style"({ id, wall, text }: { id: number; wall?: WallGiven; text?: string }) {
      boards.get(id);
      return { canvas: boards.style(id, { wall: wall && (await wallIn(wall)), text }) };
    },
    async "wall.get"({ id }: { id: number }) {
      const kept = boards.photo(id);
      if (!kept) throw new NotFound(`No canvas shows an own photo ${id}.`);
      return { type: "image/jpeg", photo: kept.photo.toString("base64"), width: kept.width, height: kept.height };
    },
    async "city.get"() {
      return { city: city.get() };
    },
    async "city.set"({ city: given }: { city: string | null }) {
      return { city: city.set(given) };
    },
    async "zone.get"() {
      return { zone: zones.get() };
    },
    async "zone.set"({ zone, ifUnset }: { zone: string; ifUnset?: true }) {
      return { zone: zones.set(zone, ifUnset === true) };
    },
    async "instructions.get"() {
      return { ...memory.instructions(), uses: memory.uses() };
    },
    async "instructions.set"({ text, base }: { text: string; base: string }) {
      return memory.setInstructions(text, base);
    },
    async "memory.uses"(given: Parameters<Memory["setUses"]>[0]) {
      return { uses: memory.setUses(given) };
    },
    async "memory.list"() {
      const names = namesOf(await accountsNow());
      const waiting = memory.waiting().map((p) => ({
        id: p.id, kind: p.kind, at: p.at!, why: p.why!, conversation: { id: p.conversation, title: talks.get(p.conversation)?.title ?? null }, stale: memory.stale(p),
        lines: p.kind === "instructions" ? lineChange(p.base!, p.text!) : null, changes: p.kind === "memory" ? changesOut(p, names) : null,
      }));
      return { facts: memory.facts().map((f) => factOut(f, names)), waiting, uses: memory.uses(), most: FACTS_MOST };
    },
    async "memory.add"({ text, scope }: { text: string; scope: Scope }) {
      const names = await listedScope(scope);
      return { fact: factOut(memory.add(text, scope), names) };
    },
    async "memory.edit"({ id, ...given }: { id: number; text?: string; scope?: Scope; pinned?: boolean }) {
      const names = given.scope ? await listedScope(given.scope) : namesOf(await accountsNow());
      return { fact: factOut(memory.edit(id, given), names) };
    },
    async "memory.remove"({ id }: { id: number }) {
      memory.remove(id);
      return { id };
    },
    async "memory.clear"() {
      memory.clear();
      return {};
    },
    async "memory.export"() {
      const names = namesOf(await accountsNow());
      return { file: memory.exportFile((account) => names.get(account) ?? null) };
    },
    async "memory.accept"({ id }: { id: number }) {
      memory.accept(id);
      return { id };
    },
    async "memory.decline"({ id }: { id: number }) {
      memory.decline(id);
      return { id };
    },
    async "memory.undo"({ id }: { id: number }) {
      memory.undo(id);
      return { id };
    },
    async "canvas.remove"({ id, dryRun }: { id: number; dryRun?: boolean }) {
      if (dryRun) return { id, ...wouldLeave(boards.placements(boards.get(id).id)) };
      const tiles = boards.placements(boards.get(id).id).map((p) => boards.tile(p.tile));
      return leftOn(id, tiles, boards.remove(id).thrownAway);
    },
    async "canvas.clear"({ id, dryRun }: { id: number; dryRun?: boolean }) {
      if (dryRun) return { id, ...wouldLeave(boards.placements(boards.get(id).id)) };
      const tiles = boards.placements(boards.get(id).id).map((p) => boards.tile(p.tile));
      return leftOn(id, tiles, boards.clear(id).thrownAway);
    },
    async "canvas.export"({ id }: { id: number }) {
      const canvas = boards.get(id);
      const accounts = await accountsNow();
      const sourceOf = (account: string) => {
        const a = accounts?.find((x) => x?.id === account);
        return typeof a?.source === "string" ? a.source : sources.of(account);
      };
      const made = canvasFile({
        canvas, placements: boards.placements(id), tile: boards.tile, task: (name) => tasks.get(name), sourceOf,
        ...("own" in canvas.wall ? { photo: boards.photo(canvas.wall.own)!.photo } : {}),
      });
      if (Buffer.byteLength(JSON.stringify(made.file)) > MOST_BYTES) throw tooLarge();
      return made;
    },
    async "canvas.import"({ file, flows }: { file: unknown; flows?: Flow[] }) {
      const read = readCanvasFile(file, clock.now());
      const wall: WallIn = "own" in read.canvas.wall ? { upload: await wallPhoto(read.canvas.wall.own) } : read.canvas.wall;
      const { accounts, operations } = await listsNow();
      const listed: any[] = Array.isArray(accounts) ? accounts : [];
      const catalog = catalogFrom(accounts, operations);
      const usable = (a: any) => !a.session || ["signed-in", "challenge"].includes(a.session.state);
      const doneOn = new Map<string, Set<string>>();
      const does = (slot: string, operation: string) => doneOn.set(slot, (doneOn.get(slot) ?? new Set()).add(operation));
      for (const t of read.tasks) {
        if ("steps" in t.what) for (const step of t.what.steps) if (!isListStep(step)) does(step.account, step.operation);
        if (t.check) does(t.check.read.account, t.check.read.operation);
      }
      for (const w of read.widgets) for (const call of itemCalls(w.tile)) does(call.account, call.operation);
      const bound = new Map<string, string>();
      const missing = new Map<string, string>();
      for (const [slot, { source }] of Object.entries(read.slots)) {
        const fit = listed.filter((a) => a?.source === source && usable(a) && [...(doneOn.get(slot) ?? [])].every((op) => catalog.operation(a.id, op)));
        if (fit.length === 1) bound.set(slot, fit[0].id);
        else missing.set(slot, randomUUID());
      }
      const idOf = (slot: string) => bound.get(slot) ?? missing.get(slot)!;
      const here = (id: string) => listed.some((a) => a?.id === id);
      const taken = new Set(tasks.list().map((t) => t.name));
      const made = read.tasks.map((t) => {
        let name = t.name.slice(0, 95);
        for (let n = 2; taken.has(name); n++) name = `${t.name.slice(0, 95)} ${n}`;
        taken.add(name);
        const swap = (slot: string) => idOf(slot);
        const task = {
          ...t, name,
          accounts: [...new Set(t.accounts.map(swap))],
          what: "steps" in t.what ? { ...t.what, steps: t.what.steps.map((step) => (isListStep(step) ? step : { ...step, account: swap(step.account) })) } : t.what,
          ...(t.check ? { check: { ...t.check, read: { ...t.check.read, account: swap(t.check.read.account) } } } : {}),
        } as Task;
        const all = t.accounts.every((slot) => bound.has(slot));
        if (all) {
          const wrong = stepsAgainst(task, catalog);
          if (wrong) throw new Invalid(`This canvas file does not fit this home: ${wrong}`, { code: "canvas file does not fit", detail: wrong });
        }
        return { task: { ...task, on: all && readsOnly(task, catalog, here) }, needs: [...new Set(t.accounts.filter((slot) => !bound.has(slot)).map((slot) => read.slots[slot]!.source))] };
      });
      const tiles = read.widgets.map((w) => {
        const its = w.task === null ? undefined : made[w.task]!.task;
        const tile: Tile = onAccounts({ ...w.tile, task: its?.name ?? null }, idOf);
        const wrong = tileAgainst(tile, its, its && its.accounts.every(here) ? catalog : undefined);
        if (wrong) {
          const title = w.tile.label?.trim() || undefined;
          throw new Invalid(`This canvas file does not fit this home: ${title ? JSON.stringify(title) : `widget ${w.id}`}: ${wrong}`, { code: "canvas file does not fit", detail: wrong, ...(title ? { widget: title } : {}) });
        }
        return { w, tile };
      });
      const flowsHere = made.flatMap(({ task }) => flowsOf(task).filter((f) => here(f.from.account) && here(f.to.account)));
      if (flowsHere.length && !(flows && sameFlows(flows, flowsHere))) {
        throw new Plain("This canvas file's widgets take what they read on one account to another: it is imported only with these flows accepted.", "refused", { code: "flows not accepted", flows: flowsHere as unknown as Array<Record<string, unknown>> });
      }
      const canvas = inOne(db, () => {
        const canvas = boards.add(read.canvas.name, wall, read.canvas.text, read.canvas.purpose, { greeting: false });
        sources.seen([...missing].map(([slot, id]) => ({ id, source: read.slots[slot]!.source })));
        for (const { task } of made) change.add(task);
        const placed = new Map<number, number>();
        for (const { w, tile } of [...tiles].sort((a, b) => Number(a.tile.kind === "text") - Number(b.tile.kind === "text"))) {
          const own = tile.kind === "text" ? retarget(tile, (id) => placed.get(id)!) : tile;
          const kept = boards.addTile(own, null);
          placed.set(w.id, boards.addPlacements(kept.id, [canvas.id], w.look, w.places)[0]!.id);
        }
        return boards.get(canvas.id);
      });
      for (const { task } of made) if (task.on) schedule.runByHand({ ...tasks.get(task.name)!, check: undefined } as Task).catch(() => {});
      return { canvas, tasks: made.map(({ task, needs }) => ({ name: task.name, on: task.on, needs })) };
    },
    async "tile.list"() {
      return { tiles: boards.tiles().map((t) => ({ ...tileOut(t), origin: originOut(t), canvases: boards.placementsOf(t.id).map((p) => p.canvas), ...(customised(t) ? { customised: true } : {}) })) };
    },
    async "library.list"() {
      const accounts = await accountsNow();
      return {
        tiles: boards.tiles().filter((t) => t.kind !== "text" || t.task !== null).map((t) => {
          const task = t.task === null ? undefined : tasks.get(t.task);
          return {
            id: t.id, origin: originOut(t), madeAt: t.madeAt, leftAt: t.leftAt,
            canvases: boards.placementsOf(t.id).map((p) => p.canvas),
            tile: drawTile(t, accounts),
            label: task?.name ?? t.label ?? "text",
            task: task ? { name: task.name, kind: task.kind, when: task.when, on: task.on, ai: usesAI(task) } : null,
          };
        }),
      };
    },
    async "tile.add"({ tile }: { tile: unknown }) {
      const kept = boards.addTile(fromItsCanvas(await tileFits(parseTile(tile)), undefined));
      offWhenUnseen(kept.task);
      return { tile: tileOut(kept) };
    },
    async "tile.open"({ tile: id, item, limit }: { tile: number; item?: string; limit?: number }) {
      const tile = boards.tile(id);
      const task = tile.task === null ? undefined : tasks.get(tile.task);
      const result = task ? results.get(task.name) : undefined;
      const last = task ? runsLog.last(task.name) : undefined;
      const approval = last && runsLog.get(last.id)?.approvals.some((a) => (a.status === "pending" && a.expiresAt > clock.now()) || a.status === "asking");
      const drawing = { timeZone: timeZoneOf(task), approval: !!approval, ...(task?.settings ? { settings: task.settings } : {}), ...asideOf(tile, task?.name, result) };
      if (item === undefined && limit === undefined) {
        if (task) warmFor(tile, task);
        let catalog: Catalog | undefined;
        try {
          catalog = result ? await catalogOf(connection) : undefined;
        } catch {
        }
        const paging = result ? pagingOf(tile, task, catalog) : undefined;
        if (!paging || !result) return { view: openedView(tile, result, drawing) };
        const shown = rowsAt((result.json as { steps?: Record<string, unknown> } | undefined)?.steps?.[paging.step.id], paging.path);
        const end = (result.json as { ends?: Record<string, unknown> } | undefined)?.ends?.[paging.step.id];
        return { view: openedView(tile, result, { ...drawing, ...keyOf(paging) }, shown), pages: pagesOut(shown, paging.asked, typeof end === "boolean" ? end : undefined, paging.pages) };
      }
      if (item === undefined) {
        const paging = result && tileAgainst(tile, task, undefined) === undefined ? pagingOf(tile, task, await catalogOf(connection)) : undefined;
        if (!paging || !task || !result) throw new Plain(`Tile ${id} opens with no list that reads further.`, "refused", { code: "opens no more" });
        const stalePage = () => schedule.running(task.name) || results.get(task.name)?.run !== result.run || runsLog.last(task.name)?.id !== last?.id;
        if (stalePage()) throw new Plain(`Tile ${id}'s task read its list again meanwhile.`, "refused", { code: "opens no more" });
        const rows = Math.min(limit!, paging.pages.most);
        const step = paging.step as CallStep;
        const read = furtherRead(step, paging.pages.input, rows);
        const prior = opener.kept(id, task.name, PAGES, read);
        const short = prior !== undefined && prior.end === false && rowsAt(prior.output, paging.path) < rows;
        const was = further.get(id)?.run === result.run ? further.get(id) : undefined;
        const got = await opener.read(id, task.name, PAGES, read, { again: short, ...(was?.cursor === undefined ? {} : { cursor: was.cursor }) });
        const { output, at, end } = got;
        const cursor = got.kept ? was?.cursor : got.cursor;
        if (stalePage()) throw new Plain(`Tile ${id}'s task read its list again meanwhile.`, "refused", { code: "opens no more" });
        further.set(id, { run: result.run, limits: [...new Set([rows, ...(was?.limits ?? [])])].sort((a, b) => b - a), ...(cursor === undefined ? {} : { cursor }) });
        const shown = rowsAt(output, paging.path);
        const readFurther = withStep(result, step.id, output);
        return { view: openedView(tile, readFurther, { ...drawing, ...asideOf(tile, task.name, readFurther), ...keyOf(paging) }, rows), at, pages: pagesOut(shown, rows, end, paging.pages) };
      }
      if (limit !== undefined) throw new Plain(`Tile ${id} opens an item or reads its list further, not both at once.`, "refused", { code: "opens no more" });
      const read = tile.detail?.open?.read;
      if (!read || !task) throw new Plain(`Tile ${id} opens no item with a read.`, "refused", { code: "opens no item" });
      const { found, of } = await itemFound(id, tile, task, result, item);
      if (tileAgainst(tile, task, undefined) !== undefined || !listReadOn(tile, task, runsLog.get(result!.run), read.account)) {
        throw new Plain(`Tile ${id} opens an item with a read its task no longer fits.`, "refused", { code: "opens no item" });
      }
      const { output, at } = await opener.read(id, task.name, item, { account: read.account, operation: read.operation, input: openInput(tile, found) ?? {} }, { row: found });
      return { view: openedItem(tile, of, found, output, drawing)!, at };
    },
    async "tile.aside"({ tile: id, item, typed }: { tile: number; item: string; typed?: Record<string, string> }) {
      const tile = boards.tile(id);
      const task = tile.task === null ? undefined : tasks.get(tile.task);
      if (!tile.aside || !task) throw new Plain(`Tile ${id} sets no item aside.`, "refused", { code: "sets no item aside" });
      const typedOff = typedWrong(tile, typed);
      if (typedOff) throw new Plain(typedOff, "refused", { code: "typed wrong" });
      const result = results.get(task.name);
      const { found } = await itemFound(id, tile, task, result, item);
      const act = tile.aside.act;
      if (tileAgainst(tile, task, undefined) !== undefined || !listReadOn(tile, task, runsLog.get(result!.run), act.account)) {
        throw new Plain(`Tile ${id} sets an item aside with an action its task no longer fits.`, "refused", { code: "sets no item aside" });
      }
      const catalog = await catalogOf(connection);
      const listed = catalog.operation(act.account, act.operation) as (ReturnType<Catalog["operation"]> & { on?: string[]; sendsOut?: true }) | undefined;
      if (!listed || listed.effect !== "action") throw new Plain(`The connection engine has no action ${act.operation} for tile ${id}'s account.`, "refused", { code: "sets no item aside" });
      if (!listed.on?.includes(act.account)) throw new Plain(`${listed.title ?? act.operation} is switched off for this account: the person switches it on on the account's page under Sources.`, "refused", { code: "action off" });
      const input = asideInput(tile, found, typed)!;
      const unfit = unfitInput(listed, input);
      if (unfit) throw new Plain(`The item does not fit ${listed.title ?? act.operation}: ${unfit}.`, "refused", { code: "item gone" });
      const back = backOf(tile, found);
      const turn = JSON.stringify([task.name, item]);
      const asking = (asidesAsking.get(turn) ?? Promise.resolve()).then(async () => {
        const asked = await askAside(task, item, back, act.account, act.operation, input, listed.sendsOut === true || typed !== undefined);
        actions.aside(task.name, item, back, asked);
        return asked;
      });
      const settled = asking.then(() => {}, () => {});
      asidesAsking.set(turn, settled);
      void settled.then(() => asidesAsking.get(turn) === settled && asidesAsking.delete(turn));
      const asked = await asking;
      return { action: asked.id, status: asked.status ?? "pending" };
    },
    async "tile.again"({ tile: id, item, text }: { tile: number; item: string; text: string }) {
      const tile = boards.tile(id);
      const task = tile.task === null ? undefined : tasks.get(tile.task);
      const field = inputsIn(tile.detail?.open?.view).find((f) => f.for === "ai");
      const step = task && aiStepOf(task);
      if (!task || !field || !step || tileAgainst(tile, task, undefined) !== undefined) throw new Plain(`Tile ${id} has no field to ask its AI step again.`, "refused", { code: "asks nothing again" });
      const words = typeof text === "string" ? text.trim() : "";
      const most = field.most ?? INPUT_MOST.ai;
      if (words === "" || [...words].length > most || !plainText(words, (field.lines ?? 1) === 1)) throw new Plain(`The words do not fit the field: plain text of 1 to ${most} characters.`, "refused", { code: "typed wrong" });
      const result = results.get(task.name);
      const { found } = await itemFound(id, tile, task, result, item);
      const aiId = idOf(step.list.ai!, found);
      const json = (result?.json ?? {}) as { steps?: Record<string, unknown>; ends?: Record<string, boolean> };
      if (aiId === undefined || !json.steps) throw new Plain(`The item ${item} is no longer in the latest result of tile ${id}.`, "refused", { code: "item gone" });
      const end = await schedule.runByHand(task, undefined, { run: result!.run, steps: json.steps, ...(json.ends ? { ends: json.ends } : {}), id: aiId, ask: words });
      const after = results.get(task.name);
      const key = after && keyedItems(tile, after).has(item) ? item : null;
      return { ...ended(task.name, end), item: key };
    },
    async "tile.edit"({ id, tile }: { id: number; tile: unknown }) {
      boards.tile(id);
      return { tile: tileOut(editShown(id, fromItsCanvas(await tileFits(parseTile(tile)), id))) };
    },
    async "tile.remove"({ id }: { id: number }) {
      const tile = boards.tile(id);
      const task = tile.task === null ? undefined : tasks.get(tile.task);
      const goes = task && boards.tilesOf(task.name).every((t) => t.id === id) ? task : undefined;
      if (goes && schedule.running(goes.name)) throw new Plain(`The task ${JSON.stringify(goes.name)} is running: throw its tile away when its run has ended.`, "refused", { code: "task running", task: goes.name });
      const canvases = boards.removeTile(id);
      if (goes) change.remove(goes);
      return { id, canvases, taskOff: goes ? null : offWhenUnseen(tile.task), taskRemoved: goes?.name ?? null };
    },
    async "placement.add"({ tile, canvases, look, places }: { tile: number; canvases: number[]; look?: string; places?: Places }) {
      const { task } = boards.tile(tile);
      const wasSeen = task !== null && seen(task);
      const placed = boards.addPlacements(tile, canvases, look ?? DEFAULT_LOOK, places);
      return { placements: placed.map(placementOut), taskOn: onWhenSeen(task, wasSeen) };
    },
    async "placement.place"({ id, form, x, y, w, h }: { id: number; form: Form; x: number; y: number; w: number; h: number }) {
      const { canvas } = boards.placement(id);
      return { canvas, form, layout: boards.arrange(id, form, { x, y, w, h }) };
    },
    async "canvas.tidy"({ id, form }: { id: number; form: Form }) {
      return { canvas: id, form, layout: boards.tidy(id, form) };
    },
    async "placement.style"({ id, look }: { id: number; look: string }) {
      return { placement: placementOut(boards.restyle(id, look)) };
    },
    async "placement.remove"({ id, dryRun }: { id: number; dryRun?: boolean }) {
      if (dryRun) {
        const { tasksOff, thrownAway } = wouldLeave([boards.placement(id)]);
        return { id, taskOff: tasksOff[0] ?? null, thrownAway: thrownAway.length > 0 };
      }
      const { task } = boards.tile(boards.placement(id).tile);
      const { thrownAway } = boards.takeAway(id);
      return { id, taskOff: offWhenUnseen(task), thrownAway };
    },
    async "widget.check"({ widget }: { widget: unknown }) {
      const file = parseWidget(widget, clock.now());
      return checkAgainst(file, await checkLists(), clock.now());
    },
    async "gallery.take"({ index }: { index: { serial: number; widgets: unknown[] } }) {
      return gallery.take(index);
    },
    async "gallery.checks"() {
      return gallery.checks();
    },
    async "widget.make"({ widget, canvases, attempt, timeZone, replaces, ...given }: { widget: unknown; canvases: number[]; attempt?: string; replaces?: number } & Omit<Making, "timeZone"> & { timeZone?: string }) {
      const making: Making = { ...given, timeZone: timeZone ?? zones.now() };
      const madeBy = () => {
        const row = attempt === undefined ? undefined : db.prepare("select answer from attempts where key = ?").get(attempt) as { answer: string } | undefined;
        return row && JSON.parse(row.answer);
      };
      const before = madeBy();
      if (before) return before;
      const answerOf = ({ done, kept, placed }: Added) =>
        ({ name: done.name, next: done.next, tile: kept.id, placements: placed.map(placementOut) });
      try {
        const file = parseWidget(widget, clock.now());
        const lists = await listsNow();
        const added = listedSources(lists.operations);
        const catalogue = await catalogueOrNot();
        widgetAgainst(file, lists.operations, clock.now(), catalogue?.filter((entry) => added.has(entry.id)));
        const old = replaces === undefined ? undefined : boards.tile(replaces);
        const keep = (made: Added) => {
          if (attempt !== undefined) db.prepare("insert into attempts (key, answer) values (?, ?)").run(attempt, JSON.stringify(answerOf(made)));
        };
        return answerOf(await makeFrom(file, making, { lists, catalogue, old, canvases, added: keep }));
      } catch (error) {
        const made = madeBy();
        if (made) return made;
        throw error;
      }
    },
    async "name.get"() {
      return { name: names.get() };
    },
    async "name.set"({ name }: { name: string | null }) {
      return { name: names.set(name) };
    },
    async "key.get"() {
      return { ...connection.ownKey(), protocol: PROTOCOL };
    },
    async "runs.hold"({ on }: { on: boolean }) {
      const was = holding;
      holding = on;
      if (was && !on) {
        schedule.changed();
        for (const c of talks.list()) startWaiting(c.id);
        continueAll();
      }
      const awaiting = actions.awaitingApproval();
      return { running: [...going.keys()].filter((run) => !awaiting.has(run)).length };
    },
  };

  const streams: Streams = {
    async events({ after }: { after?: number }, send, closed) {
      return { at: events.follow(after, send, closed) };
    },
  };

  function takeIn(harness: Harness, signIn: unknown): void {
    signIns.take(harness, signIn);
    refresher.taken(harness);
    models.forget(harness);
    harnessLimits.forget(harness);
    lookAgain();
    schedule.changed();
  }

  const server = await serveCommands(homePaths(home).socket, { commands, streams }, log);
  removeRunLeftovers(home);
  for (const c of talks.list()) if (existsSync(conversationFolder(home, c.id))) freshScratch(conversationFolder(home, c.id));
  const stopCleaning = keepClean(db, clock, log);
  schedule.start();
  lookAgain = defaults.look;
  defaults.look();
  refresher.start();
  actions.start();
  for (const c of talks.list()) startWaiting(c.id);
  continueAll();
  let stopped: Promise<void> | undefined;
  return {
    stop: () =>
      (stopped ??= (async () => {
        ending = true;
        await signInVm.stop();
        schedule.stop();
        stopCleaning();
        lookAgain = () => {};
        defaults.stop();
        await refresher.stop();
        actions.stop();
        gallery.stop();
        await server.close();
        await opener.close();
        db.close();
      })()),
  };
}
