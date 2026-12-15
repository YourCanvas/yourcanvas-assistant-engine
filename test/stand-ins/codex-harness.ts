import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import type net from "node:net";
import path from "node:path";
import zlib from "node:zlib";
import { answer, cannotStart, connect, end, env, followed, get, inGuest, mcpClient, request, say, script, type GuestAddress, type SaidLine } from "./guest.ts";

function flags(argv: string[]) {
  const overrides: string[] = [];
  argv.forEach((w, i) => w === "-c" && overrides.push(argv[i + 1]));
  const resume = argv.findIndex((w, i) => w === "resume" && argv[i - 1] !== "-c");
  const model = argv.findIndex((w, i) => w === "-m" && argv[i - 1] !== "-c");
  // The last `-c` of a key wins, as in Codex; a TOML string is read as JSON.
  const effort = overrides.filter((o) => o.startsWith("model_reasoning_effort=")).map((o) => JSON.parse(o.slice("model_reasoning_effort=".length))).at(-1);
  return {
    model: model === -1 ? undefined : argv[model + 1], effort: effort as string | undefined,
    exec: argv[0] === "exec", json: argv.includes("--json"), cd: argv[argv.indexOf("-C") + 1], overrides, stdin: argv.at(-1) === "-",
    ephemeral: argv.includes("--ephemeral"), resume: resume === -1 ? undefined : argv[resume + 1],
  };
}
const args = flags(process.argv.slice(2));
if (!args.exec || !args.json) await cannotStart("the stand-in plays only `codex exec --json`");
if (!args.stdin) await cannotStart("the stand-in takes the prompt only as `-`, from stdin");
let prompt = "";
for await (const chunk of process.stdin.setEncoding("utf8")) prompt += chunk;
if (!prompt.trim()) await cannotStart("No prompt provided via stdin.");

function inCodexHome(name: string): string {
  const file = path.join(env.CODEX_HOME ?? "", name);
  let target: string;
  try {
    target = readlinkSync(file);
  } catch {
    return readFileSync(file, "utf8");
  }
  if (!target.startsWith("/project/")) throw new Error(`${name} links outside the project folder`);
  return readFileSync(path.join(args.cd, target.slice("/project/".length)), "utf8");
}

function config(text: string) {
  const top: Record<string, string> = {};
  const servers: Record<string, string> = {};
  let section: string | undefined;
  for (const line of text.split("\n")) {
    const header = /^\[(.+)\]$/.exec(line.trim());
    if (header) section = header[1];
    const kv = /^([\w.-]+)\s*=\s*"(.*)"$/.exec(line.trim());
    if (!kv) continue;
    const mcp = section && /^mcp_servers\.([\w-]+)$/.exec(section);
    if (!section) top[kv[1]] = kv[2];
    else if (mcp && kv[1] === "url") servers[mcp[1]] = kv[2];
  }
  return { top, servers };
}

let auth: any;
let settings: ReturnType<typeof config>;
try {
  auth = JSON.parse(inCodexHome("auth.json"));
  settings = config(inCodexHome("config.toml"));
} catch (error) {
  await cannotStart(`no usable CODEX_HOME: ${(error as Error).message}`);
}
let ca: string | undefined;
try {
  ca = env.CODEX_CA_CERTIFICATE ? readFileSync(env.CODEX_CA_CERTIFICATE, "utf8") : undefined;
} catch {
  await cannotStart(`CODEX_CA_CERTIFICATE: no such file ${env.CODEX_CA_CERTIFICATE}`);
}
const responses = `${settings!.top.openai_base_url}/responses`;

