import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import { fetchClaudeCode } from "./claude-code-release.ts";
import type { Harness } from "./driver.ts";
import { type AgentVmEvent, type AgentVmExit, type AgentVmRun, type StartedAgentVm, type Starter, checkRun } from "./starter.ts";

interface KrunStarterOptions {
  binary: string;
  workRoot: string;
  keep?: boolean;
}

const STOP_GRACE_MS = 3000;
const GUEST_INIT = new URL("../agentvm/guest/init.sh", import.meta.url);

interface KrunStartedVm extends StartedAgentVm {
  workDir: string;
}

export function agentVmIn(folder: string | undefined, workRoot: string) {
  const cache = resolve(folder ?? process.env.YCE_AGENTVM ?? join(homedir(), ".cache/yce-agentvm"));
  return {
    starter: krunStarter({ binary: join(cache, "bin/yce-starter"), workRoot }), image: join(cache, "agent-root.img"),
    // Claude Code, kept outside the image by its licence.
    fetch: async (harness: Harness) => {
      if (harness !== "claude code") throw new Plain(`${harness} is in the guest image: there is nothing to fetch`);
      await fetchClaudeCode({ folder: cache });
    },
  };
}

const nulList = (items: string[]) => items.map((item) => `${item}\0`).join("");

// libkrun logs the guest's console, its kernel's messages included, as errors of its own.
const GUEST_CONSOLE = /^\[\S+ ERROR init_or_kernel\] /;

function starterError(messages: string, code: number | null): string {
  const lines = messages.split("\n").map((line) => line.trim()).filter(Boolean);
  return (code === 0 ? lines.filter((line) => !GUEST_CONSOLE.test(line)) : lines).join("\n");
}

export interface KrunStarter extends Starter {
  start(run: AgentVmRun): Promise<KrunStartedVm>;
}

export function krunStarter(options: KrunStarterOptions): KrunStarter {
  return {
    async start(run) {
      checkRun(run);
      const workDir = await mkdtemp(join(options.workRoot, "vm-"));
      const runDir = join(workDir, "run");
      try {
        await mkdir(runDir);
        await copyFile(GUEST_INIT, join(runDir, "init.sh"));
        await writeFile(join(runDir, "argv"), nulList(run.command), { mode: 0o600 });
        await writeFile(join(runDir, "env"), nulList(Object.entries(run.env).map(([k, v]) => `${k}=${v}`)), { mode: 0o600 });
        if (run.stdin !== undefined) await writeFile(join(runDir, "stdin"), run.stdin, { mode: 0o600 });
        if (run.input) await writeFile(join(runDir, "input"), "", { mode: 0o600 });
        if (run.harness) await writeFile(join(runDir, "harness"), "", { mode: 0o600 });
      } catch (error) {
        await rm(workDir, { recursive: true, force: true });
        throw error;
      }
      const args = [
        ["--disk", run.image],
        ["--project", run.project],
        ["--scratch", run.scratch],
        run.harness ? ["--harness", run.harness] : [],
        ["--run", runDir],
        ["--filter", run.filterSocket],
        ["--forwarder", run.forwarderSocket],
        ["--cpus", String(run.cpus)],
        ["--memory", String(run.memoryMiB)],
        run.input ? ["--input"] : [],
      ].flat();
      const child = spawn(options.binary, args, {
        stdio: run.input ? ["pipe", "pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", "pipe"],
        env: {},
      });
      child.stdin.on("error", () => {});
      const input = run.input ? (child.stdio[4] as Writable) : undefined;
      input?.on("error", () => {});

      const queue: AgentVmEvent[] = [];
      let wake: (() => void) | undefined;
      let streamsOpen = 2;
      const push = (event: AgentVmEvent) => {
        queue.push(event);
        wake?.();
      };
      const lines = (stream: Readable, name: AgentVmEvent["stream"]) =>
        new Promise<void>((resolve) => {
          const reader = createInterface({ input: stream, crlfDelay: Infinity });
          reader.on("line", (line) => push({ stream: name, line }));
          reader.on("close", () => {
            streamsOpen--;
            wake?.();
            resolve();
          });
        });
      const outputs = Promise.all([lines(child.stdout, "stdout"), lines(child.stdio[3] as Readable, "stderr")]);

      let ownMessages = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        ownMessages = (ownMessages + chunk).slice(-4096);
      });
      let spawnError: Error | undefined;
      let stopped = false;
      let killTimer: NodeJS.Timeout | undefined;

      const exit = new Promise<AgentVmExit>((resolve) => {
        child.on("error", (error) => {
          spawnError = error;
        });
        child.on("close", async (code) => {
          clearTimeout(killTimer);
          await outputs;
          if (!options.keep) await rm(workDir, { recursive: true, force: true });
          const result: AgentVmExit = { code: stopped || spawnError ? null : code, stopped };
          const error = spawnError ? `the starter could not be run: ${spawnError.message}` : starterError(ownMessages, result.code);
          if (error) result.error = error;
          resolve(result);
        });
      });

      async function* events(): AsyncGenerator<AgentVmEvent> {
        for (;;) {
          const next = queue.shift();
          if (next) {
            yield next;
            continue;
          }
          if (streamsOpen === 0) return;
          await new Promise<void>((resolve) => (wake = resolve));
          wake = undefined;
        }
      }

      return {
        workDir,
        ...(input ? { input } : {}),
        events: events(),
        exit,
        stop() {
          if (child.exitCode === null && child.signalCode === null && !stopped) {
            stopped = true;
            child.stdin.end();
            killTimer = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
          }
          return exit;
        },
      };
    },
  };
}
