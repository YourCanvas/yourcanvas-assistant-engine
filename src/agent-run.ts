import { createHmac } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { inputDigest, type Actions, type AskedAction } from "./actions.ts";
import type { Woken } from "./check.ts";
import type { Clock } from "./clock.ts";
import { taskZone } from "./person-zone.ts";
import { engineRefused, Refused, type ConnectionEngine, type RunToken } from "./connection-engine.ts";
import { freshScratch, SESSION, type Part } from "./conversations.ts";
import { openSession, SESSION_SEALED, sealSession } from "./at-rest.ts";
import { DoesNotOpen } from "@yourcanvas/protocol/sealed";
import { DRIVERS, harnessFolder, harnessName, providerIdOf, providerOf, UNKNOWN_TOOL, type Harness, type ModelChoice, type StreamPart } from "./driver.ts";
import type { ProviderId } from "./providers/provider.ts";
import { CLEAN_TOOLS, ENGINE_TOOL_NAMES, engineTools, type SourceTools, type TaskTools, type TextTools } from "./engine-tools.ts";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import { Cancelled, Ends, stoppedAtLimit } from "./errors.ts";
import { addressOf, startFilter } from "./filter.ts";
import { startForwarder, TOOL_PATHS, type ForwarderTools } from "./forwarder.ts";
import { homePaths } from "./home.ts";
import { LimitWait, type Limits } from "./limits.ts";
import type { Listed, UsedOperation } from "./log.ts";
import type { Notes } from "./notes.ts";
import { agentPrompt, conversationPrompt, type AddedSource, type PromptAccount, type SeenCanvas } from "./prompt.ts";
import type { AskedWidget } from "./conversations.ts";
import { cutOff as engineCutOff, revoke } from "./reads.ts";
import type { Results } from "./results.ts";
import { inUse, modelSetting, type SettingsStore } from "./settings.ts";
import type { ModelAddressGuard } from "./model-address.ts";
import { isKey, type SignIns } from "./sign-ins.ts";
import { guest, vmSockets, type AgentVmExit, type StartedAgentVm, type Starter } from "./starter.ts";
import { withEngineKeys, type SeenToolCall } from "./tool-calls.ts";
import type { RunRole } from "./roles.ts";
import type { Task } from "@yourcanvas/protocol/widget/tasks";
import { hashOf, memoryTools, ownInstructions, type Memory, type MemoryTools, type Slice, type Told } from "./memory.ts";
import { MEMORY_SLICE, reads } from "@yourcanvas/protocol/memory";
import { vendorToolsAllowed } from "./vendor-tools.ts";
import { runCertificates } from "./throwaway-ca.ts";

export interface AgentVm {
  starter: Starter;
  image: string;
  fetch?: (harness: Harness) => Promise<void>;
}

interface AgentRunParts {
  home: string;
  clock: Clock;
  signIns: SignIns;
  settings: SettingsStore;
  vendors: Record<ProviderId, string>;
  guard: ModelAddressGuard;
  connection: ConnectionEngine;
  connectionEngine: string;
  agentVm: AgentVm;
  notes: Notes;
  results: Results;
  tasks: TaskTools;
  sources: SourceTools & { untold(task: string): Promise<{ sources: AddedSource[]; told(): void }> };
  texts(canvas: number | undefined): TextTools;
  seen(canvas: number | undefined): SeenCanvas | undefined;
  limits: Limits;
  name: () => string | null;
  city: () => string | null;
  zone: () => string;
  memory: Memory;
  operatorLog: (line: string) => void;
  key?: Buffer;
}

interface AgentRunLog {
  asked(addresses: Listed[]): void;
  used(operation: UsedOperation): void;
  turns(turns: number): void;
  answered(model: string): void;
  nearly(): void;
  sent(effort: string): void;
  shielded(settings: string[]): void;
  wrote(what: "notes" | "result"): void;
  actions: {
    open(account: string, operation: string, inputDigest: string): ReturnType<Actions["open"]>;
    key(ask: { account: string; operation: string; inputDigest: string }): string;
    asking(ask: { account: string; operation: string; inputDigest: string; token: string }): string;
    answered: Actions["answered"];
    unasked: Actions["unasked"];
  };
}

