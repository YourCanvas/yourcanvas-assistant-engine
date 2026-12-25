import { PROTOCOL, PROTOCOL_HEADER } from "@yourcanvas/protocol/signing";
import { CODES_SCHEMA } from "../../src/command-socket.ts";
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { readShared } from "@yourcanvas/protocol/bundle";
import http, { type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { Ajv, type ValidateFunction } from "ajv";
import { expireDue, McpRefusal, standInMcp, type AnswerRead, type McpCall, type McpSession } from "./connection-engine-mcp.ts";

const DOCUMENT = JSON.parse(readFileSync(new URL(import.meta.resolve("@yourcanvas/protocol/contracts/openapi.json")), "utf8"));

const ENGINE_REFUSED = "An engine device may not do this. It may only issue and revoke tokens, and read operations, accounts, actions, events, devices and the catalogue.";
const STREAM = Symbol("answered on the response itself");
const CLOCK_WINDOW_MS = 2 * 60_000;
const DEFAULT_TOKEN_EXPIRY_MS = 24 * 3600_000;

export interface StandInKey {
  id: string;
  role: "person" | "engine";
  publicKey: string;
}

export interface StandInToken {
  id: string;
  kind: "run";
  accounts: string[];
  issuedBy: string;
  issuedAt: number;
  expiresAt: number;
  secret: string;
  session: string | null;
  endedWhy: string | null;
  scope?: string;
  person?: true;
  timeZone?: string;
}

export interface SeenRequest {
  method: string;
  path: string;
  device: string | undefined;
  status: number;
}

class Refusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const sha256hex = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const iso = (ms: number) => new Date(ms).toISOString();

/** RFC 8785 for what is signed: an object of strings and whole numbers, its keys sorted by UTF-16 code units. */
function canonical(fields: Record<string, string | number>): string {
  return `{${Object.keys(fields).sort().map((k) => `${JSON.stringify(k)}:${JSON.stringify(fields[k])}`).join(",")}}`;
}

const ajv = new Ajv({ strict: false, validateFormats: false, allErrors: true, code: { optimize: false } });
ajv.addSchema({ ...CODES_SCHEMA, $id: "codes.json" });
ajv.addSchema(DOCUMENT, "protocol");
const schema = (name: string) => ajv.getSchema(`protocol#/components/schemas/${name}`)!;

type Check = () => ValidateFunction;

function compile(described: object): Check {
  let check: ValidateFunction | undefined;
  return () => (check ??= ajv.compile(JSON.parse(JSON.stringify(described).replaceAll('"#/components/', '"protocol#/components/'))));
}

function answers(op: any): Record<string, Check | undefined | "not JSON"> {
  return Object.fromEntries(Object.entries(op.responses ?? {}).map(([status, response]: [string, any]) => {
    if (response.$ref) response = DOCUMENT.components.responses[response.$ref.split("/").at(-1)];
    const json = response.content?.["application/json"];
    return [status, json?.schema ? compile(json.schema) : json || !response.content ? undefined : "not JSON"];
  }));
}

const EVENTS: Record<string, Check> = Object.fromEntries(
  Object.entries(DOCUMENT["x-events"] as Record<string, { schema: object }>).map(([type, e]) => [type, compile(e.schema)]),
);

function mismatch(check: ValidateFunction, data: unknown): string | undefined {
  return check(data) ? undefined : ajv.errorsText(check.errors);
}

const OPERATIONS = Object.entries(DOCUMENT.paths as Record<string, Record<string, any>>).flatMap(([template, ops]) =>
  Object.entries(ops).map(([method, op]) => {
    const names: string[] = [];
    const source = template.replace(/\{(\w+)(\+?)\}/g, (_m, name, rest) => (names.push(name), rest ? "(.+)" : "([^/]+)"));
    const re = new RegExp(`^${source}$`);
    return {
      key: `${method.toUpperCase()} ${template}`,
      method: method.toUpperCase(),
      signed: !(Array.isArray(op.security) && op.security.length === 0),
      forEngine: op["x-engine"] === true,
      success: Number(Object.keys(op.responses).find((s) => /^2/.test(s))),
      answers: answers(op),
      match(pathname: string) {
        const m = re.exec(pathname);
        return m && Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(m[i + 1])]));
      },
    };
  }),
);

export function compileProtocol(): void {
  for (const check of [...OPERATIONS.flatMap((op) => Object.values(op.answers)), ...Object.values(EVENTS)]) if (typeof check === "function") check();
}

