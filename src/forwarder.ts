// Codex refuses a model address that is not HTTPS: for Codex the same socket also serves TLS, with the run's
// throw-away certificate (src/throwaway-ca.ts). A vendor it cannot reach is a 502, also for a WebSocket: Codex retries
// a dropped connection without limit. The guest never holds the real sign-in or the connection engine's token.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import zlib from "node:zlib";
import { rmSync } from "node:fs";
import type { Provider } from "./providers/provider.ts";
import { hostOf, refusedByGuard, type ModelAddressGuard } from "./model-address.ts";
import { record } from "./providers/values.ts";
import { refusedHere, sseMessages, watchToolCalls, type SeenToolCall } from "./tool-calls.ts";
import { refusedMedia, refusedVendorTool } from "./vendor-tools.ts";

const MAX_LOOKED_AT = 1024 * 1024;
const TLS_HANDSHAKE = 0x16;
const POLICY_VIOLATION = Buffer.from([0x03, 0xf0]);

function webSocketMessages(message: (text: string) => void): (chunk: Buffer) => void {
  let buffered = Buffer.alloc(0);
  let skip = 0;
  let parts: Buffer[] | undefined;
  let size = 0;
  let lost = false;
  return (chunk) => {
    if (lost) return;
    if (skip) {
      const n = Math.min(skip, chunk.length);
      skip -= n;
      chunk = chunk.subarray(n);
    }
    buffered = Buffer.concat([buffered, chunk]);
    for (;;) {
      if (skip || buffered.length < 2) return;
      const [first, second] = buffered;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      if (first & 0x70 || second & 0x80) return void (lost = true); // an extension, or a masked frame: not a server's plain frame
      let length = second & 0x7f;
      let at = 2;
      if (length === 126) {
        if (buffered.length < 4) return;
        length = buffered.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (buffered.length < 10) return;
        const big = buffered.readBigUInt64BE(2);
        length = big > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(big);
        at = 10;
      }
      if (opcode >= 8) {
        // A control frame: never part of a message.
        if (buffered.length < at + length) return;
        buffered = buffered.subarray(at + length);
        continue;
      }
      if (opcode === 1 || opcode === 2) [parts, size] = [opcode === 1 ? [] : undefined, 0];
      else if (opcode !== 0) return void (lost = true);
      size += length;
      if (size > MAX_LOOKED_AT) parts = undefined;
      if (!parts) {
        const n = Math.min(length, buffered.length - at);
        skip = length - n;
        buffered = buffered.subarray(at + n);
      } else {
        if (buffered.length < at + length) return;
        parts.push(buffered.subarray(at, at + length));
        buffered = buffered.subarray(at + length);
      }
      if (fin) {
        if (parts) message(Buffer.concat(parts).toString("utf8"));
        parts = undefined;
      }
    }
  };
}

const MAX_MODEL_CALL_BYTES = 64 * 1024 * 1024;

export const OWN_REFUSAL = "The engine's forwarder ";

const TOOLS_LATE_MOST = 3;

const offered = (call: unknown): string[] => {
  const tools = record(call)?.tools;
  return Array.isArray(tools) ? tools.flatMap((t) => [record(t)?.name, record(record(t)?.function)?.name]).filter((n): n is string => typeof n === "string") : [];
};

const vendorToolRefusal = (kind: string) =>
  `The engine's forwarder refuses this model call: it asks the vendor to run its own tool "${kind}", which this run's settings do not allow.`;

const mediaRefusal = (kind: string) =>
  `The engine's forwarder refuses this model call: its "${kind}" asks the vendor to fetch an image or file from an address or a stored file. Media passes only inline in the call.`;

const refusedByPolicy = (provider: Provider, call: unknown, vendorTools: readonly string[]): string | undefined => {
  const kind = refusedVendorTool(provider, call, vendorTools);
  if (kind) return vendorToolRefusal(kind);
  const media = refusedMedia(call);
  return media ? mediaRefusal(media) : undefined;
};

const serverFrame = (opcode: number, payload: Buffer) => {
  const head = payload.length < 126 ? Buffer.from([0x80 | opcode, payload.length])
    : payload.length < 65536 ? Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff])
    : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(payload.length)); return b; })()]);
  return Buffer.concat([head, payload]);
};