export interface ConversationTurn {
  id: number;
  byPerson: boolean;
  told(): Told;
  tell(told: Told): void;
  folder: string;
  session: string | null;
  canvas?: number;
  look?: "glass" | "paper";
  timeZone?: string;
  suggests?: number;
  widgets?(): Promise<AskedWidget[]>;
  part(part: Part): void;
  writing?(text: string): void;
  sessionIs(id: string): void;
  answer(text: string): void;
}

export type AgentRun = (task: Task & { kind: "agent run" }, harness: Harness, run: number, log: AgentRunLog, cancel: AbortSignal, choice: ModelChoice, woken?: Woken, conversation?: ConversationTurn) => Promise<void>;

interface Catalog {
  accounts: PromptAccount[];
  operations: Set<string>;
}

const UNKNOWN = { account: "an account outside the task", operation: "an operation it does not offer", tool: "a tool it does not offer" };

const CONNECTION_ENGINE_TOOLS = new Set(["list_operations", "run_read", "ask_action", "get_action"]);

function usedOperation(call: SeenToolCall, catalog: Catalog): UsedOperation {
  const { account, operation } = call.arguments;
  const known = typeof account === "string" && catalog.accounts.some((a) => a.id === account);
  const answer = call.answer;
  const answered = answer === undefined ? "no answer" : "refused" in answer ? "refused" : undefined;
  if (call.tool !== "run_read" && call.tool !== "ask_action") {
    const tool = CONNECTION_ENGINE_TOOLS.has(call.tool) ? call.tool : UNKNOWN.tool;
    return { operation: tool, ...(known ? { account: String(account) } : {}), outcome: answered ?? "answered" };
  }
  const offered = known && typeof operation === "string" && catalog.operations.has(`${account} ${operation}`);
  const read = answer && "data" in answer ? (answer.data as { outcome?: unknown } | null) : undefined;
  const outcome = answered ?? (call.tool === "ask_action" ? "asked" : read?.outcome === "verified" ? "verified" : "failed");
  return { account: known ? String(account) : UNKNOWN.account, operation: offered ? String(operation) : UNKNOWN.operation, outcome };
}

function askedAction(call: SeenToolCall): AskedAction | undefined {
  if (call.tool !== "ask_action" || !call.answer || "refused" in call.answer) return undefined;
  const { id, account, operation, expiresAt, status } = (call.answer.data ?? {}) as Record<string, unknown>;
  const expiry = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
  if (typeof id !== "string" || typeof account !== "string" || typeof operation !== "string" || Number.isNaN(expiry)) return undefined;
  return { id, account, operation, expiresAt: expiry, inputDigest: inputDigest(call.arguments.input), ...(status === "running" || status === "asking" ? { status } : {}) };
}

const ASKED_ALREADY: Record<string, (id: string) => string> = {
  inflight: () => "This action was asked for already, with the same input, and its answer has not come yet. It is not asked again.",
  asking: (id) => `This action was asked for already, with the same input, and its server waits on the person's answer (action ${id}). It is not asked again: tell the person it is waiting.`,
  pending: (id) => `This action was asked for already, with the same input, and still waits for the person's approval (action ${id}). It is not asked again: tell the person it is waiting.`,
  running: (id) => `This action was asked for already, with the same input, and it is running (action ${id}). It is not asked again.`,
  uncertain: (id) => `This action was asked for already, with the same input, and it may or may not have happened (action ${id}): only the person can settle that. It is not asked again.`,
  done: (id) => `This action was asked for already, with the same input, and it is done (action ${id}). It is not asked again in this run.`,
};

function askOrRefuse(call: { key: string; tool: string; arguments: Record<string, unknown> }, log: AgentRunLog, asks: Map<string, string>, keys: Map<string, string>, token: string): string | undefined {
  if (asks.has(call.key)) return "A call with this id still waits for its answer: give each call an id of its own.";
  const { account, operation, input } = call.arguments;
  if (call.tool !== "ask_action" || typeof account !== "string" || typeof operation !== "string") return undefined;
  const digest = inputDigest(input);
  const open = log.actions.open(account, operation, digest);
  if (open) return ASKED_ALREADY[open.status]?.(open.id) ?? ASKED_ALREADY.pending(open.id);
  keys.set(call.key, log.actions.key({ account, operation, inputDigest: digest }));
  asks.set(call.key, log.actions.asking({ account, operation, inputDigest: digest, token }));
  return undefined;
}

