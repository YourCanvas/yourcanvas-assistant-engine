import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { isTimeZone } from "@yourcanvas/protocol/format/templates";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { Clock } from "./clock.ts";
import type { Coded, Outcome } from "@yourcanvas/protocol/codes";
import { cryptoKeySigner, signatureHeaders, type Signer } from "@yourcanvas/protocol/signing";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import { Cancelled, Ends, stoppedAtLimit } from "./errors.ts";
import { homePaths } from "./home.ts";
import { readSealed, sealedPath, writeSealed, writeWhole } from "@yourcanvas/protocol/sealed";

const CLIENT_NAME = "assistant engine";

export class Refused extends Plain {
  readonly status: number;
  constructor(status: number, message: string, coded?: Coded) {
    super(message, "refused", coded);
    this.status = status;
  }
}

export const engineRefused = (what: string) => new Ends(`the connection engine refused ${what}`, { kind: "connection engine refused", detail: what });

export class ConnectionLost extends Ends {
  constructor(message: string, outcome: Outcome = { kind: "engine unreachable", engine: "connection engine" }) {
    super(message, outcome, "unavailable", { code: "engine unreachable", engine: "connection engine" });
  }
}

const ENGINE_ID = "assistant-engine";

interface OwnKey {
  id: typeof ENGINE_ID;
  publicKey: string;
}

function readKey(file: string, sealedWith?: Buffer): KeyObject | undefined {
  const kept = sealedWith ? sealedPath(file) : file;
  if (!existsSync(kept)) return undefined;
  if ((statSync(kept).mode & 0o077) !== 0) throw new Plain(`The engine's device key can be read by others than its owner. Run: chmod 600 ${kept}`);
  const data = JSON.parse(sealedWith ? readSealed(file, sealedWith) : readFileSync(file, "utf8"));
  return createPrivateKey({ key: data.privateKey, format: "jwk" });
}

function writeKey(file: string, privateKey: KeyObject, sealedWith?: Buffer): void {
  const text = `${JSON.stringify({ privateKey: privateKey.export({ format: "jwk" }) })}\n`;
  if (sealedWith) writeSealed(file, sealedWith, text);
  else writeWhole(file, text);
}

export const WAITS_MS = { request: 8_000, render: 60_000 };

async function reach(address: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(address, init);
  } catch {
    throw new ConnectionLost(`The connection engine at ${new URL(address).origin} ${init.signal?.aborted ? "did not answer in time" : "cannot be reached"}.`);
  }
}

async function answer(res: Response): Promise<any> {
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
  }
  if (!res.ok) {
    const coded = typeof data?.code === "string" ? (data as Coded) : undefined;
    throw new Refused(res.status, typeof data?.error === "string" ? data.error : coded ? `The connection engine refused: ${coded.code}.` : `The connection engine answered ${res.status}.`, coded);
  }
  return data;
}

interface StreamEvent {
  type: string;
  data: any;
}

