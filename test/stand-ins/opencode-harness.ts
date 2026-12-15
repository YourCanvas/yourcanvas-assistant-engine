import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { answer, cannotStart, connect, end, env, followed, get, inGuest, mcpClient, request, say, script, type SaidLine } from "./guest.ts";

const argv = process.argv.slice(2);
const at = (flag: string) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
if (argv[0] !== "run" || !argv.includes("--standalone") || at("--format") !== "json") await cannotStart("the stand-in plays only `opencode run --standalone --format json`");
const chosen = at("--model");
if (!chosen) await cannotStart("the stand-in plays only a run given its model");
let prompt = "";
for await (const chunk of process.stdin.setEncoding("utf8")) prompt += chunk;
if (!prompt.trim()) await cannotStart("no message given");

const database = followed(path.join(env.XDG_DATA_HOME ?? "", "opencode", "opencode.db"));
let sessions: Record<string, SaidLine[]> = {};
try {
  sessions = JSON.parse(readFileSync(database, "utf8"));
} catch {
}
const session = at("--session") ?? `ses_${randomBytes(20).toString("hex").slice(0, 26)}`;
const before: SaidLine[] = sessions[session] ?? [];
const keep = (lines: SaidLine[]) => {
  sessions[session] = [...(sessions[session] ?? []), ...lines];
  mkdirSync(path.dirname(database), { recursive: true });
  writeFileSync(database, JSON.stringify(sessions));
};
const line = (type: string, rest: object = {}) => say({ type, timestamp: Date.now(), sessionID: session, ...rest });
async function error(error: object): Promise<never> {
  line("error", { error });
  return end(1);
}

let settings: any;
try {
  settings = JSON.parse(readFileSync(env.OPENCODE_CONFIG ?? "", "utf8"));
} catch (e) {
  await cannotStart(`no settings at OPENCODE_CONFIG: ${(e as Error).message}`);
}
const [, providerName, modelAndVariant] = /^([^/]+)\/(.+)$/.exec(chosen!) ?? [];
const [model, variant] = modelAndVariant.split("#");
const provider = settings.providers?.[providerName];
const declared = provider?.models?.[model];
if (!declared) await error({ type: "provider.no-route", message: `Model unavailable: ${providerName}/${model}` });
if (variant !== undefined && !(declared.capabilities?.reasoning?.effort ?? []).includes(variant)) {
  await error({ type: "provider.no-route", message: `Variant unavailable for ${providerName}/${model}: ${variant}` });
}
keep([{ role: "user", text: prompt }]);
let lastText = "";
type Shape = "chat" | "responses" | "messages" | "google";
const SHAPES: Record<string, Shape> = { "kimi-k3": "chat", "gpt-6-luna": "responses", "minimax-m3": "messages", "gemini-4-argon": "google" };
const shape: Shape = (providerName === "opencode-go" && SHAPES[model]) || "chat";
const pathOf = (s: Shape) => ({ chat: "/chat/completions", responses: "/responses", messages: "/messages", google: `/models/${model}:streamGenerateContent?alt=sse` })[s];
const named = /^\{env:([A-Za-z0-9_]+)\}$/.exec(provider.settings.apiKey ?? "")?.[1];
const key = named ? env[named] : providerName === "openrouter" ? env.OPENROUTER_API_KEY : undefined;
const chat = inGuest(`${provider.settings.baseURL}${pathOf(shape)}`);
const steps: number | undefined = settings.agents?.build?.steps;

const servers = new Map<string, ReturnType<typeof mcpClient>>();
const offered: string[] = [];
let late = 0;
for (const [name, server] of Object.entries<any>(settings.mcp?.servers ?? {})) {
  const client = mcpClient(server.url);
  try {
    await client.open();
    for (const tool of await client.tools()) offered.push(`${name}_${tool}`);
    servers.set(name, client);
  } catch {
    // OpenCode goes on without it, and says nothing.
  }
}

function bodyOf(s: Shape, text: string, last: boolean, tools = true): object {
  const fn = (tools ? offered : []).map((name) => ({ name, parameters: { type: "object" } }));
  const said = [...before.map((l) => ({ role: l.role, content: l.text })), { role: "user", content: text }];
  if (s === "responses") {
    // OpenCode offers one freeform tool of its own besides.
    return { model, stream: true, input: said, tools: [...fn.map((f) => ({ type: "function", ...f })), { type: "custom", name: "apply_patch" }], ...(last ? { tool_choice: "none" } : {}), ...(variant === undefined ? {} : { reasoning: { effort: variant } }) };
  }
  if (s === "messages") {
    return { model, stream: true, max_tokens: 1024, messages: said, tools: fn.map((f) => ({ name: f.name, input_schema: f.parameters })), ...(last ? { tool_choice: { type: "none" } } : {}), ...(variant === undefined ? {} : { output_config: { effort: variant } }) };
  }
  if (s === "google") return { contents: [{ role: "user", parts: [{ text }] }] };
  return {
    model, stream: true, messages: said,
    tools: fn.map((f) => ({ type: "function", function: f })),
    ...(last ? { tool_choice: "none" } : {}),
    ...(variant === undefined ? {} : providerName === "openrouter" ? { reasoning: { effort: variant } } : { reasoning_effort: variant }),
  };
}

const keyHeader = (s: Shape, value: string) => (s === "messages" ? { "x-api-key": value, "anthropic-version": "2023-06-01" } : s === "google" ? { "x-goog-api-key": value } : { authorization: `Bearer ${value}` });