async function catalogOf(parts: AgentRunParts, ids?: string[]): Promise<Catalog> {
  let known: Array<{ id: string; name?: string; source?: string }>;
  let operations: Array<{ source: string; id: string }>;
  try {
    known = await parts.connection.request("GET", "/accounts");
    operations = await parts.connection.request("GET", "/operations");
  } catch (error) {
    if (error instanceof Refused) throw engineRefused(`its list of accounts or operations: ${error.message}`);
    throw error;
  }
  const accounts = (ids ?? known.map((k) => k.id)).map((id) => {
    const a = known.find((k) => k.id === id);
    return a ? { id, name: a.name, source: a.source } : { id };
  });
  return {
    accounts,
    operations: new Set(accounts.flatMap((a) => operations.filter((o) => o.source === a.source).map((o) => `${a.id} ${o.id}`))),
  };
}

interface VmRun {
  run: number;
  harness: Harness;
  choice: ModelChoice;
  turns: number;
  seconds: number;
  log: VmLog;
  cancel: AbortSignal;
  tools?: { task: string; role: RunRole; token?: RunToken; catalog: Catalog; log: AgentRunLog; timeZone: string; otherZone?: string; memory?: MemoryTools };
  personInstructions?: string;
  personName?: string;
  personCity?: string;
  readOutside?(): void;
  conversation?: ConversationTurn;
  asked?: AskedWidget[];
}

function conversationPart(part: Exclude<StreamPart, { kind: "writing" }>, catalog: Catalog): Part {
  if (part.kind === "text") return part;
  if (part.server === undefined) return { kind: "tool call", tool: part.tool };
  if (part.server === "assistant-engine") return { kind: "tool call", tool: ENGINE_TOOL_NAMES.has(part.tool) ? part.tool : UNKNOWN_TOOL, engine: "assistant engine" };
  if (part.server !== "connection-engine") return { kind: "tool call", tool: UNKNOWN_TOOL };
  const tool = CONNECTION_ENGINE_TOOLS.has(part.tool) ? part.tool : UNKNOWN_TOOL;
  const { account, operation } = part.arguments ?? {};
  const known = typeof account === "string" && catalog.accounts.some((a) => a.id === account);
  const offered = known && (tool === "run_read" || tool === "ask_action") && typeof operation === "string" && catalog.operations.has(`${account} ${operation}`);
  return { kind: "tool call", tool, engine: "connection engine", ...(offered ? { operation: String(operation) } : {}), ...(known ? { account: String(account) } : {}) };
}

type VmLog = Pick<AgentRunLog, "asked" | "turns" | "answered" | "shielded" | "nearly" | "sent">;

type QuestionLog = VmLog & { toolsLeft(tools: string[]): void };

export type OneQuestion = (task: Task & { kind: "one question" }, harness: Harness, run: number, log: QuestionLog, prompt: () => Promise<string>, cancel: AbortSignal, choice: ModelChoice) => Promise<string>;

export class ModelRefused extends Ends {
  readonly harness: Harness;
  constructor(harness: Harness, choice: ModelChoice, words: string) {
    super(`${harnessName(harness)} could not use ${chosen(choice)}: ${words}`,
      { kind: "model refused", harness, model: choice.model ?? "", effort: choice.effort ?? null, detail: words });
    this.harness = harness;
  }
}

function memoryPart(slice: Slice, conversation: ConversationTurn | undefined, told: Told): string {
  if (!conversation || conversation.session === null) return slice.block ? `\n${slice.block}\n` : "";
  if (told.memory === slice.hash) return "";
  if (slice.block) return `\n${slice.block.replace("\n\n", "\n\nIt replaces the memory you were given before. ")}\n`;
  return told.memory === undefined ? "" : "\n## What the person keeps in their memory for you\n\nNothing now: forget the facts you were given before.\n";
}

/** A resumed Claude Code or Codex session keeps its first AGENTS.md (measured): changed instructions go in the message. */
function instructionsPart(own: string, conversation: ConversationTurn | undefined, told: Told): string {
  if (!conversation || conversation.session === null || told.instructions === hashOf(own)) return "";
  if (own) return `\n${ownInstructions(own, "rules").replace("## The person's own instructions\n\n", "## The person's own instructions, changed\n\nThey replace the ones you were given before. ")}`;
  return told.instructions === undefined ? "" : "\n## The person's own instructions, changed\n\nThere are none now: follow none of the ones you were given before.\n";
}

