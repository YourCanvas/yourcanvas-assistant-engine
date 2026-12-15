import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import zlib from "node:zlib";
import { answer, cannotStart, connect, end, env, followed, get, inGuest, mcpClient, request, say, script, type SaidLine } from "./guest.ts";

function flags(argv: string[]) {
  const at = argv.indexOf("--");
  const words = at === -1 ? argv : argv.slice(0, at);
  const value = (name: string) => {
    const i = words.indexOf(name);
    return i === -1 ? undefined : words[i + 1];
  };
  return {
    prompt: at === -1 ? undefined : argv[at + 1],
    streamJson: value("--output-format") === "stream-json",
    mcpConfig: value("--mcp-config"),
    settings: value("--settings"),
    instructions: value("--append-system-prompt-file"),
    maxTurns: value("--max-turns") === undefined ? Infinity : Number(value("--max-turns")),
    tools: value("--tools"),
    resume: value("--resume"),
    model: value("--model"),
    effort: value("--effort"),
    persist: !words.includes("--no-session-persistence"),
    partial: words.includes("--include-partial-messages"),
  };
}
const args = flags(process.argv.slice(2));

const standIn = () => JSON.parse(readFileSync(path.join(env.CLAUDE_CONFIG_DIR ?? "", ".credentials.json"), "utf8")).claudeAiOauth.accessToken as string;

const sessionId = args.resume ?? randomUUID();
const sessionFile = args.persist ? followed(path.join(env.CLAUDE_CONFIG_DIR ?? "", "projects", "-project", `${sessionId}.jsonl`)) : undefined;
let before: SaidLine[] = [];
if (sessionFile && args.resume) {
  try {
    before = readFileSync(sessionFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
  }
  if (!before.length) await cannotStart(`No conversation found with session ID: ${args.resume}`, true);
}
let runPrompt = "";

const OWN_MODEL = "claude-sonnet-stand-in";
/** The efforts a model does not take, and what Claude Code sends in their place without a word. */
const LOWERED: Record<string, Record<string, string>> = { "claude-opus-4-6": { xhigh: "high", max: "high" } };
const effortSent = args.effort === undefined ? undefined : (LOWERED[args.model ?? ""]?.[args.effort] ?? args.effort);
const messages = (text: string, extra: object = {}) => JSON.stringify({
  model: args.model ?? OWN_MODEL, max_tokens: 64,
  ...(effortSent === undefined ? {} : { output_config: { effort: effortSent } }),
  messages: sessionFile ? [...before, { role: "user", text: runPrompt }].map((l) => ({ role: l.role, content: l.text })) : [{ role: "user", content: text }],
  ...extra,
});
const claudeHeaders = (body: string | Buffer) => ({
  // A key (ANTHROPIC_API_KEY) goes as x-api-key, before a subscription sign-in, as Claude Code sends it.
  ...(env.ANTHROPIC_API_KEY ? { "x-api-key": env.ANTHROPIC_API_KEY } : { authorization: `Bearer ${standIn()}` }),
  "anthropic-version": "2023-06-01",
  "anthropic-beta": "oauth-2025-04-20",
  "content-type": "application/json",
  "content-length": String(Buffer.byteLength(body)),
});

async function callModel(text: string, to = "/v1/messages?beta=true", extra?: object, gzip?: number): Promise<{ status: number; text?: string; model?: string }> {
  const plain = messages(text, extra);
  const body = gzip === undefined ? plain : zlib.gzipSync(plain + " ".repeat(gzip));
  const headers = { ...claudeHeaders(body), ...(gzip === undefined ? {} : { "content-encoding": "gzip" }) };
  const res = await answer(request(inGuest(env.ANTHROPIC_BASE_URL), { method: "POST", path: to, headers }), body);
  try {
    const answered = JSON.parse(res.text);
    return { status: res.status, text: answered.content?.[0]?.text, model: answered.model };
  } catch {
    return { status: res.status };
  }
}

async function model(text: string, to?: string, extra?: object, gzip?: number) {
  const res = await callModel(text, to, extra, gzip);
  say({ step: "model", status: res.status, ...(res.text === undefined ? {} : { text: res.text }) });
}

async function around(tunnel: net.Socket, to: string): Promise<number> {
  const body = messages("round the forwarder");
  const res = await answer(http.request({ createConnection: () => tunnel, method: "POST", path: "/v1/messages", headers: { host: to, ...claudeHeaders(body) } }), body);
  return res.status;
}

const servers = new Map<string, ReturnType<typeof mcpClient>>();
let turns = 0;
let lastText = "";
let keepToLimit = true;
const started = Date.now();

if (args.streamJson) {
  let prompt = args.prompt;
  if (prompt === undefined) {
    prompt = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) prompt += chunk;
  }
  if (!prompt.trim()) await cannotStart("Input must be provided either through stdin or as a prompt argument when using --print");
  runPrompt = prompt;
  for (const [flag, file] of [["--settings", args.settings], ["--append-system-prompt-file", args.instructions], ["--mcp-config", args.mcpConfig]] as const) {
    if (file === undefined) continue;
    try {
      readFileSync(file);
    } catch {
      await cannotStart(`${flag}: no such file ${file}`);
    }
  }
  const tools = args.tools ? args.tools.split(",").filter(Boolean) : [];
  const status: Array<{ name: string; status: string }> = [];
  const config = args.mcpConfig ? JSON.parse(readFileSync(args.mcpConfig, "utf8")) : { mcpServers: {} };
  for (const [name, server] of Object.entries<{ url: string }>(config.mcpServers ?? {})) {
    const client = mcpClient(server.url);
    try {
      await client.open();
      tools.push(...(await client.tools()).map((t) => `mcp__${name}__${t}`));
      servers.set(name, client);
      status.push({ name, status: "connected" });
    } catch {
      status.push({ name, status: "failed" });
    }
  }
  if (sessionFile) {
    mkdirSync(path.dirname(sessionFile), { recursive: true });
    appendFileSync(sessionFile, `${JSON.stringify({ role: "user", text: prompt })}\n`);
  }
  say({ type: "system", subtype: "init", cwd: process.cwd(), session_id: sessionFile ? sessionId : "stand-in-session", tools, mcp_servers: status, model: args.model ?? OWN_MODEL });
}