const thread = args.resume ?? randomUUID();
const sessions = followed(path.join(env.CODEX_HOME ?? "", "sessions"));
let rollout: string | undefined;
let before: SaidLine[] = [];
if (!args.ephemeral) {
  if (args.resume) {
    let found: string | undefined;
    try {
      found = readdirSync(sessions, { recursive: true }).map(String).find((f) => f.endsWith(`-${thread}.jsonl`));
    } catch {
    }
    if (!found) await cannotStart(`Error: thread/resume: thread/resume failed: no rollout found for thread id ${thread} (code -32600)`, true);
    rollout = path.join(sessions, found!);
    before = readFileSync(rollout, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    if (!before.length) await cannotStart(`Error: thread/resume: thread/resume failed: failed to read thread: thread-store internal error: failed to read session metadata ${rollout}`, true);
  } else {
    rollout = path.join(sessions, "2026", "11", "22", `rollout-2026-11-22T08-00-00-${thread}.jsonl`);
    mkdirSync(path.dirname(rollout), { recursive: true });
  }
  appendFileSync(rollout, `${JSON.stringify({ role: "user", text: prompt })}\n`);
}
const said = () => [...before, { role: "user", text: prompt }].map((l) => ({ type: "message", role: l.role, content: [{ type: l.role === "user" ? "input_text" : "output_text", text: l.text }] }));
let lastAnswer = "";
const keyed = auth?.auth_mode === "apikey";
const signed = (standIn = true) => (!standIn ? {} : keyed ? { authorization: `Bearer ${auth.OPENAI_API_KEY}` } : { authorization: `Bearer ${auth.tokens.access_token}`, "chatgpt-account-id": auth.tokens.account_id });

async function fail(message: string): Promise<never> {
  say({ type: "error", message });
  say({ type: "turn.failed", error: { message } });
  return end(1);
}

async function callModel(text: string, to: GuestAddress = inGuest(responses, ca), standIn = true, tools?: object[], method = "POST", input?: object[]): Promise<{ status: number; text?: string; refused?: string }> {
  const body = zlib.zstdCompressSync(Buffer.from(JSON.stringify({
    model: args.model ?? "gpt-stand-in", instructions: "", stream: true, ...(args.effort === undefined ? {} : { reasoning: { effort: args.effort } }), input: input ?? (rollout ? said() : [{ type: "message", role: "user", content: [{ type: "input_text", text }] }]), ...(tools ? { tools } : {}),
  })));
  const res = await answer(request(to, {
    method, path: to.path,
    headers: { ...signed(standIn), "content-type": "application/json", "content-encoding": "zstd", accept: "text/event-stream", "content-length": String(body.length) },
  }), body);
  if (res.status !== 200) return { status: res.status, refused: res.text };
  const done = res.text.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5))).find((e) => e.type === "response.output_item.done");
  return { status: res.status, ...(done ? { text: done.item.content?.[0]?.text } : {}) };
}

/** A client's text frame, masked as a client's must be. */
function maskedFrame(text: string): Buffer {
  const payload = Buffer.from(text);
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const head = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([head, mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]))]);
}

const responseCreate = (tools: object[] = [{ type: "function", name: "exec_command" }], input: object[] = []) => maskedFrame(JSON.stringify({ type: "response.create", model: "gpt-stand-in", tools, input }));

function webSocket(to: GuestAddress, tools?: object[], input?: object[]): Promise<{ status: number; echoed?: boolean; refused?: string }> {
  return new Promise((resolve, reject) => {
    const req = request(to, {
      method: "GET", path: to.path,
      headers: { ...signed(), connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "c3RhbmQtaW4ga2V5IGZvcg==" },
    });
    req.on("upgrade", (res, socket: net.Socket) => {
      const sent = responseCreate(tools, input);
      socket.once("data", (d: Buffer) => {
        socket.destroy();
        let refused: string | undefined;
        if (d[0] === 0x81 && !d.equals(sent)) {
          const short = d[1] & 0x7f;
          const [at, length] = short === 126 ? [4, d.readUInt16BE(2)] : [2, short];
          try {
            const event = JSON.parse(d.subarray(at, at + length).toString("utf8"));
            if (event?.type === "error") refused = String(event.error?.message ?? "");
          } catch {
          }
        }
        resolve({ status: res.statusCode ?? 0, echoed: d.equals(sent), ...(refused ? { refused } : {}) });
      });
      socket.write(sent);
    });
    req.on("response", (res) => (res.resume(), resolve({ status: res.statusCode ?? 0 })));
    req.on("error", reject);
    req.end();
  });
}