const personDigest = (key: Buffer | undefined, conversationId: number, field: "name" | "city", text: string) =>
  key ? createHmac("sha256", key).update(`${conversationId}\0${field}\0${text}`).digest("hex") : hashOf(text);

function personPart(name: string, city: string, conversation: ConversationTurn | undefined, told: Told, key: Buffer | undefined): string {
  if (!conversation || conversation.session === null) return "";
  const lines: string[] = [];
  if (told.name !== personDigest(key, conversation.id, "name", name)) {
    if (name) lines.push(`- The person you work for is now called ${name} (this replaces the name you were given before).`);
    else lines.push("- The person has no name set now (do not use any name you were given before).");
  }
  if (told.city !== personDigest(key, conversation.id, "city", city)) {
    if (city) lines.push(`- The person now wakes up in ${city}: where they live or "here" is there, unless they name another place (this replaces the place you were given before).`);
    else lines.push("- The person has no place set now (do not assume any place you were given before).");
  }
  return lines.length ? `\n## About the person, changed\n\n${lines.join("\n")}\n` : "";
}

const OPENCODE_COMPACTION_CALLS = 1;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,99}$/;

const chosen = ({ model, effort }: ModelChoice) =>
  [model === undefined ? "" : `the model ${JSON.stringify(model)}`, effort === undefined ? "" : `the effort ${JSON.stringify(effort)}`].filter(Boolean).join(" with ");