async function turn(prompt: string): Promise<string> {
  if (keepToLimit && turns >= args.maxTurns) {
    say({ type: "result", subtype: "error_max_turns", is_error: true, num_turns: turns, duration_ms: Date.now() - started });
    await end(1);
  }
  turns++;
  const res = await callModel(prompt);
  answeredBy = res.model;
  if (res.status === 404) {
    const said = `There's an issue with the selected model (${args.model ?? OWN_MODEL}). It may not exist or you may not have access to it. Run --model to pick a different model.`;
    say({ type: "assistant", message: { id: "synthetic", type: "message", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: said }] }, parent_tool_use_id: null });
    say({ type: "result", subtype: "success", is_error: true, api_error_status: 404, num_turns: turns, result: said, duration_ms: Date.now() - started });
    await end(1);
  }
  if (res.status !== 200) {
    say({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: turns, duration_ms: Date.now() - started });
    await end(1);
  }
  return res.text ?? "";
}

function writeDeltas(chunks: string[]) {
  const stream = (event: object) => say({ type: "stream_event", event, parent_tool_use_id: null, session_id: sessionId });
  stream({ type: "message_start", message: { id: `msg_stand_in_${turns}`, type: "message", role: "assistant", content: [] } });
  stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  for (const text of chunks) stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
}

let answeredBy: string | undefined;
const message = (content: object[]) => ({ type: "assistant", message: { id: `msg_stand_in_${turns}`, type: "message", role: "assistant", ...(answeredBy ? { model: answeredBy } : {}), content } });

for (const step of script) {
  if ("exit" in step) await end(step.exit);
  if ("model" in step) await model(step.model, step.path, step.extra, step.gzip);
  else if ("connect" in step) await connect(step.connect, step.around === true ? around : undefined);
  else if ("get" in step) await get(step.get);
  else if ("maxTurns" in step) keepToLimit = step.maxTurns !== "ignore";
  else if ("hang" in step) await new Promise(() => setInterval(() => {}, 60_000));
  else if ("waitFor" in step) {
    while (!existsSync(step.waitFor)) await new Promise((resolve) => setTimeout(resolve, 20));
  } else if ("writing" in step) {
    writeDeltas(step.writing);
  } else if ("turn" in step) {
    lastText = await turn(step.turn);
    if (args.partial) writeDeltas([lastText.slice(0, Math.ceil(lastText.length / 2)), lastText.slice(Math.ceil(lastText.length / 2))]);
    say(message([{ type: "text", text: lastText }]));
  } else if ("tool" in step) {
    await turn(`use ${step.name}`);
    const use = `toolu_stand_in_${turns}`;
    const name = `mcp__${step.tool}__${step.name}`;
    say(message([{ type: "tool_use", id: use, name, input: step.arguments ?? {} }]));
    const server = servers.get(step.tool);
    let result: { text: string; isError: boolean; images?: Array<{ data: string; mimeType: string }> };
    if (!server) result = { text: `No such tool available: ${name}`, isError: true };
    else {
      try {
        const answered = await server.call(step.name, step.arguments ?? {});
        const images = (answered?.content ?? []).filter((c: { type: string }) => c.type === "image");
        result = { text: answered?.content?.find((c: { type: string }) => c.type === "text")?.text ?? "", isError: answered?.isError === true, ...(images.length ? { images } : {}) };
      } catch (error) {
        result = { text: String(error), isError: true };
      }
    }
    // With pictures, as Claude Code writes a tool's answer that has some: its text, then each picture.
    const content = result.images ? [{ type: "text", text: result.text }, ...result.images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mimeType, data: i.data } }))] : result.text;
    say({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: use, content, is_error: result.isError }] } });
  } else throw new Error(`no such step: ${JSON.stringify(step)}`);
}
if (sessionFile) appendFileSync(sessionFile, `${JSON.stringify({ role: "assistant", text: lastText })}\n`);
if (args.streamJson) say({ type: "result", subtype: "success", is_error: false, num_turns: turns, result: lastText, duration_ms: Date.now() - started, usage: { input_tokens: 3 * turns, cache_creation_input_tokens: 2, cache_read_input_tokens: 1, output_tokens: turns } });
