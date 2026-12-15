import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import type { KrunStarter } from "../../src/krun-starter.ts";
import type { AgentVmEvent, AgentVmExit, AgentVmRun, Starter } from "../../src/starter.ts";

export async function keepingTokens(target: string) {
  const secrets: string[] = [];
  const server = http.createServer((req, res) => {
    const out = http.request(new URL(req.url ?? "/", target), { method: req.method, headers: { ...req.headers, host: new URL(target).host } }, (answer) => {
      if (req.method === "POST" && req.url === "/tokens") {
        const chunks: Buffer[] = [];
        answer.on("data", (c: Buffer) => chunks.push(c)).on("end", () => {
          const body = Buffer.concat(chunks);
          const token = (JSON.parse(body.toString("utf8")) as { token?: unknown }).token;
          if (typeof token === "string") secrets.push(token);
          res.writeHead(answer.statusCode ?? 502, answer.headers).end(body);
        });
        return;
      }
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    out.on("error", () => res.writeHead(502).end());
    req.pipe(out);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    secrets,
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}

export function snapshot(folder: string): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const e of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    const full = path.join(e.parentPath, e.name);
    const mode = lstatSync(full).mode & 0o7777;
    entries[path.relative(folder, full)] = e.isFile() ? `file ${mode.toString(8)} ${createHash("sha256").update(readFileSync(full)).digest("hex")}`
      : e.isSymbolicLink() ? `link ${readlinkSync(full)}` : `${e.isDirectory() ? "dir" : "other"} ${mode.toString(8)}`;
  }
  return entries;
}

function contents(folder: string): Buffer[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(path.join(e.parentPath, e.name)));
}

export interface Watched {
  run: AgentVmRun;
  workDir: string;
  projectAtStart: Record<string, string>;
  projectAtEnd?: Record<string, string>;
  scratchAtEnd?: Record<string, string>;
  shared: Buffer[];
  events: AgentVmEvent[];
  exit?: AgentVmExit;
}

export function watching(inner: KrunStarter): Starter & { runs: Watched[] } {
  const runs: Watched[] = [];
  return {
    runs,
    async start(run) {
      const projectAtStart = snapshot(run.project);
      const vm = await inner.start(run);
      const watched: Watched = { run, workDir: vm.workDir, projectAtStart, shared: [], events: [] };
      runs.push(watched);
      const exit = vm.exit.then((result) => {
        watched.exit = result;
        watched.projectAtEnd = snapshot(run.project);
        watched.scratchAtEnd = snapshot(run.scratch);
        watched.shared = [...contents(run.project), ...contents(run.scratch), ...contents(path.join(vm.workDir, "run"))];
        return result;
      });
      async function* events() {
        for await (const event of vm.events) {
          watched.events.push(event);
          yield event;
        }
      }
      return { events: events(), exit, stop: async () => (await vm.stop(), exit) };
    },
  };
}

/** Whether a file holds any of the strings: grep reads it raw, so a deleted file's blocks on a disk count too. */
export async function grepFinds(file: string, needles: string[], dir: string): Promise<boolean> {
  const list = path.join(dir, "needles");
  writeFileSync(list, needles.join("\n"), { mode: 0o600 });
  try {
    await promisify(execFile)("grep", ["-a", "-q", "-F", "-f", list, file]);
    return true;
  } catch (error) {
    if ((error as { code?: number }).code === 1) return false;
    throw error;
  } finally {
    rmSync(list, { force: true });
  }
}