/** Codex sends its requests as text and no compression is agreed: what it cannot read is refused. */
function guestGate(check: (text: string) => string | undefined, pass: (bytes: Buffer) => void, refuse: (why: string) => void): (chunk: Buffer) => void {
  let buffered = Buffer.alloc(0);
  let held: Buffer[] = [];
  let text: Buffer[] = [];
  let size = 0;
  let kind: number | undefined;
  let done = false;
  const stop = (why: string) => {
    done = true;
    refuse(why);
  };
  return (chunk) => {
    if (done) return;
    buffered = Buffer.concat([buffered, chunk]);
    for (;;) {
      if (buffered.length < 2) return;
      const [first, second] = buffered;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      if (first & 0x70 || !(second & 0x80)) return stop("The engine's forwarder passes on only plain, masked WebSocket frames.");
      let length = second & 0x7f;
      let at = 2;
      if (length === 126) {
        if (buffered.length < 4) return;
        length = buffered.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (buffered.length < 10) return;
        const big = buffered.readBigUInt64BE(2);
        length = big > BigInt(MAX_MODEL_CALL_BYTES) ? MAX_MODEL_CALL_BYTES + 1 : Number(big);
        at = 10;
      }
      if (size + length > MAX_MODEL_CALL_BYTES) return stop("The engine's forwarder passes on no message this large.");
      if (buffered.length < at + 4 + length) return;
      const mask = buffered.subarray(at, at + 4);
      const frame = buffered.subarray(0, at + 4 + length);
      const payload = Buffer.from(buffered.subarray(at + 4, at + 4 + length));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      buffered = buffered.subarray(at + 4 + length);
      if (opcode >= 8) {
        pass(frame);
        continue;
      }
      if (opcode === 1 || opcode === 2) {
        if (kind !== undefined) return stop("The engine's forwarder passes on only whole WebSocket messages.");
        kind = opcode;
      } else if (opcode !== 0 || kind === undefined) return stop("The engine's forwarder passes on only whole WebSocket messages.");
      if (kind !== 1) return stop("The engine's forwarder passes on only text messages on this WebSocket.");
      held.push(frame);
      text.push(payload);
      size += length;
      if (!fin) continue;
      const why = check(Buffer.concat(text).toString("utf8"));
      if (why) return stop(why);
      for (const f of held) pass(f);
      [held, text, size, kind] = [[], [], 0, undefined];
    }
  };
}

/** Headers that belong to one hop, or that would carry a credential of the guest's past the swap. */
const DROPPED = ["connection", "keep-alive", "proxy-authorization", "proxy-connection", "te", "trailer", "upgrade", "x-api-key", "x-goog-api-key"];

export const TOOL_PATHS = { "connection-engine": "/mcp/connection-engine", "assistant-engine": "/mcp/assistant-engine" } as const;

const MAX_TOOL_REQUEST_BYTES = 4 * 1024 * 1024;

export interface ForwarderTools {
  connectionEngine?: {
    url: string;
    authorization: string;
    seen(call: SeenToolCall): void;
    refuse(call: Omit<SeenToolCall, "answer">): string | undefined;
    keyed?(body: string): string | undefined;
    lost(): void;
  };
  assistantEngine(req: http.IncomingMessage, res: http.ServerResponse): void;
}

export interface Credential {
  authorization?: string;
  apiKey?: string;
  account?: string;
}

interface ForwarderOptions {
  socket: string;
  provider: Provider;
  vendor: string;
  model?: string;
  guard?: ModelAddressGuard;
  addressRefused?(why: string): void;
  standIn: Credential;
  real: () => Credential | undefined;
  tls?: { cert: string; key: string };
  tools?: ForwarderTools;
  limit: ForwarderLimit;
  vendorTools: readonly string[];
  effort: (effort: string) => void;
  only?: string;
  calls?: { most: number; past(): void };
  notPassed(why: string): void;
  first?(call: unknown): string | undefined;
  /**
   * For a harness that calls its model before its MCP servers are connected (OpenCode): a call without them is
   * answered 503 with `retry-after: 1`, which it retries afresh.
   */
  offers?: { engines: string[]; late(): void; passes?(call: unknown): boolean };
}

