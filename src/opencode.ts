// OpenCode replaces an undeclared model it does not know with another, silently: the run's model is declared in its
// settings. Given a session id its database does not hold, it starts a new session under that id without a word: the
// engine checks a resumed message itself (`continues`).
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ownFolder, realFile, SESSION } from "./conversations.ts";
import { addTokens, oneLine, UNKNOWN_TOOL, type Driver, type ModelChoice, type StreamPart, type StreamReader, type Tokens } from "./driver.ts";
import { Invalid, Plain } from "@yourcanvas/protocol/widget/errors";
import { OWN_REFUSAL, TOOL_PATHS } from "./forwarder.ts";
import { FREE_KEY } from "./providers/free.ts";
import { FREE_ID } from "./providers/openrouter.ts";
import { over } from "./settings.ts";
import { PROVIDERS, type ProviderId } from "./providers/provider.ts";
import { isText, record } from "./providers/values.ts";
import { instructions } from "./roles.ts";
import { tokenLike } from "./sign-ins.ts";
import { guest } from "./starter.ts";

interface OpenCodeKey {
  provider: ProviderId;
  key: string;
}
interface OpenCodeAccount {
  provider: "go";
  access: string;
  refresh: string;
  expires: number;
}
type OpenCodeSignIn = OpenCodeKey | OpenCodeAccount;
const isAccount = (s: object): s is OpenCodeAccount => "refresh" in s;

const RUNS_ON: Partial<Record<ProviderId, { opencode: string; variable: string; custom?: { name: string; package: string } }>> = {
  openrouter: { opencode: "openrouter", variable: "OPENROUTER_API_KEY" },
  go: { opencode: "opencode-go", variable: "OPENCODE_GO_KEY" },
  // Never OPENCODE_API_KEY, which wakes OpenCode's Console.
  free: { opencode: "opencode", variable: "OPENCODE_FREE_KEY" },
  own: { opencode: "own", variable: "OPENCODE_OWN_KEY", custom: { name: "Your model address", package: "@opencode/ai/providers/openai-compatible" } },
};
const KEYED: readonly ProviderId[] = ["openrouter", "go"];
const NONE: OpenCodeKey = { provider: "free", key: FREE_KEY };
const AT_ADDRESS: OpenCodeKey = { provider: "own", key: "" };
const GIVE = `{ "provider": "openrouter" or "go", "key": "<the key>" }`;

const SHIELDING = ["mcp", "permissions", "policies", "websearch", "plugin", "plugins", "providers", "agents", "tools"];

const OPENCODE_TOOLS = ["shell", "read", "write", "edit", "glob", "grep"];
const TOOLS_LEFT = ["skill"];

export const FOLDERS = { XDG_CONFIG_HOME: `${guest.scratch}/opencode/config`, XDG_DATA_HOME: `${guest.scratch}/opencode/data`, XDG_STATE_HOME: `${guest.scratch}/opencode/state`, XDG_CACHE_HOME: `${guest.scratch}/opencode/cache` };
const DATA = ["opencode"];
const DATABASE = ["opencode", "opencode.db"];

const runsOn = (provider: unknown) => (typeof provider === "string" && Object.hasOwn(RUNS_ON, provider) ? RUNS_ON[provider as ProviderId] : undefined);
const takes = (provider: unknown) => (KEYED as readonly unknown[]).includes(provider);

function choiceWrong({ model }: ModelChoice, provider?: ProviderId): string | undefined {
  if (model === undefined) return "OpenCode never picks a model itself: choose a model for OpenCode in Settings first";
  // At the person's own address a model is named as that address names it (Ollama's `qwen3:8b`).
  if (provider !== "own" && model.includes(":") && !FREE_ID.test(model)) return `OpenCode runs a model by its own name, without a variant after a colon: not ${JSON.stringify(model)}`;
  return undefined;
}