export interface StandInConnectionEngine {
  url: string;
  keys: StandInKey[] | undefined;
  tokens: StandInToken[];
  accounts: unknown[];
  operations: unknown[];
  catalogue: Array<{ id: string; added: boolean } & Record<string, unknown>>;
  catalogueProblem: { code: string } & Record<string, unknown> | undefined;
  mcpCatalogue: Array<{ id: string; name: string; address: string; about: string; added: boolean } & Record<string, unknown>>;
  actions: Array<{ id: string } & Record<string, unknown>>;
  requests: SeenRequest[];
  drift: string[];
  mcpCalls: McpCall[];
  mcpSessions: McpSession[];
  warms: Array<{ account: string; operation: string; input: unknown }>;
  answerRead: AnswerRead;
  refuseTool?: (tool: string, args: Record<string, any>) => { text: string; coded?: Record<string, unknown> } | undefined;
  refuseSessions: boolean;
  renders: any[];
  findings: (drawing: any, index: number) => string[];
  render: ((body: any) => Promise<{ drawings: Array<{ findings: string[]; text: string; picture?: string }> }>) | undefined;
  askGate: Promise<void> | undefined;
  answerGate: Promise<void> | undefined;
  imported: Map<string, string>;
  mcpServers: any[];
  testReads: any[];
  answerTestRead: (body: any) => unknown;
  down: boolean;
  cutConnections: number;
  holdCuts: boolean;
  held: Set<Socket>;
  cutHeld(): void;
  restart(): Promise<void>;
  revoke(id: string): Promise<void>;
  emit(type: string, data: unknown): void;
  closeStreams(): void;
  close(): Promise<void>;
}

