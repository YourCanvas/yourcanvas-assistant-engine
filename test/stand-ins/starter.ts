import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { claudeCodeBeside } from "../../src/claude-code-release.ts";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { checkRun, guest, type AgentVmEvent, type AgentVmExit, type AgentVmRun, type StartedAgentVm, type Starter } from "../../src/starter.ts";

const PROGRAMS: Record<string, { harness: string; script: string }> = {
  [guest.claude]: { harness: "claude code", script: path.join(import.meta.dirname, "harness.ts") },
  [guest.codex]: { harness: "codex", script: path.join(import.meta.dirname, "codex-harness.ts") },
  [guest.opencode]: { harness: "opencode", script: path.join(import.meta.dirname, "opencode-harness.ts") },
};

let image: string | undefined;
export function standInImage(): string {
  if (!image) {
    const folder = mkdtempSync(path.join(tmpdir(), "yce-stand-in-image-"));
    process.once("exit", () => rmSync(folder, { recursive: true, force: true }));
    image = path.join(folder, "agent-root.img");
    writeFileSync(image, "the stand-in's guest image");
    const claude = claudeCodeBeside(image);
    mkdirSync(path.dirname(claude), { recursive: true });
    writeFileSync(claude, "the stand-in's Claude Code", { mode: 0o755 });
  }
  return image;
}

export interface StandInRun {
  run: AgentVmRun;
  harness: string;
  files: Record<string, string>;
  links: Record<string, string>;
  socketsAtStart: { filter: boolean; forwarder: boolean };
  events: AgentVmEvent[];
  exit?: AgentVmExit;
}

export interface StandInStarter extends Starter {
  script: object[];
  runs: StandInRun[];
  most: number;
  stopAll(): Promise<void>;
  cannotSetUp?: string;
  signIn: { behaviour?: string; approved: string; kill(): void };
}

function linksIn(folder: string, as: string): Record<string, string> {
  const links: Record<string, string> = {};
  for (const e of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    const file = path.join(e.parentPath, e.name);
    if (e.isSymbolicLink()) links[path.join(as, path.relative(folder, file))] = readlinkSync(file);
  }
  return links;
}

function filesIn(folder: string, as: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const e of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (e.isFile()) files[path.join(as, path.relative(folder, path.join(e.parentPath, e.name)))] = readFileSync(path.join(e.parentPath, e.name), "latin1");
  }
  return files;
}

export function standInStarter(): StandInStarter {
  const running = new Set<StartedAgentVm>();
  const signInFolder = mkdtempSync(path.join(tmpdir(), "yce-stand-in-sign-in-"));
  process.once("exit", () => rmSync(signInFolder, { recursive: true, force: true }));
  let signInChild: ReturnType<typeof spawn> | undefined;
  const starter: StandInStarter = {
    script: [],
    runs: [],
    most: 0,
    signIn: { approved: path.join(signInFolder, "approved"), kill: () => void signInChild?.kill("SIGKILL") },
    async stopAll() {
      await Promise.all([...running].map((vm) => vm.stop()));
    },
    async start(run) {
      checkRun(run);
      if (starter.cannotSetUp !== undefined) {
        const exit = { code: null, stopped: false, error: starter.cannotSetUp };
        return { events: (async function* () {})(), exit: Promise.resolve(exit), stop: async () => exit, ...(run.input ? { input: new PassThrough() } : {}) };
      }
      const program = run.input ? { harness: run.command[0] === guest.claude ? "claude" : run.command[0] === guest.opencode ? "opencode" : "codex", script: path.join(import.meta.dirname, "sign-in-harness.mjs") } : PROGRAMS[run.command[0]];
      if (!program) throw new Error(`the stand-in starter has no stand-in for ${run.command[0]}`);
      const [first] = run.command;
      if (first!.startsWith(`${guest.harness}/`) && !(run.harness && existsSync(path.join(run.harness, path.relative(guest.harness, first!))))) {
        throw new Error(`the guest has no ${first}: the run shares no harness folder with it`);
      }
      const host = (value: string) => {
        for (const [inGuest, onHost] of [[guest.project, run.project], [guest.scratch, run.scratch]]) {
          if (value === inGuest || value.startsWith(`${inGuest}/`)) return onHost + value.slice(inGuest.length);
        }
        return value;
      };
      const record: StandInRun = {
        run: structuredClone(run),
        harness: program.harness,
        files: { ...filesIn(run.project, guest.project), ...filesIn(run.scratch, guest.scratch) },
        links: { ...linksIn(run.project, guest.project), ...linksIn(run.scratch, guest.scratch) },
        socketsAtStart: { filter: existsSync(run.filterSocket), forwarder: existsSync(run.forwarderSocket) },
        events: [],
      };
      starter.runs.push(record);
      starter.most = Math.max(starter.most, starter.runs.filter((r) => !r.exit).length);
      const env = {
        ...Object.fromEntries(Object.entries(run.env).map(([k, v]) => [k, host(v)])),
        YCE_STAND_IN_FILTER: run.filterSocket,
        YCE_STAND_IN_FORWARDER: run.forwarderSocket,
        YCE_STAND_IN_SCRIPT: JSON.stringify(starter.script),
        YCE_STAND_IN_FOLDERS: JSON.stringify({ [guest.project]: run.project, [guest.scratch]: run.scratch }),
        ...(run.input ? { YCT_HARNESS: program.harness, YCT_CODEX_APPROVED: starter.signIn.approved, ...(starter.signIn.behaviour ? { YCT_HARNESS_BEHAVIOUR: starter.signIn.behaviour } : {}) } : {}),
      };
      const child = spawn(process.execPath, [program.script, ...run.command.slice(1).map(host)], { cwd: run.project, env, stdio: ["pipe", "pipe", "pipe"] });
      child.stdin.on("error", () => {});
      if (run.input) signInChild = child;
      else child.stdin.end(run.stdin ?? "");

      const queue: AgentVmEvent[] = [];
      let wake: (() => void) | undefined;
      let open = 2;
      for (const stream of ["stdout", "stderr"] as const) {
        const lines = createInterface({ input: child[stream] });
        lines.on("line", (line) => {
          const event = { stream, line };
          record.events.push(event);
          queue.push(event);
          wake?.();
        });
        lines.on("close", () => (open--, wake?.()));
      }
      let stopped = false;
      const exit = new Promise<AgentVmExit>((resolve) => {
        child.on("close", (code) => resolve((record.exit = { code: stopped ? null : code, stopped })));
        child.on("error", (error) => resolve((record.exit = { code: null, stopped, error: error.message })));
      });
      async function* events(): AsyncGenerator<AgentVmEvent> {
        for (;;) {
          if (queue.length) yield queue.shift()!;
          else if (open === 0) return;
          else await new Promise<void>((resolve) => (wake = resolve));
        }
      }
      const started: StartedAgentVm = {
        ...(run.input ? { input: child.stdin } : {}),
        events: events(),
        exit: exit.then(async (result) => {
          while (open > 0) await new Promise((r) => setImmediate(r));
          return result;
        }),
        async stop() {
          if (child.exitCode === null && child.signalCode === null) {
            stopped = true;
            child.kill(run.input ? "SIGKILL" : "SIGTERM");
          }
          return started.exit;
        },
      };
      running.add(started);
      void started.exit.then(() => running.delete(started));
      return started;
    },
  };
  return starter;
}