function textOf(s: Shape, stream: string): string {
  const events = stream.split("\n").filter((l) => l.startsWith("data:") && !l.includes("[DONE]")).map((l) => JSON.parse(l.slice(5)));
  if (s === "responses") return events.filter((e) => e.type === "response.output_item.done").flatMap((e) => e.item?.content ?? []).map((c: any) => c.text ?? "").join("");
  if (s === "messages") return events.filter((e) => e.type === "content_block_delta").map((e) => e.delta?.text ?? "").join("");
  return events.map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
}

async function callModel(text: string, last: boolean, extra: object = {}, standIn = true, to = chat, s: Shape = shape, headers: Record<string, string> = {}, tools = true): Promise<{ status: number; text?: string; refused?: string }> {
  const body = JSON.stringify({ ...bodyOf(s, text, last, tools), ...extra });
  const res = await answer(request(to, {
    method: "POST", path: to.path,
    headers: { ...(standIn && key !== undefined ? keyHeader(s, key) : {}), ...headers, "content-type": "application/json", accept: "text/event-stream", "content-length": String(Buffer.byteLength(body)) },
  }), body);
  if (res.status !== 200) return { status: res.status, refused: res.text };
  return { status: 200, text: textOf(s, res.text) };
}

function messageOf(body = ""): string {
  try {
    return JSON.parse(body)?.error?.message ?? body;
  } catch {
    return body;
  }
}

async function refused(res: { status: number; refused?: string }): Promise<never> {
  const message = messageOf(res.refused);
  const type = res.status === 401 || res.status === 403 ? "provider.auth" : res.status === 402 ? "provider.quota" : "provider.error";
  return error({ type, message, status: res.status, response: { body: res.refused } });
}

let step = 0;
async function aStep(text: string, tool?: { server: string; name: string; arguments?: object }, extra: object = {}) {
  step++;
  const last = steps !== undefined && step >= steps;
  line("step_start", { part: { type: "step-start" } });
  let res = await callModel(text, last, extra, true, chat, shape, {}, late-- <= 0);
  for (let attempt = 1; res.status === 503 && attempt <= 10; attempt++) {
    line("retry", { attempt, error: { type: "provider.internal", status: 503, message: messageOf(res.refused) } });
    res = await callModel(text, last, extra, true, chat, shape, {}, late-- <= 0);
  }
  if (res.status !== 200) await refused(res);
  if (!tool) {
    line("text", { part: { type: "text", text: res.text } });
    lastText = res.text ?? "";
    line("step_finish", { part: { type: "step-finish", reason: "stop", tokens: { input: 1, output: 1, reasoning: 1, cache: { read: 2, write: 0 } }, cost: 0 } });
    return;
  }
  const name = `${tool.server}_${tool.name}`;
  const input = tool.arguments ?? {};
  const client = servers.get(tool.server);
  let state: object;
  if (last) state = { status: "error", input, error: "Tools are disabled after the maximum agent steps" };
  else if (!client) state = { status: "error", input, error: `Model tried to call unavailable tool '${name}'.` };
  else {
    try {
      const answered = await client.call(tool.name, input);
      state = { status: "completed", input, output: JSON.stringify(answered?.content ?? []) };
    } catch (e) {
      state = { status: "error", input, error: String(e) };
    }
  }
  line("tool_use", { part: { type: "tool", callID: `call_${step}`, tool: name, state } });
  line("step_finish", { part: { type: "step-finish", reason: "tool-calls", tokens: { input: 1, output: 1, reasoning: 1, cache: { read: 2, write: 0 } }, cost: 0 } });
  // Its own limit: no word of it, exit 0.
  if (last) await finish();
}

async function finish(): Promise<never> {
  for (const client of servers.values()) await client.close();
  if (lastText) keep([{ role: "assistant", text: lastText }]);
  return end(0);
}

for (const s of script) {
  if ("exit" in s) await end(s.exit);
  if ("late" in s) late = s.late;
  else if ("turn" in s) await aStep(s.turn, undefined, s.body ?? {});
  else if ("tool" in s) await aStep(`use ${s.name}`, { server: s.tool, name: s.name, arguments: s.arguments });
  else if ("hang" in s) await new Promise(() => setInterval(() => {}, 60_000));
  else if ("leave" in s) {
    const body = JSON.stringify(bodyOf(shape, s.leave, false));
    const req = request(chat, { method: "POST", path: chat.path, headers: { ...keyHeader(shape, key ?? ""), "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } });
    req.on("error", () => {});
    await new Promise<void>((resolve) => req.end(body, () => (req.destroy(), resolve())));
  }
  else if ("list" in s) {
    const to = inGuest(`${new URL(provider.settings.baseURL).origin}${s.list}`);
    const res = await answer(request(to, { method: "GET", path: to.path, headers: { authorization: `Bearer ${key ?? ""}` } }), "");
    say({ step: "list", status: res.status });
  } else if ("model" in s) {
    const as: Shape = s.shape ?? shape;
    const to = s.path ? inGuest(`${new URL(provider.settings.baseURL).origin}${s.path}`) : inGuest(`${provider.settings.baseURL}${pathOf(as)}`);
    const res = await callModel(s.model, false, s.body ?? {}, s.standIn !== false, to, as, s.headers ?? {});
    say({ step: "model", status: res.status });
  } else if ("connect" in s) await connect(s.connect);
  else if ("get" in s) await get(s.get);
  else throw new Error(`no such step: ${JSON.stringify(s)}`);
}
await finish();