export async function startStandInConnectionEngine({ now }: { now: () => number }): Promise<StandInConnectionEngine> {
  const nonces = new Set<string>();
  const streams = new Set<ServerResponse>();
  const self = {
    url: "",
    keys: undefined as StandInKey[] | undefined,
    tokens: [] as StandInToken[],
    accounts: [] as unknown[],
    operations: [] as unknown[],
    catalogue: [] as Array<{ id: string; added: boolean } & Record<string, unknown>>,
    catalogueProblem: undefined as ({ code: string } & Record<string, unknown>) | undefined,
    mcpCatalogue: [] as Array<{ id: string; name: string; address: string; about: string; added: boolean } & Record<string, unknown>>,
    actions: [] as Array<{ id: string } & Record<string, unknown>>,
    requests: [] as SeenRequest[],
    drift: [] as string[],
    mcpCalls: [] as McpCall[],
    mcpSessions: [] as McpSession[],
    warms: [] as Array<{ account: string; operation: string; input: unknown }>,
    answerRead: (() => ({ outcome: "verified", output: {} })) as AnswerRead,
    refuseSessions: false,
    renders: [] as any[],
    findings: (() => []) as (drawing: any, index: number) => string[],
    render: undefined as StandInConnectionEngine["render"],
    askGate: undefined as Promise<void> | undefined,
    answerGate: undefined as Promise<void> | undefined,
    imported: new Map<string, string>(),
    mcpServers: [] as any[],
    testReads: [] as any[],
    answerTestRead: ((() => ({ outcome: "verified", output: { items: { list: 2, item: { title: "text(12–40), in 2 of 2" } } }, page: "body\n  ul.list\n    li.item text(30) ×2" })) as (body: any) => unknown),
    down: false,
    cutConnections: 0,
    holdCuts: false,
    held: new Set<Socket>(),
  };
  const conforms = (name: string, data: unknown, where: string) => {
    const why = mismatch(schema(name), data);
    if (why) self.drift.push(`${where} is not a ${name}: ${why}`);
    return !why;
  };
  const mcp = standInMcp(self, now, conforms);
  const revoke = async (token: StandInToken) => {
    token.endedWhy = "revoked";
    await mcp.end(token.id);
  };

  const publicToken = ({ secret, session, issuedAt, expiresAt, ...t }: StandInToken) => {
    const endedWhy = t.endedWhy ?? (now() >= expiresAt ? "expired" : null);
    return { ...t, issuedAt: iso(issuedAt), expiresAt: iso(expiresAt), endedWhy, state: endedWhy ? "ended" : session ? "in use" : "unused" };
  };

  function checkSignature(method: string, target: string, body: Buffer, headers: http.IncomingHttpHeaders): StandInKey {
    const header = (name: string) => (typeof headers[name] === "string" ? (headers[name] as string) : undefined);
    const [id, time, nonce, signature] = ["yce-device", "yce-time", "yce-nonce", "yce-signature"].map(header);
    if (!self.keys) throw new Refusal(503, "The engine has no key list from its host yet.");
    if (!id || !time || !nonce || !signature) throw new Refusal(401, "This request is not signed by a device on the key list.");
    if (header(PROTOCOL_HEADER) !== String(PROTOCOL)) throw new Refusal(409, "This request speaks another protocol.");
    if (!/^\d{1,16}$/.test(time) || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce) || !/^[A-Za-z0-9_-]{86}$/.test(signature)) {
      throw new Refusal(401, "The request's signature headers are malformed.");
    }
    const device = self.keys.find((d) => d.id === id);
    if (!device) throw new Refusal(401, "This device is not on the key list.");
    const bytes = Buffer.from(canonical({ method, path: target, body: sha256hex(body), time: Number(time), nonce, device: id }), "utf8");
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: device.publicKey }, format: "jwk" });
    if (!verify(null, bytes, key, Buffer.from(signature, "base64url"))) throw new Refusal(401, "The signature does not match this request.");
    if (Math.abs(now() - Number(time)) > CLOCK_WINDOW_MS) {
      throw new Refusal(401, "The request's time is too far from the engine's clock. Check the device's clock.");
    }
    if (nonces.has(`${id} ${nonce}`)) throw new Refusal(401, "This request was sent before. Each request needs a new one-time number.");
    nonces.add(`${id} ${nonce}`);
    return device;
  }

  const handlers: Record<string, (ctx: { device: StandInKey; params: Record<string, string>; query: URLSearchParams; body: any; res: ServerResponse }) => unknown> = {
    "POST /tokens": ({ device, body }) => {
      if (!schema("TokenRequest")(body) || body.kind !== "run") throw new Refusal(400, "A token is a run token, for a list of accounts.");
      const known = new Set(self.accounts.map((a: any) => a.id));
      if (!body.accounts.every((a: string) => known.has(a))) throw new Refusal(400, "Give the token a list of accounts, each the id of an account of this engine.");
      const token: StandInToken = {
        id: randomUUID(), kind: body.kind, accounts: [...new Set<string>(body.accounts)], issuedBy: device.id, issuedAt: now(),
        expiresAt: now() + (body.expiresInMs ?? DEFAULT_TOKEN_EXPIRY_MS), secret: `yce_${randomBytes(32).toString("base64url")}`, session: null, endedWhy: null,
        ...(body.scope === undefined ? {} : { scope: body.scope }), ...(body.person ? { person: true as const } : {}),
        ...(body.timeZone === undefined ? {} : { timeZone: body.timeZone }),
      };
      self.tokens.push(token);
      return { ...publicToken(token), token: token.secret };
    },
    "GET /tokens": () => self.tokens.map(publicToken),
    "DELETE /tokens/{id}": async ({ params }) => {
      const token = self.tokens.find((t) => t.id === params.id && t.endedWhy === null);
      if (!token) throw new Refusal(404, "There is no token with this id that has not ended.");
      await revoke(token);
      return publicToken(token);
    },
    "GET /operations": () => self.operations,
    "POST /accounts/{id}/operations/{operation}/warm": ({ params, body }) => (self.warms.push({ account: params.id!, operation: params.operation!, input: body.input }), {}),
    "POST /render": ({ body }) => {
      if (!schema("RenderRequest")(body) || body.drawings.length > 6) throw new Refusal(400, "A render request is a look and one to six drawings.");
      self.renders.push(body);
      if (self.render) return self.render(body);
      return { drawings: body.drawings.map((d: any, i: number) => ({ findings: self.findings(d, i), text: d.label ?? "", ...(body.picture ? { picture: PNG } : {}) })) };
    },
    "GET /accounts": () => self.accounts,
    "POST /packages/shared": ({ device, body }) => {
      if (device.role === "engine" && body.address !== undefined) throw new Refusal(400, "An engine gives a shared source's file, never its address.");
      let shared;
      try {
        shared = readShared(Buffer.from(String(body.file), "utf8"));
      } catch (error) {
        throw new Refusal(422, (error as Error).message);
      }
      const there = self.imported.get(shared.id);
      return {
        id: shared.id, name: shared.pkg.source.name, kind: shared.pkg.kind, addresses: [],
        operations: shared.pkg.operations.map((o) => ({ id: o.id, title: o.manifest.title, effect: o.manifest.effect })),
        have: there === undefined ? "no" : there === body.file ? "same" : "other",
      };
    },
    "GET /mcp-servers": () => self.mcpServers,
    "POST /test-reads": ({ body }) => (self.testReads.push(body), self.answerTestRead(body)),
    "GET /catalogue": () => ({ from: "test", sources: self.catalogue, mcpServers: self.mcpCatalogue, ...(self.catalogueProblem ? { problem: self.catalogueProblem } : {}) }),
    "GET /actions": ({ query }) => {
      expireDue(self.actions, now());
      const status = query.get("status")?.split(",");
      const since = query.has("since") ? Date.parse(query.get("since")!) : -Infinity;
      return self.actions.filter((a) => (!status || status.includes(String(a.status))) && Date.parse(String(a.askedAt)) >= since);
    },
    "GET /actions/{id}": ({ params }) => {
      expireDue(self.actions, now());
      const action = self.actions.find((a) => a.id === params.id);
      if (!action) throw new Refusal(404, "There is no action with this id.");
      return action;
    },
    "GET /events": ({ res }) => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write(": open\n\n");
      streams.add(res);
      res.on("close", () => streams.delete(res));
      return STREAM;
    },
  };

  const server = http.createServer(async (req, res) => {
    if (self.held.has(req.socket)) return;
    const target = req.url ?? "/";
    const seen: SeenRequest = { method: req.method ?? "", path: target, device: undefined, status: 0 };
    self.requests.push(seen);
    let op: (typeof OPERATIONS)[number] | undefined;
    const send = (status: number, data: unknown) => {
      if (op) {
        const named = String(status) in op.answers ? String(status) : /^2/.test(String(status)) ? undefined : "default" in op.answers ? "default" : undefined;
        const check = named && op.answers[named];
        const why = named === undefined ? `status ${status} is not described`
          : check === "not JSON" ? "the description gives this answer another type than JSON" : check ? mismatch(check(), data) : undefined;
        if (why) {
          self.drift.push(`${op.key} answered ${status} ${String(JSON.stringify(data)).slice(0, 200)}: ${why}`);
          [status, data] = [500, { error: `The stand-in's answer to ${op.key} does not match the protocol: ${why}` }];
        }
      }
      seen.status = status;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const { pathname, searchParams } = new URL(target, "http://stand-in");
      if (pathname === "/mcp") {
        res.on("finish", () => (seen.status = res.statusCode));
        let parsed: unknown;
        try {
          parsed = bytes.length ? JSON.parse(bytes.toString("utf8")) : undefined;
        } catch {
          throw new Refusal(400, "The request body is not valid JSON.");
        }
        try {
          return await mcp.handle(req, res, parsed);
        } catch (error) {
          if (error instanceof McpRefusal) throw new Refusal(error.status, error.message);
          throw error;
        }
      }
      let params: Record<string, string> | null = null;
      op = OPERATIONS.find((o) => o.method === req.method && (params = o.match(pathname)));
      if (!op || !params) throw new Refusal(404, `There is no ${req.method} ${pathname}.`);
      let body: any = {};
      if (bytes.length) {
        try {
          body = JSON.parse(bytes.toString("utf8"));
        } catch {
          throw new Refusal(400, "The request body is not valid JSON.");
        }
      }
      if (!op.signed) throw new Refusal(404, `The stand-in does not offer ${op.key}.`);
      const device = checkSignature(req.method!, target, bytes, req.headers);
      seen.device = device.id;
      if (device.role === "engine" && !op.forEngine) throw new Refusal(403, ENGINE_REFUSED);
      const handle = handlers[op.key];
      if (!handle) throw new Refusal(404, `The stand-in does not offer ${op.key}.`);
      const result = await handle({ device, params, query: searchParams, body, res });
      if (result === STREAM) return void (seen.status = 200);
      send(op.success, result);
    } catch (error) {
      if (error instanceof Refusal) return send(error.status, { error: error.message });
      send(500, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  server.on("connection", (socket) => {
    if (!self.down) return;
    self.cutConnections++;
    if (self.holdCuts) self.held.add(socket);
    else socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  self.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(self, {
    cutHeld() {
      for (const socket of self.held) socket.destroy();
      self.held.clear();
    },
    emit(type: string, data: unknown) {
      const why = EVENTS[type] ? mismatch(EVENTS[type](), data) : "no such event type";
      if (why) return void self.drift.push(`the event ${type} ${String(JSON.stringify(data)).slice(0, 200)}: ${why}`);
      for (const res of streams) if (!res.writableEnded) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    closeStreams() {
      for (const res of streams) res.end();
    },
    async revoke(id: string) {
      await revoke(self.tokens.find((t) => t.id === id)!);
    },
    async restart() {
      for (const res of streams) res.end();
      await mcp.close();
      server.closeAllConnections();
    },
    async close() {
      for (const res of streams) res.end();
      await mcp.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (self.drift.length) throw new Error(`The stand-in connection engine answered what the real one could not:\n${self.drift.join("\n")}`);
    },
  });
}