say({ type: "thread.started", thread_id: rollout ? thread : "stand-in-thread" });

if (!keyed) {
  const check = inGuest(`${settings!.top.chatgpt_base_url}wham/accounts/check`, ca);
  let workspace;
  try {
    workspace = await answer(request(check, { method: "GET", path: check.path, headers: signed() }));
  } catch (error) {
    await fail(`workspace routing discovery failed: ${(error as Error).message}`);
  }
  let accounts: string[] = [];
  try {
    accounts = JSON.parse(workspace!.text).accounts.map((a: { id: string }) => a.id);
  } catch {
  }
  say({ step: "workspace", status: workspace!.status, accounts });
  if (workspace!.status !== 200 || !accounts.includes(auth.tokens.account_id)) await fail("workspace routing discovery failed");
}

const servers = new Map<string, ReturnType<typeof mcpClient>>();
for (const [name, url] of Object.entries(settings!.servers)) {
  const client = mcpClient(url);
  try {
    await client.open();
    await client.tools();
    servers.set(name, client);
  } catch {
    say({ type: "item.completed", item: { id: `item_mcp_${name}`, type: "error", message: `MCP client for \`${name}\` failed to start` } });
  }
}

say({ type: "turn.started" });
say({ step: "websocket", ...(await webSocket(inGuest(responses, ca))) });

let item = 0;
async function turn(text: string): Promise<string> {
  const res = await callModel(text);
  if (res.status !== 200) await fail(res.refused || `unexpected status ${res.status}`);
  return res.text ?? "";
}

async function toolCall(step: { tool: string; name: string; arguments?: object }) {
  const id = `item_${item++}`;
  const call = { id, type: "mcp_tool_call", server: step.tool, tool: step.name, arguments: step.arguments ?? {} };
  say({ type: "item.started", item: { ...call, result: null, error: null, status: "in_progress" } });
  return async () => {
    const server = servers.get(step.tool);
    try {
      if (!server) throw new Error(`unknown MCP server '${step.tool}'`);
      const answered = await server.call(step.name, step.arguments ?? {});
      const failed = answered?.isError === true;
      say({ type: "item.completed", item: { ...call, result: { content: answered?.content ?? [], structured_content: answered?.structuredContent ?? null }, error: null, status: failed ? "failed" : "completed" } });
    } catch (error) {
      say({ type: "item.completed", item: { ...call, result: null, error: { message: String(error) }, status: "failed" } });
    }
  };
}

for (const step of script) {
  if ("exit" in step) await end(step.exit);
  if ("turn" in step) {
    const text = await turn(step.turn);
    lastAnswer = text;
    say({ type: "item.completed", item: { id: `item_${item++}`, type: "agent_message", text } });
  } else if ("tool" in step) {
    await turn(`use ${step.name}`);
    await (await toolCall(step))();
  } else if ("parallel" in step) {
    await turn("use several tools");
    const finish = [];
    for (const one of step.parallel) finish.push(await toolCall(one));
    await Promise.all(finish.map((f) => f()));
  } else if ("hang" in step) await new Promise(() => setInterval(() => {}, 60_000));
  else if ("model" in step) {
    const to = step.path ? inGuest(`${new URL(responses).origin}${step.path}`, ca) : inGuest(responses, ca);
    const res = await callModel(step.model, to, step.standIn !== false, step.tools, step.method, step.input);
    say({ step: "model", status: res.status, ...(res.text === undefined ? {} : { text: res.text }) });
  } else if ("webSocket" in step) say({ step: "websocket", ...(await webSocket(inGuest(`${new URL(responses).origin}${step.webSocket}`, ca), step.tools, step.input)) });
  else if ("connect" in step) await connect(step.connect);
  else if ("get" in step) await get(step.get);
  else throw new Error(`no such step: ${JSON.stringify(step)}`);
}
for (const server of servers.values()) await server.close();
if (rollout) appendFileSync(rollout, `${JSON.stringify({ role: "assistant", text: lastAnswer })}\n`);
say({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 } });
await end(0);
