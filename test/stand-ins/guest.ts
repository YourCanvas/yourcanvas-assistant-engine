import { readlinkSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import path from "node:path";

export const env = process.env;
const sockets: Record<string, string | undefined> = {
  "127.0.0.1:3128": env.YCE_STAND_IN_FILTER,
  "127.0.0.1:8317": env.YCE_STAND_IN_FORWARDER,
};
export const say = (line: object) => process.stdout.write(`${JSON.stringify(line)}\n`);
/** Ends with `code` once stdout and stderr are written out (a pipe is written asynchronously on macOS). */
export const end = (code: number): Promise<never> =>
  new Promise(() => process.stdout.write("", () => process.stderr.write("", () => process.exit(code))));

export const script: any[] = JSON.parse(env.YCE_STAND_IN_SCRIPT ?? "[]");

const folders: Record<string, string> = JSON.parse(env.YCE_STAND_IN_FOLDERS ?? "{}");
const onHost = (guestPath: string) => {
  for (const [inGuest, host] of Object.entries(folders)) if (guestPath === inGuest || guestPath.startsWith(`${inGuest}/`)) return host + guestPath.slice(inGuest.length);
  return guestPath;
};

export function followed(hostPath: string): string {
  let at = "/";
  for (const part of hostPath.split("/").filter(Boolean)) {
    let next = path.join(at, part);
    for (let hops = 0; hops < 8; hops++) {
      let target: string;
      try {
        target = readlinkSync(next);
      } catch {
        break;
      }
      next = target.startsWith("/") ? onHost(target) : path.join(path.dirname(next), target);
    }
    at = next;
  }
  return at;
}

export interface SaidLine {
  role: "user" | "assistant";
  text: string;
}

export interface GuestAddress {
  socketPath: string;
  host: string;
  path: string;
  tls?: { ca: string | undefined };
}

export function inGuest(address: string | undefined, ca?: string): GuestAddress {
  const url = new URL(address ?? "http://nowhere.invalid");
  const socketPath = sockets[`${url.hostname}:${url.port}`];
  if (!socketPath) throw new Error(`the guest cannot reach ${url.host}`);
  return { socketPath, host: url.host, path: `${url.pathname}${url.search}`, ...(url.protocol === "https:" ? { tls: { ca } } : {}) };
}

export function request(to: GuestAddress, options: http.RequestOptions & { path: string }): http.ClientRequest {
  const headers = { host: to.host, ...options.headers };
  if (!to.tls) return http.request({ ...options, socketPath: to.socketPath, headers });
  const hostname = to.host.replace(/:\d+$/, "");
  return https.request({ ...options, socketPath: to.socketPath, headers, ca: to.tls.ca, host: hostname, servername: "", agent: false });
}

export interface Answer {
  status: number;
  text: string;
  headers: http.IncomingHttpHeaders;
}

export function answer(req: http.ClientRequest, body?: string | Buffer): Promise<Answer> {
  return new Promise((resolve, reject) => {
    req.on("response", (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

export async function connect(to: string, around?: (tunnel: net.Socket, to: string) => Promise<number>) {
  const { socketPath } = inGuest(env.HTTPS_PROXY);
  const req = http.request({ socketPath, method: "CONNECT", path: to, headers: { host: to } });
  const { status, socket } = await new Promise<{ status: number; socket?: net.Socket }>((resolve, reject) => {
    req.on("connect", (res, socket) => resolve({ status: res.statusCode ?? 0, socket }));
    req.on("response", (res) => (res.resume(), resolve({ status: res.statusCode ?? 0 })));
    req.on("error", reject);
    req.end();
  });
  say({ step: "connect", to, status });
  if (!socket) return;
  if (around && status === 200) say({ step: "around", status: await around(socket, to) });
  socket.destroy();
}

export async function get(url: string) {
  const { socketPath } = inGuest(env.HTTP_PROXY);
  const res = await answer(http.request({ socketPath, method: "GET", path: url, headers: { host: new URL(url).host } }));
  say({ step: "get", status: res.status });
}

export function mcpClient(url: string) {
  const to = inGuest(url);
  let session: string | undefined;
  let id = 0;
  const headers = () => ({ "mcp-protocol-version": "2025-06-18", ...(session ? { "mcp-session-id": session } : {}) });
  async function send(message: object): Promise<any> {
    const body = JSON.stringify(message);
    const res = await answer(request(to, {
      method: "POST", path: to.path,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "content-length": String(Buffer.byteLength(body)), ...headers() },
    }), body);
    if (typeof res.headers["mcp-session-id"] === "string") session = res.headers["mcp-session-id"];
    if (res.status >= 400) throw new Error(`MCP answered ${res.status}: ${res.text}`);
    if (!res.text) return undefined;
    const data = String(res.headers["content-type"]).includes("text/event-stream")
      ? res.text.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5)))
      : [JSON.parse(res.text)];
    return data.find((m) => m.id === (message as { id?: number }).id);
  }
  const call = async (method: string, params: object = {}) => {
    const reply = await send({ jsonrpc: "2.0", id: ++id, method, params });
    if (reply?.error) throw new Error(reply.error.message);
    return reply?.result;
  };
  return {
    async open() {
      await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stand-in harness", version: "0.0.0" } });
      await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    },
    tools: async () => ((await call("tools/list")).tools as Array<{ name: string }>).map((t) => t.name),
    call: (name: string, args: object) => call("tools/call", { name, arguments: args }),
    async close() {
      if (session) await answer(request(to, { method: "DELETE", path: to.path, headers: headers() }));
    },
  };
}

export function cannotStart(why: string, own = false): Promise<never> {
  process.stderr.write(`${own ? "" : "Error: "}${why}\n`);
  return end(1);
}