interface ForwarderLimit {
  backAt(): number | undefined;
  reached(backAt: number | undefined): void;
  nearly(): void;
}

interface Forwarder {
  close(): Promise<void>;
}

const clientOf = (url: URL) => (url.protocol === "https:" ? https : http);

function rawAnswer(socket: net.Socket, status: number, headers: Record<string, string>, body: Buffer | string) {
  const head = Object.entries({ ...headers, "content-length": String(Buffer.byteLength(body)), connection: "close" }).map(([k, v]) => `${k}: ${v}\r\n`).join("");
  socket.end(Buffer.concat([Buffer.from(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ""}\r\n${head}\r\n`, "latin1"), Buffer.from(body)]));
}

function decoded(body: Buffer, encoding: string | undefined): Buffer | undefined {
  const bound = { maxOutputLength: MAX_MODEL_CALL_BYTES };
  try {
    switch (encoding ?? "identity") {
      case "identity": return body;
      case "gzip": return zlib.gunzipSync(body, bound);
      case "deflate": return zlib.inflateSync(body, bound);
      case "br": return zlib.brotliDecompressSync(body, bound);
      case "zstd": return zlib.zstdDecompressSync(body, bound);
      default: return undefined;
    }
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw new TooLarge();
    throw error;
  }
}

class TooLarge extends Error {}

export async function startForwarder({ socket, provider: speaks, vendor, model, guard, addressRefused: refusedAddress, standIn, real, tls: served, tools, limit, vendorTools, effort, only, calls, notPassed, first, offers }: ForwarderOptions): Promise<Forwarder> {
  const base = new URL(vendor);
  const person = model === undefined ? undefined : new URL(model);
  let firstCall = false;
  let counted = 0;
  let late: number | undefined = offers ? 0 : undefined;
  const shapeOf = (call: string): Provider => speaks.shapes?.find((shape) => shape.modelCalls.has(call)) ?? speaks;
  const refusal = (type: string, message: string, p = speaks) => JSON.stringify(p.refusal(type, message));
  const carried = (call: unknown, p = speaks) => {
    const sent = call !== null && typeof call === "object" && !Array.isArray(call) ? p.effortSent(call as Record<string, unknown>) : undefined;
    if (sent !== undefined) effort(sent);
  };
  const refuse = (res: http.ServerResponse, status: number, type: string, message: string, p = speaks) =>
    res.writeHead(status, { "content-type": "application/json" }).end(refusal(type, message, p));
  const otherModel = (call: Record<string, unknown>, p: Provider): string | undefined => {
    if (only === undefined || !p.modelsNamed) return undefined;
    for (const named of p.modelsNamed(call)) {
      if (named === only) continue;
      if (typeof named === "string" && named.startsWith(`${only}:`)) {
        return `The engine's forwarder refuses this model call: it asks for "${only}" with "${named.slice(only.length)}", a variant this run may not use.`;
      }
      return "The engine's forwarder refuses this model call: it asks for another model than this run's.";
    }
    return undefined;
  };
  const open = new Set<net.Socket>();
  const track = (s: net.Socket) => (open.add(s), s.once("close", () => open.delete(s)));
  const agents = { http: new http.Agent({ keepAlive: true }), https: new https.Agent({ keepAlive: true }) };
  const agentOf = (url: URL) => (url.protocol === "https:" ? agents.https : agents.http);
  const watch = tools?.connectionEngine && watchToolCalls(tools.connectionEngine.seen);
  let closing = false;

  function askAfterSession(ce: NonNullable<ForwarderTools["connectionEngine"]>, session: string | string[] | undefined) {
    if (typeof session !== "string") return ce.lost();
    const url = new URL(ce.url);
    const headers = { host: url.host, authorization: ce.authorization, accept: "text/event-stream", "mcp-session-id": session };
    const ask = clientOf(url).request({ protocol: url.protocol, hostname: url.hostname, port: url.port, method: "GET", path: url.pathname, headers, agent: agentOf(url) }, (answer) => {
      answer.destroy();
      if (answer.statusCode === 404 && !closing) ce.lost();
    });
    ask.on("socket", track);
    ask.on("error", () => !closing && ce.lost());
    ask.end();
  }

  function connectionEngineTools(req: http.IncomingMessage, res: http.ServerResponse, ce: NonNullable<ForwarderTools["connectionEngine"]>, search: string) {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= MAX_TOOL_REQUEST_BYTES) chunks.push(c);
    });
    req.on("end", () => {
      if (size > MAX_TOOL_REQUEST_BYTES) return res.writeHead(413, { "content-type": "application/json" }).end(JSON.stringify({ error: "This request is too large for the engines' tools." }));
      const came = Buffer.concat(chunks);
      const here = req.method === "POST" ? refusedHere(came.toString("utf8"), ce.refuse) : undefined;
      if (here !== undefined) {
        for (const call of here.seen) ce.seen(call);
        return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(here.answer));
      }
      const keyed = req.method === "POST" ? ce.keyed?.(came.toString("utf8")) : undefined;
      const body = keyed === undefined ? came : Buffer.from(keyed, "utf8");
      const calls = req.method === "POST" ? watch!.sent(body.toString("utf8")) : [];
      const url = new URL(ce.url);
      const headers: http.OutgoingHttpHeaders = { ...req.headers, host: url.host, authorization: ce.authorization };
      for (const name of [...DROPPED, "cookie", "content-length", "transfer-encoding"]) delete headers[name];
      if (body.length) headers["content-length"] = String(body.length);
      const up = clientOf(url).request({ protocol: url.protocol, hostname: url.hostname, port: url.port, method: req.method, path: `${url.pathname}${search}`, headers, agent: agentOf(url) }, (answer) => {
        const back = { ...answer.headers };
        for (const name of ["connection", "keep-alive"]) delete back[name];
        res.writeHead(answer.statusCode ?? 502, back);
        if (answer.statusCode === 404 && req.headers["mcp-session-id"] !== undefined) ce.lost();
        const answered = (answer.statusCode ?? 500) < 300;
        answer.on("close", () => {
          if (!closing && (!answer.complete || (answered && calls.some((call) => watch!.waiting(call))))) askAfterSession(ce, req.headers["mcp-session-id"]);
        });
        const sse = String(answer.headers["content-type"] ?? "").includes("text/event-stream");
        const read = sse ? sseMessages((m) => watch!.answered(m)) : undefined;
        let json = "";
        answer.setEncoding("utf8");
        answer.on("data", (c: string) => (read ? read(c) : (json += c)));
        answer.on("end", () => {
          if (read || !json) return;
          try {
            watch!.answered(JSON.parse(json));
          } catch {
          }
        });
        answer.pipe(res);
      });
      up.on("socket", track);
      up.on("error", () => {
        if (!closing) ce.lost();
        if (res.headersSent) res.destroy();
        else res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ error: "The engine's forwarder could not reach the connection engine." }));
      });
      up.end(body);
    });
  }

  function signed(given: http.IncomingHttpHeaders, upgrade = false, p = speaks): http.OutgoingHttpHeaders | undefined {
    const sign = real();
    const where = p.keyHeader ?? (standIn.apiKey !== undefined ? "x-api-key" : "authorization");
    const expected = where === "x-api-key" ? standIn.apiKey : standIn.authorization;
    if (expected === undefined || given[where] !== expected || sign === undefined) return undefined;
    const account = p.accountHeader === undefined ? undefined : given[p.accountHeader];
    if (standIn.account !== undefined && account !== undefined && account !== standIn.account) return undefined;
    const headers: http.OutgoingHttpHeaders = { ...given };
    for (const name of [...DROPPED, "authorization"]) if (!(upgrade && (name === "connection" || name === "upgrade"))) delete headers[name];
    if (p.keyHeader !== undefined) {
      // A sign-in that is a bearer token only (OpenCode's account) goes as a bearer on a shape that takes a key in
      // x-api-key, as its harness itself sends it there.
      const where = p.keyHeader === "x-api-key" && sign.apiKey === undefined ? "authorization" : p.keyHeader;
      const key = where === "x-api-key" ? sign.apiKey : sign.authorization;
      if (key !== undefined) headers[where] = key;
      else if (Object.keys(sign).length > 0) return undefined;
    } else {
      if (sign.authorization !== undefined) headers.authorization = sign.authorization;
      if (sign.apiKey !== undefined) headers["x-api-key"] = sign.apiKey;
    }
    if (sign.account !== undefined && p.accountHeader !== undefined) headers[p.accountHeader] = sign.account;
    return headers;
  }
  function limitIn(headers: http.IncomingHttpHeaders, body: Buffer, p = speaks) {
    const json = () => {
      try {
        return JSON.parse(decoded(body, headers["content-encoding"])?.toString("utf8") ?? "null");
      } catch {
        return undefined;
      }
    };
    const used = p.limitReached(headers, json);
    if (used) limit.reached(used.backAt);
    return used !== undefined;
  }
  /** At a used-up limit the guest gets the engine's own refusal, which its harness does not retry (OpenCode would wait out Go's `retry-after`). */
  function limitAnswer(answer: http.IncomingMessage, back: http.OutgoingHttpHeaders, res: http.ServerResponse, p: Provider) {
    const chunks: Buffer[] = [];
    answer.on("data", (c: Buffer) => chunks.push(c));
    answer.on("end", () => {
      const body = Buffer.concat(chunks);
      if (!limitIn(answer.headers, body, p)) return res.writeHead(429, back).end(body);
      const refused = p.limitRefusal(limit.backAt() ?? Date.now());
      res.writeHead(refused.status ?? 429, { "content-type": "application/json", ...refused.headers }).end(JSON.stringify(refused.body));
    });
    answer.on("error", () => (res.headersSent ? res.destroy() : refuse(res, 502, "api_error", "The engine's forwarder could not reach the model vendor.", p)));
  }
  const belowRoot = (target: URL, p = speaks) => target.pathname === p.modelRoot || target.pathname.startsWith(`${p.modelRoot}/`);
  const notToVendor = "The engine's forwarder passes this run's calls on only to its model address.";
  function onward(target: URL, p = speaks): http.RequestOptions & { url: URL; refused?: string } {
    const root = p.modelRoot;
    const below = person && belowRoot(target, p);
    const url = below ? person : base;
    const path = below ? target.pathname.slice(root.length) : p.vendorRoot !== undefined ? `${p.vendorRoot}${target.pathname.slice(root.length)}` : target.pathname;
    const to = { url, protocol: url.protocol, hostname: hostOf(url), port: url.port, path: `${url.pathname.replace(/\/$/, "")}${path}${target.search}` };
    if (!below || !guard) return to;
    const why = guard.wrongWords(person!);
    return why !== undefined ? { ...to, refused: why } : { ...to, lookup: guard.lookup(person!) };
  }
  const addressRefused = (res: http.ServerResponse, why: string, p = speaks) => {
    (refusedAddress ?? notPassed)(why);
    refuse(res, 502, "api_error", `The engine's forwarder refuses this call. ${why}`, p);
  };
  const REDIRECT = "The model address answered with a redirect, which the engine never follows. Set the address it redirects to.";

  const server = http.createServer((req, res) => {
    let target: URL | undefined;
    try {
      target = new URL(req.url ?? "/", "http://forwarder");
    } catch {
      target = undefined;
    }
    if (tools?.connectionEngine && target?.pathname === TOOL_PATHS["connection-engine"]) {
      return connectionEngineTools(req, res, tools.connectionEngine, target.search);
    }
    if (tools && target?.pathname === TOOL_PATHS["assistant-engine"]) {
      return tools.assistantEngine(req, res);
    }
    const shut = target && speaks.notPassed?.find((n) => n.path.test(target.pathname));
    if (shut) {
      req.resume();
      notPassed(shut.why);
      return refuse(res, 400, "invalid_request_error", `The engine's forwarder refuses this call: ${shut.why}.`);
    }
    if (!target || !speaks.modelCalls.has(`${req.method} ${target.pathname}`)) {
      req.resume();
      return refuse(res, 403, "permission_error", "The engine's forwarder passes on model calls and the engines' tools only.");
    }
    const shape = shapeOf(`${req.method} ${target.pathname}`);
    if (person && !belowRoot(target, shape)) {
      req.resume();
      return refuse(res, 403, "permission_error", notToVendor, shape);
    }
    const headers = signed(req.headers, false, shape);
    if (!headers) {
      req.resume();
      return refuse(res, 401, "authentication_error", "The engine's forwarder passes on a call only with this run's sign-in.", shape);
    }
    const waiting = limit.backAt();
    if (waiting !== undefined) {
      req.resume();
      const refused = shape.limitRefusal(waiting);
      return res.writeHead(refused.status ?? 429, { "content-type": "application/json", ...refused.headers }).end(JSON.stringify(refused.body));
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= MAX_MODEL_CALL_BYTES) chunks.push(c);
    });
    req.on("end", () => {
      if (size > MAX_MODEL_CALL_BYTES) return refuse(res, 413, "request_too_large", "The engine's forwarder passes on no model call this large.", shape);
      const body = Buffer.concat(chunks);
      if (req.method === "POST") {
        let call: unknown;
        try {
          call = JSON.parse(decoded(body, req.headers["content-encoding"] as string | undefined)?.toString("utf8") ?? "");
        } catch (error) {
          if (error instanceof TooLarge) return refuse(res, 413, "request_too_large", "The engine's forwarder passes on no model call this large.", shape);
          call = undefined;
        }
        if (call === undefined) return refuse(res, 400, "invalid_request_error", "The engine's forwarder passes on only a model call it can read.", shape);
        const why = refusedByPolicy(shape, call, vendorTools);
        if (why) return refuse(res, 403, "permission_error", why, shape);
        const other = call !== null && typeof call === "object" && !Array.isArray(call) ? otherModel(call as Record<string, unknown>, shape) : undefined;
        if (other) return refuse(res, 403, "permission_error", other, shape);
        if (late !== undefined && !offers!.passes?.(call)) {
          const names = offered(call);
          if (offers!.engines.every((engine) => names.some((name) => name.startsWith(`${engine}_`)))) late = undefined;
          else {
            if (++late > TOOLS_LATE_MOST) offers!.late();
            return res.writeHead(503, { "content-type": "application/json", "retry-after": "1" })
              .end(refusal("api_error", "The engine's forwarder holds this model call: the engines' tools are not connected yet.", shape));
          }
        }
        const wrong = firstCall ? undefined : first?.(call);
        firstCall = true;
        if (wrong !== undefined) {
          notPassed(wrong);
          return refuse(res, 400, "invalid_request_error", `The engine's forwarder refuses this call: ${wrong}.`, shape);
        }
        carried(call, shape);
      }
      if (calls && req.method === "POST" && !shape.notCounted?.has(`${req.method} ${target.pathname}`)) {
        // Past the run's most: refused in the provider's shape of a used-up limit, which its harness does not retry.
        if (counted >= calls.most) {
          calls.past();
          const refused = shape.limitRefusal(Date.now());
          return res.writeHead(refused.status ?? 429, { "content-type": "application/json", ...refused.headers }).end(JSON.stringify(refused.body));
        }
        counted++;
        res.once("close", () => res.headersSent && res.statusCode >= 300 && counted--);
      }
      forward(body);
    });
    const forward = (body: Buffer) => {
      const workspace = shape.accountCheck !== undefined && target.pathname === shape.accountCheck;
      if (workspace) headers["accept-encoding"] = "identity";
      const { url, refused: notThere, ...to } = onward(target, shape);
      if (notThere !== undefined) return addressRefused(res, notThere, shape);
      headers.host = url.host;
      const up = clientOf(url).request({ ...to, method: req.method, headers, agent: agentOf(url) }, (answer) => {
        if (url === person && (answer.statusCode ?? 0) >= 300 && (answer.statusCode ?? 0) < 400) {
          answer.resume();
          return addressRefused(res, REDIRECT, shape);
        }
        const back = { ...answer.headers };
        for (const name of ["connection", "keep-alive"]) delete back[name];
        if (shape.nearlyUsed(answer.headers)) limit.nearly();
        if (answer.statusCode === 429) return limitAnswer(answer, back, res, shape);
        if (!workspace) {
          res.writeHead(answer.statusCode ?? 502, back);
          answer.pipe(res);
          return;
        }
        const chunks: Buffer[] = [];
        answer.on("data", (c: Buffer) => chunks.push(c));
        answer.on("end", () => {
          let body: Buffer | undefined;
          try {
            body = decoded(Buffer.concat(chunks), answer.headers["content-encoding"]);
          } catch {
            body = undefined;
          }
          if (!body) return refuse(res, 502, "api_error", "The engine's forwarder could not read the vendor's answer to the workspace check.", shape);
          // The harness looks for its own account id in the answer: the stand-in's, in place of the real one, wherever it is.
          const realAccount = headers[shape.accountHeader!] as string;
          const text = body.toString("utf8").split(realAccount).join(standIn.account ?? "");
          for (const name of ["content-encoding", "content-length", "transfer-encoding"]) delete back[name];
          res.writeHead(answer.statusCode ?? 502, { ...back, "content-length": String(Buffer.byteLength(text)) }).end(text);
        });
        answer.on("error", () => (res.headersSent ? res.destroy() : refuse(res, 502, "api_error", "The engine's forwarder could not reach the model vendor.", shape)));
      });
      up.on("socket", track);
      up.on("error", (error) => {
        if (res.headersSent) return res.destroy();
        const why = refusedByGuard(error);
        if (why !== undefined) return addressRefused(res, why, shape);
        refuse(res, 502, "api_error", "The engine's forwarder could not reach the model vendor.", shape);
      });
      up.end(body);
    };
  });
  // An upgrade the vendor does not take is passed back as the vendor answered it: Codex falls back to SSE on a 426.
  server.on("upgrade", (req: http.IncomingMessage, guest: net.Socket, head: Buffer) => {
    track(guest);
    guest.on("error", () => guest.destroy());
    const json = { "content-type": "application/json" };
    let target: URL | undefined;
    try {
      target = new URL(req.url ?? "/", "http://forwarder");
    } catch {
      target = undefined;
    }
    const webSocket = speaks.webSocket;
    if (!webSocket || req.method !== "GET" || target?.pathname !== webSocket.path) {
      return rawAnswer(guest, 403, json, refusal("permission_error", "The engine's forwarder passes on model calls and the engines' tools only."));
    }
    if (person && !belowRoot(target)) return rawAnswer(guest, 403, json, refusal("permission_error", notToVendor));
    const headers = signed(req.headers, true);
    if (!headers) return rawAnswer(guest, 401, json, refusal("authentication_error", "The engine's forwarder passes on a call only with this run's sign-in."));
    const waiting = limit.backAt();
    if (waiting !== undefined) {
      const refused = speaks.limitRefusal(waiting);
      return rawAnswer(guest, refused.status ?? 429, { ...json, ...refused.headers }, JSON.stringify(refused.body));
    }
    // No extension (compression) is agreed, so the forwarder can read the vendor's error event at a used-up limit.
    delete headers["sec-websocket-extensions"];
    const unreachable = () => guest.writable && rawAnswer(guest, 502, json, refusal("api_error", "The engine's forwarder could not reach the model vendor."));
    const { url, refused: notThere, ...to } = onward(target);
    if (notThere !== undefined) {
      (refusedAddress ?? notPassed)(notThere);
      return rawAnswer(guest, 502, json, refusal("api_error", `The engine's forwarder refuses this call. ${notThere}`));
    }
    headers.host = url.host;
    const up = clientOf(url).request({ ...to, method: "GET", headers, agent: agentOf(url) });
    up.on("socket", track);
    up.on("upgrade", (answer, vendorSocket: net.Socket, vendorHead: Buffer) => {
      track(vendorSocket);
      const lines = [];
      for (let i = 0; i < answer.rawHeaders.length; i += 2) lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}\r\n`);
      guest.write(`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage ?? ""}\r\n${lines.join("")}\r\n`, "latin1");
      if (speaks.nearlyUsed(answer.headers)) limit.nearly();
      const look = webSocketMessages((text) => {
        let event: unknown;
        try {
          event = JSON.parse(text);
        } catch {
          return;
        }
        const seen = webSocket.limit(event);
        if (seen.reached) limit.reached(seen.reached.backAt);
        if (seen.nearly) limit.nearly();
      });
      vendorSocket.on("data", look);
      if (vendorHead.length) {
        look(vendorHead);
        guest.write(vendorHead);
      }
      let refused = false;
      let pastMost = false;
      const close = () => {
        vendorSocket.destroy();
        if (!refused) guest.destroy();
      };
      const gate = guestGate(
        (text) => {
          let message: unknown;
          try {
            message = JSON.parse(text);
          } catch {
            return "The engine's forwarder passes on only messages it can read.";
          }
          const why = refusedByPolicy(speaks, message, vendorTools);
          if (why) return why;
          const asks = record(message)?.type === "response.create" && record(message)?.generate !== false;
          if (calls && asks && counted++ >= calls.most) {
            calls.past();
            pastMost = true;
            return "past the run's most model calls";
          }
          carried(message);
          return undefined;
        },
        (bytes) => vendorSocket.write(bytes),
        (why) => {
          refused = true;
          const event = pastMost
            ? { type: "error", status: 429, error: record(speaks.limitRefusal(Date.now()).body)?.error }
            : { type: "error", status: 403, error: { type: "permission_error", message: why } };
          guest.write(serverFrame(1, Buffer.from(JSON.stringify(event))));
          guest.end(serverFrame(8, POLICY_VIOLATION));
          vendorSocket.destroy();
        },
      );
      if (head.length) gate(head);
      vendorSocket.on("error", close);
      guest.on("error", close);
      vendorSocket.on("close", close);
      guest.on("close", close);
      vendorSocket.pipe(guest);
      guest.on("data", gate);
      guest.on("end", () => !refused && vendorSocket.end());
    });
    up.on("response", (answer) => {
      if (url === person && (answer.statusCode ?? 0) >= 300 && (answer.statusCode ?? 0) < 400) {
        answer.resume();
        (refusedAddress ?? notPassed)(REDIRECT);
        return rawAnswer(guest, 502, json, refusal("api_error", `The engine's forwarder refuses this call. ${REDIRECT}`));
      }
      const chunks: Buffer[] = [];
      answer.on("data", (c: Buffer) => chunks.push(c));
      answer.on("end", () => {
        const back: Record<string, string> = {};
        for (const [name, value] of Object.entries(answer.headers)) {
          if (!["connection", "keep-alive", "transfer-encoding", "content-length"].includes(name) && value !== undefined) back[name] = String(value);
        }
        const body = Buffer.concat(chunks);
        if (answer.statusCode === 429) limitIn(answer.headers, body);
        rawAnswer(guest, answer.statusCode ?? 502, back, body);
      });
      answer.on("error", unreachable);
    });
    up.on("error", (error) => {
      const why = refusedByGuard(error);
      if (why !== undefined) (refusedAddress ?? notPassed)(why);
      unreachable();
    });
    up.end();
  });
  server.on("connection", track);

  const context = served && tls.createSecureContext({ cert: served.cert, key: served.key });
  const listener = context
    ? net.createServer((raw) => {
      track(raw);
      raw.on("error", () => raw.destroy());
      raw.once("readable", () => {
        const first = raw.read(1) as Buffer | null;
        if (!first) return raw.destroy();
        raw.unshift(first);
        if (first[0] !== TLS_HANDSHAKE) return server.emit("connection", raw);
        const secure = new tls.TLSSocket(raw, { isServer: true, secureContext: context });
        secure.on("error", () => secure.destroy());
        server.emit("connection", secure);
      });
    })
    : server;
  rmSync(socket, { force: true });
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(socket, () => resolve());
  });
  return {
    close: () =>
      new Promise<void>((resolve) => {
        closing = true;
        listener.close(() => resolve());
        server.closeAllConnections();
        watch?.end();
        for (const s of open) s.destroy();
        agents.http.destroy();
        agents.https.destroy();
        rmSync(socket, { force: true });
      }),
  };
}
