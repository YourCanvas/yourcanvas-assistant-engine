import { createHash, randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import tls from "node:tls";
import { runCertificates } from "../../src/throwaway-ca.ts";
import zlib from "node:zlib";
import type { ClaudeKey, ClaudeSignIn } from "../../src/claude-code.ts";
import type { CodexKey, CodexSignIn } from "../../src/codex.ts";

export interface VendorCall {
  method: string;
  path: string;
  signedIn: boolean;
  upgrade?: boolean;
  headerNames: string[];
  connection: number;
  body: any;
}

export interface Refresh {
  harness: "claude code" | "codex" | "opencode";
  at: number;
  outcome: "renewed" | "refused";
  atOnce: number;
}

export type ClaudeAnswer = string | { tool: string; input: object };

export type CodexAnswer = string | { tool: string; input: string | object; namespace?: string };

export type ChatAnswer = string | { tool: string; input: object } | { status: number; body: object; headers?: Record<string, string> };

export const CHAT_PATH = "/api/v1/chat/completions";
export const GO_PATHS = {
  chat: "/inference/go/openai/v1/chat/completions",
  responses: "/inference/go/openai/v1/responses",
  messages: "/inference/go/anthropic/v1/messages",
} as const;

export interface StandInVendor {
  url: string;
  calls: VendorCall[];
  claudeReply: (body: any) => ClaudeAnswer;
  claudeSignIn(): ClaudeSignIn;
  codexReply: (body: any) => CodexAnswer;
  codexSignIn(): CodexSignIn;
  chatReply: (body: any) => ChatAnswer;
  chatUsage: { prompt_tokens: number; completion_tokens: number };
  chatKey(): string;
  goKey(): string;
  openCodeAccount(): { type: "oauth"; methodID: "device"; access: string; refresh: string; expires: number; metadata: Record<string, string> };
  openCodeLifetime: number;
  keySignIn<H extends "claude code" | "codex">(harness: H): H extends "codex" ? CodexKey : ClaudeKey;
  accept(signIn: ClaudeSignIn | CodexSignIn): void;
  webSocket: "refuse" | "echo" | "answer";
  webSocketLimit: boolean;
  limited: Partial<Record<"claude code" | "codex", { resetsAt?: number }>>;
  nearly: Set<"claude code" | "codex">;
  refreshes: Refresh[];
  refuseRefresh: boolean;
  claudeLifetime: number;
  refreshDown: boolean;
  refreshBlocked: boolean;
  holdRefresh?: Promise<void>;
  cut: Set<"workspace" | "webSocket">;
  models: Partial<Record<"claude code" | "codex", string[]>>;
  lists: Partial<Record<"claude code" | "codex" | "openrouter" | "go" | "free" | "local", unknown>>;
  close(): Promise<void>;
}

const secrets = new Set<string>();
const secret = (bytes: number, encoding: "base64url" | "hex" = "base64url") => {
  const random = randomBytes(bytes).toString(encoding);
  secrets.add(random);
  return random;
};
const token = (prefix: string) => `${prefix}${secret(48)}`;
const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (claims: object) => `${b64({ alg: "RS256", typ: "JWT", kid: "stand-in" })}.${b64(claims)}.${secret(64)}`;

export function noVendorSecret(text: string, where: string): void {
  for (const random of secrets)
    if (text.includes(random.slice(0, 16)) || text.includes(random.slice(-16))) throw new Error(`${where} holds a token of the stand-in vendor: ${text.slice(0, 200)}`);
}
export const REFRESH_PATHS = { "claude code": "/v1/oauth/token", codex: "/oauth/token", opencode: "/console/auth/device/token" } as const;
const CLIENT_IDS = { "claude code": "9d1c250a-e61b-44d9-88ed-5944d1962f5e", codex: "app_EMoamEEZ73f0CkXaXp7hrann", opencode: "opencode-cli" };
const CODEX_DAYS = 10;
const WORKSPACE_CHECK = "/backend-api/wham/accounts/check";

function textFrame(text: string): Buffer {
  const header = (fin: boolean, opcode: number, length: number) =>
    length < 126 ? Buffer.from([(fin ? 0x80 : 0) | opcode, length]) : Buffer.from([(fin ? 0x80 : 0) | opcode, 126, length >> 8, length & 0xff]);
  const payload = Buffer.from(text);
  const half = Math.floor(payload.length / 2);
  return Buffer.concat([header(false, 1, half), payload.subarray(0, half), header(true, 0, payload.length - half), payload.subarray(half)]);
}
const RESPONSES = "/backend-api/codex/responses";

const OPENROUTER_LIST = {
  data: [
    { id: "stand-in/model", name: "Stand-in: Model", context_length: 128000, supported_parameters: ["tools", "reasoning"] },
    { id: "stand-in/other", name: "Stand-in: Other", context_length: 64000, supported_parameters: ["tools"] },
    { id: "stand-in/model:free", name: "Stand-in: Model (free)", context_length: 128000, supported_parameters: ["tools"] },
  ],
};
const GO_LIST = {
  object: "list",
  data: ["kimi-k3", "gpt-6-luna", "minimax-m3", "gemini-4-argon"].map((id) => ({ id, object: "model", created: 1795000000, owned_by: "opencode" })),
};
const FREE_LIST = {
  object: "list",
  data: [
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", type: "chat", cost: { text: { input: { price: 2 }, output: { price: 10 } } } },
    { id: "iceman-free", name: "Iceman Free", type: "chat", cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
    { id: "jev-1.13-free", name: "Jev 1.13 Free", type: "decision", cost: { text: { input: { price: 0 } } } },
    { id: "big-pickle", name: "Big Pickle", type: "chat", cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
    { id: "no-price", name: "No price", type: "chat" },
  ],
};
export const OPENCODE_LISTS = { openrouter: "/api/v1/models", go: "/inference/go/v1/models", free: "/inference/v1/models" } as const;
export const LOCAL = { root: "/local/v1", chat: "/local/v1/chat/completions", models: "/local/v1/models" } as const;
const LOCAL_LIST = { object: "list", data: [{ id: "qwen3:8b", object: "model", owned_by: "library" }, { id: "llama3.2:latest", object: "model", owned_by: "library" }] };
export const FREE_CHAT_PATH = "/inference/openai/v1/chat/completions";

const CLAUDE_LIST = {
  data: [
    { type: "model", id: "claude-opus-5-5", display_name: "Claude Opus 5.5", created_at: "2026-09-21T00:00:00Z", lifecycle: "active", line: "opus",
      capabilities: { effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: { supported: true }, max: { supported: true } } } },
    { type: "model", id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5", created_at: "2026-09-21T00:00:00Z", lifecycle: "active", line: "haiku",
      capabilities: { effort: { supported: false, low: { supported: false }, medium: { supported: false }, high: { supported: false }, xhigh: null, max: { supported: false } } } },
  ],
  has_more: false, first_id: "claude-opus-5-5", last_id: "claude-haiku-5-5",
};

function list(answer: unknown, res: http.ServerResponse) {
  if (typeof answer === "number") return void res.writeHead(answer, { "content-type": "application/json" }).end('{"error":"stand-in vendor: no list now"}');
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
}

export async function startStandInVendor({ now, https: secure = false }: { now: () => number; https?: boolean }): Promise<StandInVendor> {
  const accepted = new Set<string>();
  const keys = new Set<string>();
  const codexAccounts = new Map<string, string>();
  const calls: VendorCall[] = [];
  let answered = 0;
  const refreshable = new Map<string, { harness: "claude code" | "codex" | "opencode"; access: string }>();
  let refreshing = 0;

  function claudeTokens() {
    const accessToken = token("sk-ant-oat01-");
    const refreshToken = token("sk-ant-ort01-");
    accepted.add(accessToken);
    refreshable.set(refreshToken, { harness: "claude code", access: accessToken });
    return { accessToken, refreshToken, expiresAt: now() + vendor.claudeLifetime * 1000 };
  }

  function codexTokens(account: string) {
    const auth = { chatgpt_account_id: account, chatgpt_plan_type: "pro", chatgpt_user_id: "user-stand-in", user_id: "user-stand-in" };
    const at = Math.floor(now() / 1000);
    const access_token = jwt({ iss: "https://auth.openai.com", aud: ["https://api.openai.com/v1"], sub: "stand-in", iat: at, exp: at + CODEX_DAYS * 86_400, "https://api.openai.com/auth": auth });
    const refresh_token = token("rt_");
    codexAccounts.set(access_token, account);
    refreshable.set(refresh_token, { harness: "codex", access: access_token });
    return {
      id_token: jwt({ iss: "https://auth.openai.com", aud: ["app_EMoamEEZ73f0CkXaXp7hrann"], sub: "stand-in", email: "owner@stand-in.invalid", iat: at, exp: at + 3600, "https://api.openai.com/auth": auth }),
      access_token,
      refresh_token,
      account_id: account,
    };
  }

  function openCodeTokens() {
    const access = token("oca_");
    const refresh = token("ocr_");
    accepted.add(access);
    refreshable.set(refresh, { harness: "opencode", access });
    return { access, refresh };
  }

  async function refresh(harness: "claude code" | "codex" | "opencode", body: any, res: http.ServerResponse) {
    const atOnce = ++refreshing;
    try {
      await vendor.holdRefresh;
      if (vendor.refreshBlocked) return void res.writeHead(403, { "content-type": "text/html" }).end("<html><title>Just a moment...</title></html>");
      if (vendor.refreshDown) return void res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "temporarily_unavailable" }));
      const known = typeof body?.refresh_token === "string" ? refreshable.get(body.refresh_token) : undefined;
      const fits = body?.grant_type === "refresh_token" && body?.client_id === CLIENT_IDS[harness] && known?.harness === harness;
      vendor.refreshes.push({ harness, at: now(), outcome: fits && !vendor.refuseRefresh ? "renewed" : "refused", atOnce });
      if (!fits || vendor.refuseRefresh) {
        const refusal = harness === "codex"
          ? { error: { message: "Your refresh token has already been used to generate a new access token.", type: "invalid_request_error", code: "refresh_token_reused" } }
          : { error: "invalid_grant", error_description: "Refresh token not found or invalid" };
        res.writeHead(harness === "codex" ? 401 : 400, { "content-type": "application/json" }).end(JSON.stringify(refusal));
        return;
      }
      refreshable.delete(body.refresh_token);
      accepted.delete(known.access);
      if (harness === "opencode") {
        const { access, refresh: next } = openCodeTokens();
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: access, refresh_token: next, expires_in: vendor.openCodeLifetime, org_id: "org_stand_in" }));
        return;
      }
      if (harness === "codex") {
        const account = codexAccounts.get(known.access)!;
        codexAccounts.delete(known.access);
        const { account_id: _, ...tokens } = codexTokens(account);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(tokens));
        return;
      }
      const { accessToken, refreshToken } = claudeTokens();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        token_type: "Bearer", access_token: accessToken, refresh_token: refreshToken, expires_in: vendor.claudeLifetime, scope: body.scope ?? "user:inference",
      }));
    } finally {
      refreshing--;
    }
  }

  const seconds = (ms: number) => String(Math.floor(ms / 1000));
  const claudeQuota = (): Record<string, string> =>
    vendor.nearly.has("claude code") ? { "anthropic-ratelimit-unified-status": "allowed_warning", "anthropic-ratelimit-unified-reset": seconds(now() + 3 * 3600_000), "anthropic-ratelimit-unified-5h-utilization": "0.92" } : {};
  const codexQuota = (): Record<string, string> => ({ "x-codex-primary-used-percent": vendor.nearly.has("codex") ? "93.0" : "12.0", "x-codex-primary-window-minutes": "300" });

  function claudeLimit(res: http.ServerResponse, resetsAt?: number) {
    const reset = resetsAt === undefined ? {} : { "anthropic-ratelimit-unified-reset": seconds(resetsAt), "anthropic-ratelimit-unified-5h-reset": seconds(resetsAt) };
    res.writeHead(429, {
      "content-type": "application/json",
      "anthropic-ratelimit-unified-status": "rejected",
      ...reset,
      "anthropic-ratelimit-unified-representative-claim": "five_hour",
      "anthropic-ratelimit-unified-5h-status": "rejected",
      "anthropic-ratelimit-unified-5h-utilization": "1.0",
      "anthropic-ratelimit-unified-overage-status": "rejected",
    }).end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Error" } }));
  }
  const codexLimitError = (resetsAt?: number) => ({
    type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "pro",
    ...(resetsAt === undefined ? {} : { resets_at: Math.floor(resetsAt / 1000) }), limit_window_minutes: 300,
  });

  function claude(body: any, res: http.ServerResponse) {
    const served = vendor.models["claude code"];
    if (served && !served.includes(body?.model)) {
      return void res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: `model: ${body?.model}` } }));
    }
    const limit = vendor.limited["claude code"];
    if (limit) return claudeLimit(res, limit.resetsAt);
    messages(vendor.claudeReply(body), body, res, claudeQuota());
  }

  function messages(answer: ClaudeAnswer, body: any, res: http.ServerResponse, headers: Record<string, string> = {}) {
    const n = ++answered;
    const block = typeof answer === "string"
      ? { type: "text", text: answer }
      : { type: "tool_use", id: `toolu_stand_in_${n}`, name: answer.tool, input: answer.input };
    const stop = block.type === "tool_use" ? "tool_use" : "end_turn";
    const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const message = { id: `msg_stand_in_${n}`, type: "message", role: "assistant", model: body?.model ?? "stand-in", content: [] as unknown[], stop_reason: null as string | null, stop_sequence: null, usage };
    if (!body?.stream) {
      res.writeHead(200, { "content-type": "application/json", ...headers }).end(JSON.stringify({ ...message, content: [block], stop_reason: stop }));
      return;
    }
    const start = block.type === "tool_use" ? { ...block, input: {} } : { type: "text", text: "" };
    const delta = typeof answer === "string" ? { type: "text_delta", text: answer } : { type: "input_json_delta", partial_json: JSON.stringify(answer.input) };
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", ...headers });
    for (const event of [
      { type: "message_start", message },
      { type: "content_block_start", index: 0, content_block: start },
      { type: "content_block_delta", index: 0, delta },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  }

  function codex(body: any, res: http.ServerResponse) {
    const served = vendor.models.codex;
    if (served && !served.includes(body?.model)) {
      return void res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ detail: `The '${body?.model}' model is not supported when using Codex with a ChatGPT account.` }));
    }
    const limit = vendor.limited.codex;
    if (limit) {
      res.writeHead(429, { "content-type": "application/json", ...codexQuota(), "x-codex-primary-used-percent": "100.0" })
        .end(JSON.stringify({ error: codexLimitError(limit.resetsAt) }));
      return;
    }
    responses(vendor.codexReply(body), res, codexQuota());
  }

  function responses(answer: CodexAnswer, res: http.ServerResponse, headers: Record<string, string> = {}) {
    const n = ++answered;
    const item = typeof answer === "string"
      ? { type: "message", role: "assistant", id: `msg_stand_in_${n}`, content: [{ type: "output_text", text: answer, annotations: [] }] }
      : typeof answer.input === "string"
        ? { type: "custom_tool_call", id: `ctc_stand_in_${n}`, call_id: `call_stand_in_${n}`, name: answer.tool, input: answer.input, status: "completed" }
        : { type: "function_call", id: `fc_stand_in_${n}`, call_id: `call_stand_in_${n}`, name: answer.tool, ...(answer.namespace ? { namespace: answer.namespace } : {}), arguments: JSON.stringify(answer.input), status: "completed" };
    const usage = { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 };
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", ...headers });
    for (const event of [
      { type: "response.created", response: { id: `resp_stand_in_${n}` } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: `resp_stand_in_${n}`, usage } },
    ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  }

  function chat(body: any, res: http.ServerResponse) {
    const answer = vendor.chatReply(body);
    if (refused(answer, res)) return;
    const n = ++answered;
    const base = { id: `chatcmpl-stand-in-${n}`, object: "chat.completion.chunk", created: Math.floor(now() / 1000), model: body?.model ?? "stand-in" };
    const delta = typeof answer === "string"
      ? { role: "assistant", content: answer }
      : { role: "assistant", tool_calls: [{ index: 0, id: `call_stand_in_${n}`, type: "function", function: { name: answer.tool, arguments: JSON.stringify(answer.input) } }] };
    const usage = { ...vendor.chatUsage, total_tokens: vendor.chatUsage.prompt_tokens + vendor.chatUsage.completion_tokens };
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: typeof answer === "string" ? "stop" : "tool_calls" }], usage })}\n\n`);
    res.end("data: [DONE]\n\n");
  }

  function refused(answer: ChatAnswer, res: http.ServerResponse): answer is Extract<ChatAnswer, { status: number }> {
    if (typeof answer !== "object" || !("status" in answer)) return false;
    res.writeHead(answer.status, { "content-type": "application/json", ...answer.headers }).end(JSON.stringify(answer.body));
    return true;
  }

  function go(path: string, body: any, res: http.ServerResponse) {
    if (path === GO_PATHS.chat) return chat(body, res);
    const answer = vendor.chatReply(body);
    if (refused(answer, res)) return;
    if (path === GO_PATHS.responses) return responses(answer, res);
    messages(answer, body, res);
  }

  function signedIn(headers: http.IncomingHttpHeaders): boolean {
    const key = headers["x-api-key"];
    if (typeof key === "string") return keys.has(key);
    const bearer = /^Bearer (.+)$/.exec(headers.authorization ?? "")?.[1];
    if (bearer === undefined) return false;
    if (codexAccounts.has(bearer)) return headers["chatgpt-account-id"] === codexAccounts.get(bearer);
    return accepted.has(bearer);
  }

  const certificates = secure ? runCertificates("stand-in vendor") : undefined;
  const handle = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const path = new URL(req.url ?? "/", "http://stand-in").pathname;
      const ok = signedIn(req.headers) || (path === FREE_CHAT_PATH && req.headers.authorization === "Bearer public");
      let body: any;
      try {
        const raw = Buffer.concat(chunks);
        const plain = req.headers["content-encoding"] === "zstd" ? zlib.zstdDecompressSync(raw) : raw;
        body = plain.length ? JSON.parse(plain.toString("utf8")) : undefined;
      } catch {
        body = undefined;
      }
      calls.push({ method: req.method ?? "", path, signedIn: ok, headerNames: Object.keys(req.headers).sort(), connection: req.socket.remotePort ?? 0, body: Object.values(REFRESH_PATHS).includes(path as never) ? undefined : body });
      if (req.method === "POST" && path === REFRESH_PATHS["claude code"]) return void refresh("claude code", body, res);
      if (req.method === "POST" && path === REFRESH_PATHS.codex) return void refresh("codex", body, res);
      if (req.method === "POST" && path === REFRESH_PATHS.opencode) return void refresh("opencode", body, res);
      if (req.method === "GET" && path === OPENCODE_LISTS.free) return list(vendor.lists.free ?? FREE_LIST, res);
      if (req.method === "GET" && path === LOCAL.models) return list(vendor.lists.local ?? LOCAL_LIST, res);
      if (req.method === "POST" && path === LOCAL.chat) return chat(body, res);
      if (!ok) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "stand-in vendor: not the sign-in it issued" } }));
        return;
      }
      if (req.method === "POST" && path === "/v1/messages") return claude(body, res);
      if (req.method === "POST" && path === "/v1/messages/count_tokens") return void res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":12}');
      if (req.method === "POST" && path === RESPONSES) return codex(body, res);
      if (req.method === "POST" && (path === CHAT_PATH || path === FREE_CHAT_PATH)) return chat(body, res);
      if (req.method === "POST" && (Object.values(GO_PATHS) as string[]).includes(path)) return go(path, body, res);
      if (req.method === "GET" && path === "/backend-api/codex/models") return list(vendor.lists.codex ?? { models: [] }, res);
      if (req.method === "GET" && path === "/v1/models") return list(vendor.lists["claude code"] ?? CLAUDE_LIST, res);
      if (req.method === "GET" && path === OPENCODE_LISTS.openrouter) return list(vendor.lists.openrouter ?? OPENROUTER_LIST, res);
      if (req.method === "GET" && path === OPENCODE_LISTS.go) return list(vendor.lists.go ?? GO_LIST, res);
      if (req.method === "GET" && path === WORKSPACE_CHECK) {
        if (vendor.cut.has("workspace")) return void (res.writeHead(200, { "content-type": "application/json", "content-length": "500" }), res.write('{"accounts":'), setImmediate(() => res.destroy()));
        const account = req.headers["chatgpt-account-id"];
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          accounts: [{ id: account, workspace_backend_origin: "NO_CONSTRAINT", account_routing_override: "NO_CONSTRAINT", plan_type: "pro", structure: "personal" }],
          account_ordering: [account],
          default_account_id: account,
        }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "stand-in vendor: not here" } }));
    });
  };
  const server = certificates ? https.createServer({ cert: certificates.cert, key: certificates.key }, handle) : http.createServer(handle);
  const trusted = tls.getCACertificates("default");
  if (certificates) tls.setDefaultCACertificates([...trusted, certificates.authority]);
  server.on("upgrade", (req: http.IncomingMessage, socket: import("node:net").Socket, head: Buffer) => {
    const path = new URL(req.url ?? "/", "http://stand-in").pathname;
    const ok = signedIn(req.headers);
    calls.push({ method: req.method ?? "", path, signedIn: ok, upgrade: true, headerNames: Object.keys(req.headers).sort(), connection: req.socket.remotePort ?? 0, body: undefined });
    socket.on("error", () => socket.destroy());
    if (ok && vendor.cut.has("webSocket")) return void (socket.write("HTTP/1.1 426 Upgrade Required\r\ncontent-length: 100\r\n\r\nhalf"), setImmediate(() => socket.destroy()));
    if (ok && vendor.webSocketLimit && vendor.limited.codex) {
      const body = JSON.stringify({ error: codexLimitError(vendor.limited.codex.resetsAt) });
      socket.end(`HTTP/1.1 429 Too Many Requests\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
      return;
    }
    if (!ok || path !== RESPONSES || vendor.webSocket === "refuse") {
      socket.end(`HTTP/1.1 ${ok ? 426 : 401} ${ok ? "Upgrade Required" : "Unauthorized"}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
      return;
    }
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
    if (vendor.webSocket === "answer") {
      const limit = vendor.limited.codex;
      const event = limit
        ? { type: "error", status: 429, error: codexLimitError(limit.resetsAt), headers: { ...codexQuota(), "x-codex-primary-used-percent": "100.0" } }
        : { type: "codex.rate_limits", rate_limits: { primary: { used_percent: vendor.nearly.has("codex") ? 93 : 12, window_minutes: 300 } } };
      socket.once("data", () => socket.write(textFrame(JSON.stringify(event))));
      socket.on("end", () => socket.end()); // an upgraded socket is half-open: end it with the forwarder's side
      return;
    }
    if (head.length) socket.write(head);
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const vendor: StandInVendor = {
    url: `${certificates ? "https" : "http"}://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    claudeReply: () => "ready",
    refreshes: [],
    refuseRefresh: false,
    refreshDown: false,
    refreshBlocked: false,
    claudeLifetime: 8 * 3600,
    claudeSignIn() {
      return {
        claudeAiOauth: {
          ...claudeTokens(),
          scopes: ["user:inference", "user:profile", "user:sessions:claude_code"],
          subscriptionType: "max",
          rateLimitTier: "default_claude_max_20x",
        },
      };
    },
    codexReply: () => "ready",
    chatReply: () => "ready",
    chatUsage: { prompt_tokens: 1, completion_tokens: 1 },
    chatKey() {
      const key = `sk-or-v1-${secret(32, "hex")}`;
      accepted.add(key);
      return key;
    },
    openCodeLifetime: 3600,
    openCodeAccount() {
      const { access, refresh } = openCodeTokens();
      return { type: "oauth", methodID: "device", access, refresh, expires: now() + vendor.openCodeLifetime * 1000, metadata: { server: "https://console.stand-in.invalid", accountID: "acc_stand_in", email: "owner@stand-in.invalid", orgID: "org_stand_in", orgName: "Stand-in" } };
    },
    goKey() {
      const key = `oc_sk_${randomBytes(6).toString("hex")}_${secret(32)}`;
      accepted.add(key);
      keys.add(key);
      return key;
    },
    keySignIn(harness) {
      if (harness === "codex") {
        const key = token("sk-proj-");
        accepted.add(key);
        return { auth_mode: "apikey", OPENAI_API_KEY: key } as never;
      }
      const key = token("sk-ant-api03-");
      keys.add(key);
      return { primaryApiKey: key } as never;
    },
    accept(signIn) {
      if ("claudeAiOauth" in signIn) accepted.add(signIn.claudeAiOauth.accessToken);
      else codexAccounts.set(signIn.tokens.access_token, signIn.tokens.account_id);
    },
    webSocket: "refuse",
    webSocketLimit: false,
    limited: {},
    nearly: new Set(),
    cut: new Set(),
    models: {},
    lists: {},
    codexSignIn() {
      return { auth_mode: "chatgpt", tokens: codexTokens(randomUUID()), last_refresh: new Date(now()).toISOString() };
    },
    close: () => new Promise<void>((resolve) => {
      if (certificates) tls.setDefaultCACertificates(trusted);
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
  return vendor;
}