async function* readEvents(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<StreamEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      buffer += decoder.decode(r.value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const type = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        let parsed: unknown;
        try {
          parsed = data === undefined ? undefined : JSON.parse(data);
        } catch {
          continue;
        }
        if (type && parsed !== undefined) yield { type, data: parsed };
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export interface RunToken {
  id: string;
  secret: string;
  until: number;
}

type ToolAnswer = { data: any; refused?: undefined; code?: undefined } | { refused: string; code?: string };

export interface ToolSession {
  call(tool: string, args: Record<string, unknown>): Promise<ToolAnswer>;
  close(): Promise<void>;
}

function ceWords(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error);
  const body = /(\{.*\})\s*$/s.exec(message)?.[1];
  try {
    const words = body && JSON.parse(body).error;
    if (typeof words === "string") return words;
  } catch {
  }
  return undefined;
}

/** A 404, or the MCP SDK's report of an SSE stream it could not resume; an ended token (401) is not a loss. */
const lostSession = (error: unknown) =>
  error instanceof StreamableHTTPError ? error.code === 404
    : error instanceof TypeError || (error instanceof Error && /^(SSE stream disconnected|Failed to reconnect|Maximum reconnection attempts)/.test(error.message));

export interface ConnectionEngine {
  ownKey(): OwnKey;
  request(method: "GET" | "POST" | "PUT" | "DELETE", pathWithQuery: string, body?: unknown): Promise<any>;
  events(signal: AbortSignal): Promise<AsyncGenerator<StreamEvent>>;
  issueToken(accounts: string[], expiresInMs: number, scope?: string, person?: boolean, timeZone?: string): Promise<RunToken>;
  warm(account: string, operation: string, input: Record<string, unknown>): Promise<void>;
  revokeToken(id: string): Promise<void>;
  openSession(token: RunToken, signal?: AbortSignal): Promise<ToolSession>;
}

export function connectionEngine({ home, clock, address, key: sealedWith, listed, waits = WAITS_MS }: { home: string; clock: Clock; address: string; key?: Buffer; listed?: (accounts: unknown) => void; waits?: typeof WAITS_MS }): ConnectionEngine {
  const file = homePaths(home).deviceKey;
  const base = address.replace(/\/$/, "");
  let kept = readKey(file, sealedWith);
  const key = (): KeyObject => {
    if (!kept) {
      const { privateKey } = generateKeyPairSync("ed25519");
      writeKey(file, privateKey, sealedWith);
      kept = privateKey;
    }
    return kept;
  };

  let signer: Signer | undefined;
  const signed = async (method: string, pathWithQuery: string, text: string): Promise<Record<string, string>> => {
    signer ??= cryptoKeySigner(key().toCryptoKey("Ed25519", false, ["sign"]));
    const headers = await signatureHeaders(signer, ENGINE_ID, method, pathWithQuery, text, { time: clock.now() });
    if (text) headers["content-type"] = "application/json";
    return headers;
  };

  const self: ConnectionEngine = {
    ownKey: () => ({ id: ENGINE_ID, publicKey: createPublicKey(key()).export({ format: "jwk" }).x! }),

    async request(method, pathWithQuery, body) {
      const text = body === undefined ? "" : JSON.stringify(body);
      const signal = AbortSignal.timeout(pathWithQuery === "/render" ? waits.render : waits.request);
      const res = await reach(`${base}${pathWithQuery}`, { method, headers: await signed(method, pathWithQuery, text), body: text || undefined, signal });
      let got;
      try {
        got = await answer(res);
      } catch (error) {
        if (signal.aborted && !(error instanceof Refused)) throw new ConnectionLost(`The connection engine at ${new URL(base).origin} did not answer in time.`);
        throw error;
      }
      if (method === "GET" && pathWithQuery === "/accounts") listed?.(got);
      return got;
    },

    async events(signal) {
      const res = await reach(`${base}/events`, { headers: await signed("GET", "/events", ""), signal });
      if (!res.ok || !res.body) await answer(res);
      return readEvents(res.body!.getReader());
    },

    async issueToken(accounts, expiresInMs, scope, person, timeZone) {
      const issued = await self.request("POST", "/tokens", { kind: "run", accounts, expiresInMs, ...(scope === undefined ? {} : { scope }), ...(person ? { person: true } : {}), ...(timeZone !== undefined && isTimeZone(timeZone) ? { timeZone } : {}) });
      return { id: issued.id, secret: issued.token, until: clock.now() + expiresInMs };
    },

    async warm(account, operation, input) {
      await self.request("POST", `/accounts/${encodeURIComponent(account)}/operations/${encodeURIComponent(operation)}/warm`, { input });
    },

    async revokeToken(id) {
      try {
        await self.request("DELETE", `/tokens/${encodeURIComponent(id)}`);
      } catch (error) {
        if (!(error instanceof Refused && error.status === 404)) throw error;
      }
    },

    async openSession(token, signal) {
      const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token.secret}` } },
      });
      const client = new Client({ name: CLIENT_NAME, version: "0.0.0" });
      // When an answer's SSE stream breaks, the MCP SDK only reports it and the call waits for its timeout, so a loss
      // it reports ends the session at once; a refusal it reports first (401 on resuming) stays a refusal.
      let streamLost = false;
      let refusal: StreamableHTTPError | undefined;
      client.onerror = (error) => {
        if (error instanceof StreamableHTTPError && error.code !== 404) refusal ??= error;
        else if (refusal || !lostSession(error)) return;
        else streamLost = true;
        void client.close().catch(() => {});
      };
      const until = AbortSignal.any([AbortSignal.timeout(Math.max(1, token.until - clock.now())), ...(signal ? [signal] : [])]);
      try {
        await new Promise<void>((resolve, reject) => {
          const stop = () => reject(until.reason);
          if (until.aborted) return stop();
          until.addEventListener("abort", stop, { once: true });
          client.connect(transport, { signal: until, timeout: Math.max(1, token.until - clock.now()) }).then(resolve, reject).finally(() => until.removeEventListener("abort", stop));
        });
      } catch (error) {
        await client.close().catch(() => {});
        if (signal?.aborted) throw new Cancelled();
        if (until.aborted || (error instanceof McpError && error.code === ErrorCode.RequestTimeout)) throw stoppedAtLimit();
        const words = ceWords(refusal ?? error);
        const why = words === undefined ? "the connection engine did not open the run's session" : `the connection engine refused the run's session: ${words}`;
        throw streamLost || lostSession(error) ? new ConnectionLost(why) : new Ends(why, { kind: "connection engine refused", detail: why });
      }
      return {
        async call(tool, args) {
          if (token.until <= clock.now()) throw stoppedAtLimit();
          let result;
          try {
            result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: Math.max(1, token.until - clock.now()), ...(signal ? { signal } : {}) });
          } catch (error) {
            if (signal?.aborted) throw new Cancelled();
            if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) throw stoppedAtLimit();
            const cause = refusal ?? error;
            const words = ceWords(cause);
            const why = `the connection engine did not answer ${tool}${words === undefined ? "" : `: ${words}`}`;
            throw streamLost || lostSession(cause) ? new ConnectionLost(why) : new Ends(why, { kind: "connection engine refused", detail: why });
          }
          const text = (result.content as Array<{ type: string; text?: string }> | undefined)?.find((c) => c.type === "text")?.text ?? "";
          if (result.isError) {
            const code = typeof (result.structuredContent as { code?: unknown } | undefined)?.code === "string"
              ? (result.structuredContent as { code: string }).code : undefined;
            return { refused: text, ...(code ? { code } : {}) };
          }
          return { data: result.structuredContent ?? JSON.parse(text) };
        },
        async close() {
          try {
            await transport.terminateSession();
          } catch (error) {
            throw new Plain(ceWords(error) ?? "it did not end the run's session");
          } finally {
            await client.close().catch(() => {});
          }
        },
      };
    },
  };
  return self;
}
