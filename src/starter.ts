import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Writable } from "node:stream";
import { CLAUDE_CODE } from "./claude-code-release.ts";

export interface AgentVmRun {
  image: string;
  project: string;
  scratch: string;
  harness?: string;
  filterSocket: string;
  forwarderSocket: string;
  cpus: number;
  memoryMiB: number;
  command: string[];
  env: Record<string, string>;
  stdin?: string;
  input?: true;
}

/** In the system's temporary folder, not the home: libkrun takes a socket path of at most 103 bytes. */
export function vmSockets(): { folder: string; filterSocket: string; forwarderSocket: string } {
  const folder = mkdtempSync(path.join(tmpdir(), "yce-"));
  return { folder, filterSocket: path.join(folder, "filter.sock"), forwarderSocket: path.join(folder, "forwarder.sock") };
}

export interface AgentVmEvent {
  stream: "stdout" | "stderr";
  line: string;
}

export interface AgentVmExit {
  code: number | null;
  stopped: boolean;
  error?: string;
}

export interface StartedAgentVm {
  events: AsyncIterable<AgentVmEvent>;
  exit: Promise<AgentVmExit>;
  stop(): Promise<AgentVmExit>;
  input?: Writable;
}

export interface Starter {
  start(run: AgentVmRun): Promise<StartedAgentVm>;
}

export const guest = {
  project: "/project",
  scratch: "/scratch",
  home: "/home/agent",
  proxy: "http://127.0.0.1:3128",
  model: "http://127.0.0.1:8317",
  harness: "/agent/harness",
  claude: "/agent/harness/claude",
  codex: "/usr/local/bin/codex",
  opencode: "/usr/local/bin/opencode",
  versions: { claudeCode: CLAUDE_CODE.version, codex: "0.171.0", opencode: "2.4.1" },
} as const;

export function checkRun(run: AgentVmRun): void {
  const paths = ["image", "project", "scratch", "filterSocket", "forwarderSocket"] as const;
  for (const key of paths) {
    if (typeof run[key] !== "string" || !run[key].startsWith("/")) throw new Error(`${key} must be an absolute path`);
  }
  if (run.harness !== undefined && (typeof run.harness !== "string" || !run.harness.startsWith("/"))) throw new Error("harness must be an absolute path");
  if (!Number.isInteger(run.cpus) || run.cpus < 1) throw new Error("cpus must be a whole number of at least 1");
  if (!Number.isInteger(run.memoryMiB) || run.memoryMiB < 256) {
    throw new Error("memoryMiB must be a whole number of at least 256");
  }
  const [program] = run.command;
  // The guest runs `env -i NAME=VALUE... command...`: a program name with "=" or a leading "-" would be misread.
  if (!program || program.includes("=") || program.startsWith("-")) {
    throw new Error("command must start with a program name without '=' and not starting with '-'");
  }
  for (const [name, value] of Object.entries(run.env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`env name not allowed: ${name}`);
    if (value.includes("\0")) throw new Error(`env value of ${name} holds a NUL`);
  }
  if (run.command.some((arg) => arg.includes("\0"))) throw new Error("command holds a NUL");
  if (run.input !== undefined && run.input !== true) throw new Error("input must be true or not given");
  if (run.input && run.stdin !== undefined) throw new Error("a run with input takes no stdin");
}