export const openCode: Driver = {
  name: "OpenCode",
  version: "2.4.1",
  signIn: {
    needs: `${GIVE}: a key for OpenRouter or for OpenCode Go, or OpenCode's account as its sign-in keeps it`,
    keep(file) {
      if (file.type === "oauth") {
        const { access, refresh, expires } = file;
        if (!isText(access) || !isText(refresh) || typeof expires !== "number" || !Number.isFinite(expires) || expires < 0) return undefined;
        return { provider: "go", access, refresh, expires };
      }
      if (!isText(file.key)) return undefined;
      if (!takes(file.provider)) {
        throw new Invalid(`OpenCode takes a key for OpenRouter or OpenCode Go, not for ${JSON.stringify(file.provider)}: give ${GIVE}.`,
          { code: "harness sign-in invalid", harness: "opencode", detail: `a key for OpenRouter or OpenCode Go, not for ${JSON.stringify(file.provider)}` });
      }
      return { provider: file.provider, key: file.key };
    },
    provider: (signIn) => (signIn as OpenCodeSignIn).provider,
    isKey: (signIn) => !isAccount(signIn),
    keyNeedsAddress: false,
    none: NONE,
    atAddress: AT_ADDRESS,
    standIn: (real) => ({ provider: (real as OpenCodeSignIn).provider, key: tokenLike(isAccount(real) ? "oc_sk_" : (real as OpenCodeKey).key) }),
    // The account's access token only as a bearer, on every shape: OpenCode itself sends it so.
    credential: (signIn) => (isAccount(signIn) ? { authorization: `Bearer ${signIn.access}` }
      : (signIn as OpenCodeKey).key === "" ? {} : { authorization: `Bearer ${(signIn as OpenCodeKey).key}`, apiKey: (signIn as OpenCodeKey).key }),
  },
  settings: { form: "settings file", model: ["baseURL"], shielding: SHIELDING, leftOut: ["model"] },
  vendorTools: () => [],
  models: { own: null, known: [] },
  turns: "its own switch",
  choiceWrong,
  quietWithoutTools: true,
  tls: false,
  toolsLeft: TOOLS_LEFT,
  session: /^ses_[A-Za-z0-9]{26}$/,

  prepare({ project, scratch, standIn, role, name, city, personInstructions, timeZone, otherZone, prompt, turns, engines, conversation, model, effort, settings: person }) {
    const wrong = choiceWrong({ model, effort }, (standIn as OpenCodeKey).provider);
    if (wrong !== undefined || model === undefined) throw new Plain(wrong ?? "no model");
    const { provider, key } = standIn as OpenCodeKey;
    const named = runsOn(provider);
    if (!named) throw new Plain(`OpenCode takes no key for ${provider}`);
    const declared = { name: model, ...(effort === undefined ? {} : { capabilities: { reasoning: { supported: true, effort: [effort] } } }) };
    const settings = {
      model: `${named.opencode}/${model}`,
      providers: { [named.opencode]: { ...named.custom, settings: { baseURL: `${guest.model}${PROVIDERS[provider].modelRoot}`, apiKey: `{env:${named.variable}}` }, models: { [model]: declared } } },
      ...(engines ? {
        mcp: { servers: Object.fromEntries(Object.entries(engines).map(([name, url]) => [name, { type: "remote", url, oauth: false, codemode: false }])) },
      } : {}),
      // The last rule that matches wins. A rule names a permission, not a tool: allowing `edit` also offers
      // `opencode_worktree_remove`, which reaches nothing outside the agent VM.
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        ...(engines ? [...OPENCODE_TOOLS, ...Object.keys(engines).map((name) => `${name}_*`)].map((action) => ({ action, resource: "*", effect: "allow" })) : []),
        { action: "subagent", resource: "*", effect: "deny" },
      ],
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: named.opencode, effect: "allow" },
        { action: "websearch.use", resource: "*", effect: "deny" },
      ],
      websearch: false,
      update: "disable",
      // Its own limit only in an agent run: at its last step it asks the model to stop, which one question must not read.
      agents: { title: { disabled: true }, ...(engines ? { build: { steps: turns } } : {}) },
    };
    writeFileSync(path.join(project, "opencode.json"), `${JSON.stringify(person ? over(settings, person) : settings, null, 2)}\n`);
    for (const folder of ["config", "data", "state", "cache"]) mkdirSync(path.join(scratch, "opencode", folder), { recursive: true, mode: 0o700 });
    if (conversation) ownFolder(scratch, SESSION, ...DATA);
    if (role) writeFileSync(path.join(project, "AGENTS.md"), instructions(role, name, city, timeZone, personInstructions, otherZone));
    const command = [
      guest.opencode, "run", "--standalone", "--format", "json", "--model", `${named.opencode}/${model}${effort === undefined ? "" : `#${effort}`}`,
      ...(conversation?.resume ? ["--session", conversation.resume] : []),
    ];
    const env = {
      HOME: guest.home,
      PATH: `${path.dirname(guest.opencode)}:/usr/bin:/bin`,
      HTTPS_PROXY: guest.proxy,
      HTTP_PROXY: guest.proxy,
      NO_PROXY: "127.0.0.1,localhost",
      [named.variable]: key,
      OPENCODE_CONFIG: `${guest.project}/opencode.json`,
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      ...FOLDERS,
      ...(conversation ? { XDG_DATA_HOME: `${guest.scratch}/${[SESSION, ...DATA].join("/")}` } : {}),
    };
    // The prompt on stdin: without a message argument `run` reads it there.
    return { command, env, stdin: prompt };
  },

  kept: (session) => realFile(session, ...DATA, ...DATABASE),
  continues: (call) => personSaid(call) > 1,
  compaction: (call) => {
    const content = record(said(call).at(-1))?.content;
    const texts = typeof content === "string" ? [content] : Array.isArray(content) ? content.map((p) => record(p)?.text).filter(isText) : [];
    return texts.some((text) => COMPACTION.some((start) => text.startsWith(start)));
  },

  reader(part?: (part: StreamPart) => void, turns?: number): StreamReader {
    let steps = 0;
    let lastReason: unknown;
    let texts: string[] = [];
    let answer: string | undefined;
    let session: string | undefined;
    let refusal: string | undefined;
    let ended: "key refused" | "no credit" | undefined;
    let tokens: Tokens | undefined;
    const told = new Set<string>();
    return {
      line(text) {
        let event: any;
        try {
          event = JSON.parse(text);
        } catch {
          return;
        }
        if (session === undefined && typeof event?.sessionID === "string" && openCode.session.test(event.sessionID)) session = event.sessionID;
        const p = record(event?.part) ?? {};
        if (event?.type === "step_start") {
          steps++;
          texts = [];
        } else if (event?.type === "text" && typeof p.text === "string") {
          texts.push(p.text);
          if (p.text.trim()) part?.({ kind: "text", text: p.text });
        } else if (event?.type === "tool_use" && typeof p.tool === "string") {
          const id = String(p.callID ?? p.id ?? `${steps}:${told.size}`);
          if (part && !told.has(id)) {
            told.add(id);
            part(toolCall(p.tool, record(record(p.state)?.input) ?? {}));
          }
        } else if (event?.type === "step_finish") {
          lastReason = p.reason;
          // Its input leaves out the cache's; its reasoning is output the model wrote.
          const t = record(p.tokens);
          if (t) tokens = addTokens(tokens, [t.input, record(t.cache)?.read, record(t.cache)?.write], [t.output, t.reasoning]);
          if (texts.length) answer = texts.join("");
        } else if (event?.type === "error") {
          const error = record(event.error) ?? {};
          // OpenCode reads a 403 as a refused key (provider.auth), also the forwarder's own (another model, a vendor tool):
          // then the key is fine and the run ends as the harness's error. The forwarder's 401 (the sign-in gone) is one.
          const own = error.status !== 401 && typeof error.message === "string" && error.message.startsWith(OWN_REFUSAL);
          if ((error.status === 401 || error.type === "provider.auth") && !own) ended = "key refused";
          else if (error.status === 402 || error.type === "provider.quota") ended = "no credit";
          else if ((error.status === 400 || error.status === 404) && typeof error.message === "string") refusal = oneLine(error.message);
        }
      },
      get turns() {
        return steps;
      },
      // Its own limit ends it with exit 0 and no word: the last of its turns still asked for a tool.
      get atLimit() {
        return turns !== undefined && steps >= turns && lastReason === "tool-calls";
      },
      get answer() {
        return answer;
      },
      get session() {
        return session;
      },
      // Its stream names no model.
      answeredBy: undefined,
      get refusal() {
        return refusal;
      },
      get ended() {
        return ended;
      },
      get tokens() {
        return tokens;
      },
    };
  },
};

function toolCall(name: string, input: Record<string, unknown>): StreamPart {
  for (const server of Object.keys(TOOL_PATHS)) {
    if (name.startsWith(`${server}_`)) return { kind: "tool call", server, tool: name.slice(server.length + 1), arguments: input };
  }
  return { kind: "tool call", tool: OPENCODE_TOOLS.includes(name) || TOOLS_LEFT.includes(name) ? name : UNKNOWN_TOOL };
}

function personSaid(call: unknown): number {
  return said(call).filter((item) => record(item)?.role === "user").length;
}

function said(call: unknown): unknown[] {
  const given = record(call);
  return Array.isArray(given?.messages) ? given.messages : Array.isArray(given?.input) ? given.input : [];
}

/** How a compaction's last message begins in OpenCode (`buildPrompt` and `NUDGE` in its `session/compaction.ts`). */
const COMPACTION = [
  "You MUST summarize the conversation above into a structured summary",
  "Update the existing checkpoint in the conversation above into one consolidated summary.",
  "The previous response did not fill in the required summary template.",
];
