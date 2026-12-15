import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { type Asked, startFilter } from "../../src/filter.ts";
import { krunStarter } from "../../src/krun-starter.ts";
import { type AgentVmEvent, type AgentVmExit, guest } from "../../src/starter.ts";
import { startStandInConnectionEngine, type StandInConnectionEngine } from "../stand-ins/connection-engine.ts";
import { startStandInVendor, type StandInVendor } from "../stand-ins/vendor.ts";

export const cache = process.env.YCE_AGENTVM ?? path.join(homedir(), ".cache/yce-agentvm");
export const MCP_PATH = "/mcp/connection-engine";

export function baseEnv(standIn: string): Record<string, string> {
  return {
    HOME: guest.home,
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HTTPS_PROXY: guest.proxy,
    HTTP_PROXY: guest.proxy,
    NO_PROXY: "127.0.0.1,localhost",
    OPENROUTER_API_KEY: standIn,
  };
}

export function baseConfig(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "openrouter/stand-in/model",
    providers: { openrouter: { settings: { baseURL: `${guest.model}/api/v1` } } },
    mcp: { servers: { "connection-engine": { type: "remote", url: `${guest.model}${MCP_PATH}`, oauth: false } } },
    ...extra,
  };
}

export interface OpenCodeRun {
  events: AgentVmEvent[];
  exit: AgentVmExit;
  asked: Asked[];
  forwarded: Array<{ method: string; path: string }>;
  firstOutputMs: number | null;
  totalMs: number;
  lines: any[];
  scratch: string;
}

export interface OpenCodeVm {
  vendor: StandInVendor;
  connectionEngine: StandInConnectionEngine;
  standIn: string;
  realKey: string;
  runTokens: string[];
  run(options: { args: string[]; env?: Record<string, string>; files?: Record<string, string>; stdin?: string; scratch?: string; limitMs?: number; program?: string[]; mcpDelayMs?: number }): Promise<OpenCodeRun>;
  close(): Promise<void>;
}

export async function openCodeVm(): Promise<OpenCodeVm> {
  const now = () => Date.now();
  const work = mkdtempSync("/tmp/yce-oc-");
  const vendor = await startStandInVendor({ now });
  const connectionEngine = await startStandInConnectionEngine({ now });
  const realKey = vendor.chatKey();
  const standIn = `sk-or-v1-${randomBytes(32).toString("hex")}`;
  const issue = () => {
    const secret = `yce_${randomBytes(32).toString("base64url")}`;
    connectionEngine.tokens.push({ id: randomUUID(), kind: "run", accounts: [], issuedBy: "test", issuedAt: now(), expiresAt: now() + 3600_000, secret, session: null, endedWhy: null });
    return secret;
  };
  const runTokens: string[] = [];
  const starter = krunStarter({ binary: path.join(cache, "bin/yce-starter"), workRoot: work });
  let n = 0;

  return {
    vendor, connectionEngine, standIn, realKey, runTokens,
    async run({ args, env = {}, files = {}, stdin, scratch, limitMs = 240_000, program = [guest.opencode], mcpDelayMs = 0 }) {
      const dir = path.join(work, `run-${++n}`);
      const project = path.join(dir, "project");
      scratch ??= path.join(dir, "scratch");
      mkdirSync(project, { recursive: true });
      mkdirSync(scratch, { recursive: true, mode: 0o700 });
      for (const [name, content] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(project, name)), { recursive: true });
        writeFileSync(path.join(project, name), content);
      }
      chmodSync(project, 0o755);
      const runToken = issue();
      runTokens.push(runToken);
      const asked: Asked[] = [];
      const forwarded: Array<{ method: string; path: string }> = [];
      const filter = await startFilter({ socket: path.join(dir, "filter.sock"), allow: [], asked: (a) => asked.push(a) });
      const forwarder = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://guest");
        forwarded.push({ method: req.method ?? "", path: url.pathname });
        const mcp = url.pathname === MCP_PATH;
        const target = new URL(mcp ? `/mcp${url.search}` : `${url.pathname}${url.search}`, mcp ? connectionEngine.url : vendor.url);
        const headers = { ...req.headers, host: target.host };
        if (mcp) headers.authorization = `Bearer ${runToken}`;
        else if (headers.authorization === `Bearer ${standIn}`) headers.authorization = `Bearer ${realKey}`;
        const go = () => {
          const out = http.request(target, { method: req.method, headers }, (answer) => {
            res.writeHead(answer.statusCode ?? 502, answer.headers);
            answer.pipe(res);
          });
          out.on("error", () => res.headersSent ? res.destroy() : res.writeHead(502).end());
          req.pipe(out);
        };
        if (mcp && mcpDelayMs) setTimeout(go, mcpDelayMs);
        else go();
      });
      const socket = path.join(dir, "forwarder.sock");
      await new Promise<void>((resolve) => forwarder.listen(socket, resolve));
      const started = Date.now();
      let firstOutputMs: number | null = null;
      const events: AgentVmEvent[] = [];
      try {
        const vm = await starter.start({
          image: path.join(cache, "agent-root.img"), project, scratch, filterSocket: path.join(dir, "filter.sock"), forwarderSocket: socket,
          cpus: 2, memoryMiB: 2048, command: [...program, ...args], env: { ...baseEnv(standIn), ...env }, stdin,
        });
        const timer = setTimeout(() => void vm.stop(), limitMs);
        for await (const event of vm.events) {
          if (event.stream === "stdout" && firstOutputMs === null) firstOutputMs = Date.now() - started;
          events.push(event);
        }
        const exit = await vm.exit;
        clearTimeout(timer);
        const lines = events.filter((e) => e.stream === "stdout").flatMap((e) => {
          try { return [JSON.parse(e.line)]; } catch { return []; }
        });
        return { events, exit, asked, forwarded, firstOutputMs, totalMs: Date.now() - started, lines, scratch };
      } finally {
        forwarder.closeAllConnections();
        await new Promise<void>((resolve) => forwarder.close(() => resolve()));
        await filter.close();
      }
    },
    async close() {
      await vendor.close();
      rmSync(work, { recursive: true, force: true });
      await connectionEngine.close();
    },
  };
}