export function agentRunner(parts: AgentRunParts): { agentRun: AgentRun; oneQuestion: OneQuestion; signedIn: (harness: Harness, choice: ModelChoice) => void } {
  function driverFor(harness: Harness, choice: ModelChoice) {
    const driver = DRIVERS[harness];
    for (const [what, value] of Object.entries(choice)) {
      if (value !== undefined && !NAME.test(value)) throw new Plain(`${JSON.stringify(value)} is no name of ${what === "model" ? "a model" : "an effort"}`);
    }
    if (choice.effort !== undefined && driver.efforts && !driver.efforts.includes(choice.effort)) {
      throw new Ends(`${driver.name} ${driver.version} takes no effort ${JSON.stringify(choice.effort)}; it takes ${driver.efforts.join(", ")}`,
        { kind: "effort misfit", harness, model: choice.model ?? null, effort: choice.effort, efforts: [...driver.efforts] });
    }
    const { signIn, person } = inUse(harness, parts.signIns, parts.settings);
    const wrong = driver.choiceWrong?.(choice, signIn && providerIdOf(harness, signIn));
    if (wrong !== undefined) throw new Ends(wrong, choice.model === undefined ? { kind: "no model" } : { kind: "failed", detail: wrong });
    if (!signIn) throw new Ends(`the engine has no sign-in for ${harnessName(harness)}; take one in with: sign-in take ${harness} <file>`, { kind: "harness not signed in", harness });
    if (isKey(harness, signIn) && driver.signIn.keyNeedsAddress && !person?.model) {
      throw new Ends(`the sign-in of ${harnessName(harness)} is a key for another model address, and its settings name none: set ${modelSetting(harness)} with settings take`, { kind: "sign-in wrong address", harness });
    }
    if (person?.model && !isKey(harness, signIn)) {
      throw new Ends(`the sign-in of ${harnessName(harness)} is a subscription, which goes to its vendor only, and its settings name another model address: take in a key for that address with sign-in take, or take ${modelSetting(harness)} out with settings take`, { kind: "sign-in wrong address", harness });
    }
    return { driver, signIn, person };
  }

  async function inAgentVm({ run, harness, choice, turns: maxTurns, seconds, log, cancel, tools: withTools, conversation, asked, personInstructions, personName, personCity, readOutside: outside }: VmRun, prompt: string): Promise<string | undefined> {
    const { driver, signIn, person } = driverFor(harness, choice);
    const readOutside = (tool: string) => {
      if (tool && !CLEAN_TOOLS.has(tool)) outside?.();
    };
    if (asked?.length || vendorToolsAllowed(harness, person?.settings).length) outside?.();
    const share = await harnessFolder(harness, parts.agentVm.image, parts.agentVm.fetch);
    if (person?.shielding.length) log.shielded(person.shielding);
    if (person?.leftOut.length) parts.operatorLog(`run ${run} left out the person's setting ${person.leftOut.join(", ")} of ${harnessName(harness)}: it would overrule what the run asks for`);
    const deadline = parts.clock.now() + seconds * 1000;

    const folder = path.join(homePaths(parts.home).runs, String(run));
    const project = path.join(folder, "project");
    const scratch = conversation?.folder ?? path.join(folder, "scratch");
    const ends: Array<() => Promise<void> | void> = [() => rmSync(folder, { recursive: true, force: true })];
    if (conversation) {
      ends.push(() => {
        freshScratch(conversation.folder);
        if (!parts.key) return;
        try {
          sealSession(conversation.folder, conversation.id, parts.key);
        } catch (error) {
          parts.operatorLog(`the session of conversation ${conversation.id} could not be sealed after run ${run}; the engine seals it at its next start: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    }

    let vm: StartedAgentVm | undefined;
    let exit: AgentVmExit;
    let atLimit = false;
    let limitBack: number | undefined;
    let cutOff = false;
    const lost = () => {
      cutOff = true;
      void vm?.stop();
    };
    const cancelled = () => void vm?.stop();
    cancel.addEventListener("abort", cancelled, { once: true });
    ends.push(() => cancel.removeEventListener("abort", cancelled));
    const catalog = withTools?.catalog;
    const engines = withTools && Object.fromEntries(Object.entries(TOOL_PATHS).filter(([name]) => name !== "connection-engine" || withTools.token).map(([name, at]) => [name, `${guest.model}${at}`]));
    const reader = driver.reader(conversation && catalog ? (part: StreamPart) => part.kind === "writing" ? conversation.writing?.(part.text) : conversation.part(conversationPart(part, catalog)) : undefined, maxTurns);
    let pastCalls = false;
    let shut: string | undefined;
    let addressShut: string | undefined;
    let toolsLate = false;
    let session = conversation?.session ?? undefined;
    let resume: string | undefined;
    const gone = `${driver.name} no longer has what was said before in this conversation, so it cannot go on with it: start a new conversation`;
    const sessionLost = () => new Ends(gone, { kind: "session lost", harness });
    const continues = conversation && session !== undefined ? driver.continues : undefined;
    let cannotResume = false;
    try {
      if (cancel.aborted) throw new Cancelled();
      rmSync(folder, { recursive: true, force: true });
      mkdirSync(project, { recursive: true, mode: 0o700 });
      if (conversation) {
        freshScratch(conversation.folder);
        if (parts.key) {
          try {
            openSession(conversation.folder, conversation.id, parts.key);
          } catch (error) {
            if (!(error instanceof DoesNotOpen)) throw error;
            parts.operatorLog(`the sealed session of conversation ${conversation.id} does not open: ${error.message}`);
          }
        }
        if (session !== undefined) {
          if (!driver.kept(path.join(conversation.folder, SESSION), session)) throw sessionLost();
          resume = session;
        }
      } else mkdirSync(scratch, { mode: 0o700 });
      const standIn = driver.signIn.standIn(signIn, parts.clock.now());
      const certificates = driver.tls ? runCertificates(`run ${run}`) : undefined;

      const { folder: sockets, filterSocket, forwarderSocket } = vmSockets();
      ends.push(() => rmSync(sockets, { recursive: true, force: true }));
      const seen = new Map<string, Listed>();
      if (person?.model) {
        seen.set("forwarder", { ...addressOf(person.model), allowed: true, forwarded: true });
        log.asked([...seen.values()]);
      }
      const filter = await startFilter({
        socket: filterSocket,
        // Nothing: the vendor and the engines are reached through the forwarder only. Claude Code asks
        // api.anthropic.com for its profile itself, past ANTHROPIC_BASE_URL and the switch for non-essential traffic.
        allow: [],
        asked(address) {
          const key = `${address.host} ${address.port}`;
          if (seen.has(key)) return;
          seen.set(key, address);
          log.asked([...seen.values()]);
        },
      });
      ends.push(() => filter.close());
      let tools: ForwarderTools | undefined;
      if (withTools) {
        const { task, role, token, catalog, log } = withTools;
        const engine = engineTools({
          task, run, role, notes: parts.notes, results: parts.results, tasks: parts.tasks, clock: parts.clock, wrote: log.wrote,
          ...(role === "conversation" ? { sources: parts.sources } : {}),
          called: (tool, refused) => log.used({ operation: tool ?? UNKNOWN.tool, outcome: refused ? "refused" : "answered" }),
          starting: (tool) => readOutside(tool),
          ...(withTools.memory ? { memory: withTools.memory } : {}),
          ...(conversation ? { part: conversation.part, texts: parts.texts(conversation.canvas), ...(conversation.look ? { look: conversation.look } : {}), ...(asked?.length ? { asked } : {}) } : {}),
          used: log.used,
          accounts: catalog.accounts.map((a) => a.id),
        });
        ends.push(() => engine.close());
        const asks = new Map<string, string>();
        const keys = new Map<string, string>();
        tools = {
          connectionEngine: token && {
            url: `${parts.connectionEngine.replace(/\/$/, "")}/mcp`,
            authorization: `Bearer ${token.secret}`,
            seen(call) {
              log.used(usedOperation(call, catalog));
              const asking = call.here && !call.batch ? undefined : asks.get(call.key);
              if (asking === undefined) return;
              asks.delete(call.key);
              keys.delete(call.key);
              const action = askedAction(call);
              if (action) {
                log.actions.answered(asking, action);
                conversation?.part({ kind: "action", action: action.id });
              } else if (call.answer) log.actions.unasked(asking);
            },
            refuse: (call) => (readOutside(call.tool), askOrRefuse(call, log, asks, keys, token.id)),
            keyed: (body) => withEngineKeys(body, (call) => keys.get(call)),
            lost,
          },
          assistantEngine: engine.handle,
        };
      }
      const provider = providerOf(harness, signIn);
      const forwarder = await startForwarder({
        socket: forwarderSocket,
        provider,
        vendor: parts.vendors[providerIdOf(harness, signIn)],
        ...(person?.model ? {
          model: person.model, guard: parts.guard,
          addressRefused: (why: string) => {
            addressShut ??= `The engine's forwarder refuses this call. ${why}`;
            void vm?.stop();
          },
        } : {}),
        standIn: driver.signIn.credential(standIn),
        real: () => {
          const now = inUse(harness, parts.signIns, parts.settings).signIn;
          const same = now && providerIdOf(harness, now) === providerIdOf(harness, signIn) && isKey(harness, now) === isKey(harness, signIn);
          return same ? driver.signIn.credential(now) : undefined;
        },
        ...(certificates ? { tls: { cert: certificates.cert, key: certificates.key } } : {}),
        tools,
        vendorTools: vendorToolsAllowed(harness, person?.settings),
        limit: {
          backAt: () => parts.limits.backAt(harness),
          reached: (given) => void (limitBack = parts.limits.reached(harness, given)),
          nearly: () => log.nearly(),
        },
        effort: (effort) => log.sent(effort),
        ...(choice.model !== undefined && provider.modelsNamed ? { only: choice.model } : {}),
        calls: { most: maxTurns + OPENCODE_COMPACTION_CALLS, past: () => void (pastCalls = true) },
        notPassed: (why) => {
          shut ??= why;
          void vm?.stop();
        },
        ...(continues ? { first: (call: unknown) => (continues(call) ? undefined : gone) } : {}),
        ...(withTools && driver.quietWithoutTools ? {
          offers: {
            engines: Object.keys(engines!),
            ...(driver.compaction ? { passes: driver.compaction } : {}),
            late: () => {
              toolsLate = true;
              void vm?.stop();
            },
          },
        } : {}),
      });
      ends.push(() => forwarder.close());

      const { command, env, stdin } = driver.prepare({
        project,
        scratch,
        ...(certificates ? { authority: certificates.authority } : {}),
        standIn,
        role: withTools?.role,
        name: personName !== undefined ? (personName || undefined) : (parts.name() ?? undefined),
        city: personCity !== undefined ? (personCity || undefined) : (parts.city() ?? undefined),
        ...(personInstructions ? { personInstructions } : {}),
        timeZone: withTools?.timeZone ?? parts.zone(),
        ...(withTools?.otherZone ? { otherZone: withTools.otherZone } : {}),
        prompt,
        turns: maxTurns,
        ...choice,
        ...(conversation ? {
          conversation: resume ? { resume } : {},
        } : {}),
        ...(person ? { settings: person.settings } : {}),
        engines,
      });
      vm = await parts.agentVm.starter.start({ image: parts.agentVm.image, project, scratch, ...(share ? { harness: share } : {}), filterSocket, forwarderSocket, cpus: 2, memoryMiB: 2048, command, env, stdin });
      const started = vm;
      if (cutOff || cancel.aborted) void started.stop();
      let ended = false;
      const stopAtLimit = () => {
        if (ended || atLimit) return;
        atLimit = true;
        void started.stop();
      };
      const noDeadline = parts.clock.at(deadline, stopAtLimit);
      ends.push(async () => (noDeadline(), void (await started.stop())));
      let turns = 0;
      let answeredBy: string | undefined;
      log.turns(turns);
      for await (const event of vm.events) {
        if (event.stream !== "stdout") {
          if (resume !== undefined && driver.cannotResume?.test(event.line)) cannotResume = true;
          continue;
        }
        reader.line(event.line);
        if (reader.turns !== turns) log.turns((turns = reader.turns));
        if (reader.answeredBy !== undefined && reader.answeredBy !== answeredBy) log.answered((answeredBy = reader.answeredBy));
        if (conversation && reader.session && reader.session !== session) conversation.sessionIs((session = reader.session));
        if (turns > maxTurns) stopAtLimit();
      }
      exit = await vm.exit;
      ended = true;
    } finally {
      for (const close of ends.reverse()) await close();
    }
    if (reader.tokens) {
      const model = reader.answeredBy ?? choice.model ?? "its default model";
      parts.operatorLog(`run ${run} took ${reader.tokens.input} input and ${reader.tokens.output} output tokens, ${harnessName(harness)} with ${model}${reader.tokens.session ? ", its session's total so far" : ""}`);
    }
    if (conversation && resume !== undefined && (shut === gone || (cannotResume && exit!.code !== 0))) {
      for (const name of [SESSION, SESSION_SEALED]) rmSync(path.join(conversation.folder, name), { recursive: true, force: true });
      throw sessionLost();
    }
    if (cancel.aborted) throw new Cancelled();
    if (limitBack !== undefined) throw new LimitWait(harness, limitBack);
    if (cutOff) throw engineCutOff();
    if (addressShut !== undefined) throw new Ends(addressShut, { kind: "failed", detail: addressShut });
    if (shut !== undefined) throw shut === gone ? sessionLost() : new Ends(shut, { kind: "model not passed" });
    if (toolsLate) throw new Ends(`${driver.name} could not connect to the engines' tools, so the run could not do its work; run it again`, { kind: "harness no tools", harness });
    if (atLimit || reader.atLimit || pastCalls) throw stoppedAtLimit();
    if (exit.error) {
      parts.operatorLog(`the agent VM of run ${run} could not be set up: ${exit.error}`);
      throw new Ends("the agent VM could not be started", { kind: "vm failed" });
    }
    if (exit.code !== 0) {
      parts.operatorLog(`the harness of run ${run} ended with exit code ${exit.code}`);
      if (reader.refusal !== undefined && (choice.model !== undefined || choice.effort !== undefined)) {
        throw new ModelRefused(harness, choice, reader.refusal);
      }
      const provider = providerOf(harness, signIn).name;
      if (reader.ended === "key refused" && !isKey(harness, signIn)) {
        parts.operatorLog(`${driver.name}'s run ${run} ended on a refused model call with its OpenCode account: the account has no OpenCode Go, or the token's lifetime, or the header it goes in on this model's API, is not what the engine took it to be`);
        throw new Ends(`${provider} refused your ${driver.name} sign-in: check that the account has OpenCode Go, then sign in again in Settings`, { kind: "key refused", harness, provider });
      }
      const id = providerIdOf(harness, signIn);
      if (reader.ended !== undefined && (id === "free" || id === "own")) {
        const why = id === "free"
          ? `${provider} refused this run. Choose another of its free models for ${driver.name} in Settings, or add a key there`
          : `Your model address refused this run. Check the model's name and the address in Settings`;
        throw new Ends(why, { kind: "failed", detail: why });
      }
      if (reader.ended === "key refused") throw new Ends(`${provider} refused the key of ${driver.name}: take in a new one with: sign-in take ${harness} <file>`, { kind: "key refused", harness, provider });
      if (reader.ended === "no credit") throw new Ends(`${provider} says the key of ${driver.name} has no credit left: add credit there, then run it again`, { kind: "no credit", harness, provider });
      throw new Ends("the harness ended with an error", { kind: "harness error" });
    }
    return reader.answer;
  }

  const agentRun: AgentRun = async (task, harness, run, log, cancel, choice, woken, conversation) => {
    const person = parts.zone();
    const runZone = conversation ? person : taskZone(task, person);
    const otherZone = conversation ? conversation.timeZone : runZone;
    driverFor(harness, choice);
    await harnessFolder(harness, parts.agentVm.image, parts.agentVm.fetch);
    const catalog = await catalogOf(parts, conversation ? undefined : task.accounts);
    let token: RunToken | undefined;
    try {
      if (catalog.accounts.length || !conversation) token = await parts.connection.issueToken(catalog.accounts.map((a) => a.id), task.limits.seconds * 1000, conversation ? task.name : undefined, undefined, runZone);
    } catch (error) {
      if (error instanceof Refused) throw engineRefused(`the run's token: ${error.message}`);
      throw error;
    }
    try {
      const untold = conversation ? await parts.sources.untold(task.name) : undefined;
      const widgets = conversation ? parts.tasks.untold(task.name, conversation.suggests) : undefined;
      const asked = conversation?.widgets ? await conversation.widgets() : undefined;
      const prompt = conversation
        ? conversationPrompt({ text: task.what.prompt, accounts: catalog.accounts, added: untold?.sources, widgets: widgets?.widgets, asked, seen: parts.seen(conversation.canvas) })
        : agentPrompt({ prompt: task.what.prompt, accounts: catalog.accounts, woken: woken?.items, notes: parts.notes.get(task.name) });
      const read = reads(parts.memory.uses(), conversation ? "conversation" : "agent run", task.personal);
      const ids = catalog.accounts.map((a) => a.id);
      const slice = read.memory ? parts.memory.slice(ids, MEMORY_SLICE.agentRun, true) : undefined;
      let readOutside = false;
      const memory = slice && memoryTools(parts.memory, { run, accounts: ids, ...(conversation ? { conversation: { id: conversation.id, byPerson: conversation.byPerson, readOutside: () => readOutside } } : {}) });
      const personInstructions = read.instructions ? parts.memory.instructions().text : "";
      const personName = parts.name() ?? "";
      const personCity = parts.city() ?? "";
      const told = conversation?.told() ?? {};
      const tools = { task: task.name, role: conversation ? "conversation" as const : "assistant" as const, token, catalog, log, timeZone: person, ...(otherZone && otherZone !== person ? { otherZone } : {}), ...(memory ? { memory } : {}) };
      const answer = await inAgentVm({ run, harness, choice, turns: task.limits.turns, seconds: task.limits.seconds, log, cancel, tools, conversation, asked, ...(personInstructions ? { personInstructions } : {}), personName, personCity, readOutside: () => void (readOutside = true) }, `${prompt}${personPart(personName, personCity, conversation, told, parts.key)}${instructionsPart(personInstructions, conversation, told)}${slice ? memoryPart(slice, conversation, told) : ""}`);
      if (conversation) {
        conversation.tell({
          ...(slice ? { memory: slice.hash } : {}),
          instructions: hashOf(personInstructions),
          name: personDigest(parts.key, conversation.id, "name", personName),
          city: personDigest(parts.key, conversation.id, "city", personCity),
        });
      }
      untold?.told();
      widgets?.told();
      if (conversation && answer?.trim()) conversation.answer(answer);
    } finally {
      // Claude Code never closes its session, and Codex does not when it is stopped, so the token is ended here.
      if (token) await revoke(parts, token);
    }
  };

  const oneQuestion: OneQuestion = async (task, harness, run, log, prompt, cancel, choice) => {
    const { driver } = driverFor(harness, choice);
    const asked = await prompt();
    if (driver.toolsLeft?.length) log.toolsLeft(driver.toolsLeft);
    const answer = await inAgentVm({ run, harness, choice, turns: 1, seconds: task.limits.seconds, log, cancel }, asked);
    if (!answer?.trim()) throw new Ends("the harness gave no answer", { kind: "harness no answer" });
    return answer;
  };

  return { agentRun, oneQuestion, signedIn: (harness, choice) => void driverFor(harness, choice) };
}
