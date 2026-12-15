import type { Coded } from "@yourcanvas/protocol/codes";
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentVm } from "./agent-run.ts";
import { harnessFolder, harnessName, type Harness } from "./driver.ts";
import { Invalid, Plain } from "@yourcanvas/protocol/widget/errors";
import type { Clock } from "./clock.ts";
import { addressOf, startFilter, type Address, type Asked, type Filter } from "./filter.ts";
import { FOLDERS } from "./opencode.ts";
import { guest, vmSockets, type AgentVmExit, type StartedAgentVm } from "./starter.ts";

export const SIGN_IN: Partial<Record<Harness, { command: string[]; env: Record<string, string>; allow: Address[] }>> = {
  // Read from the pinned binary (docs/harness-sign-in.md): the code's exchange at the token address, then the sign-in's
  // roles and profile at the API's `/api/oauth/`.
  "claude code": {
    command: [guest.claude, "auth", "login", "--claudeai"],
    env: {
      HOME: guest.home,
      PATH: `${path.dirname(guest.claude)}:/usr/local/bin:/usr/bin:/bin`,
      CLAUDE_CONFIG_DIR: guest.scratch,
      HTTPS_PROXY: guest.proxy,
      HTTP_PROXY: guest.proxy,
      NO_PROXY: "127.0.0.1,localhost",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
    allow: ["https://platform.claude.com", "https://api.anthropic.com"].map(addressOf),
  },
  codex: {
    command: [guest.codex, "login", "--device-auth", "-c", 'cli_auth_credentials_store="file"'],
    env: {
      HOME: guest.home,
      PATH: `${path.dirname(guest.codex)}:/usr/bin:/bin`,
      CODEX_HOME: guest.scratch,
      HTTPS_PROXY: guest.proxy,
      HTTP_PROXY: guest.proxy,
      NO_PROXY: "127.0.0.1,localhost",
    },
    allow: [addressOf("https://auth.openai.com")],
  },
  // Read from the pinned source (docs/lessons.md, "OpenCode's account"); no terminal, so no prompt.
  opencode: {
    command: [guest.opencode, "auth", "login", "opencode", "--method", "device"],
    env: {
      HOME: guest.home,
      PATH: `${path.dirname(guest.opencode)}:/usr/bin:/bin`,
      HTTPS_PROXY: guest.proxy,
      HTTP_PROXY: guest.proxy,
      NO_PROXY: "127.0.0.1,localhost",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_FREE_MODELS: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      ...FOLDERS,
    },
    allow: [addressOf("https://opencode.ai")],
  },
};

interface SignInVmParts {
  agentVm: AgentVm;
  harness: Harness;
  folder: string;
  work: string;
  asked: (asked: Asked) => void;
  allow?: Address[];
  more?: string[];
}

export async function startSignInVm(p: SignInVmParts): Promise<StartedAgentVm & { input: NonNullable<StartedAgentVm["input"]> }> {
  const sign = SIGN_IN[p.harness];
  if (!sign) throw new Plain(`${harnessName(p.harness)} has no sign-in of its own to run: its sign-in is a key.`);
  const folder = await harnessFolder(p.harness, p.agentVm.image, p.agentVm.fetch);
  const project = path.join(p.work, "project");
  mkdirSync(project, { recursive: true, mode: 0o700 });
  const { folder: sockets, filterSocket, forwarderSocket } = vmSockets();
  let filter: Filter | undefined;
  const forwarder = net.createServer((socket) => socket.destroy());
  const end = async () => {
    await filter?.close();
    await new Promise<void>((resolve) => forwarder.close(() => resolve()));
    rmSync(sockets, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  };
  let vm: StartedAgentVm;
  try {
    filter = await startFilter({ socket: filterSocket, allow: p.allow ?? sign.allow, asked: p.asked });
    await new Promise<void>((resolve, reject) => forwarder.once("error", reject).listen(forwarderSocket, resolve));
    vm = await p.agentVm.starter.start({
      image: p.agentVm.image, project, scratch: p.folder, ...(folder ? { harness: folder } : {}), filterSocket, forwarderSocket, cpus: 1, memoryMiB: 1024,
      command: [...sign.command, ...(p.more ?? [])], env: sign.env, input: true,
    });
  } catch (error) {
    await end();
    throw error;
  }
  if (!vm.input) {
    await vm.stop();
    await end();
    throw new Error("the starter gave the sign-in's VM no input");
  }
  const exit = vm.exit.then(async (result) => (await end(), result));
  return { ...vm, input: vm.input, exit, stop: async () => (await vm.stop(), exit) };
}

const MAX_DATABASE = 64 * 1024 * 1024;

function openCodeAccount(folder: string): unknown {
  const file = path.join(folder, "opencode", "data", "opencode", "opencode.db");
  const linkOrOther = (f: string) => {
    try {
      return !lstatSync(f).isFile();
    } catch {
      return false;
    }
  };
  if ([file, `${file}-wal`, `${file}-shm`, `${file}-journal`].some(linkOrOther)) return undefined;
  if (!realpathSync(file).startsWith(`${realpathSync(folder)}${path.sep}`) || lstatSync(file).size > MAX_DATABASE) return undefined;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare("SELECT value FROM credential WHERE integration_id = 'opencode' ORDER BY rowid DESC LIMIT 1").get();
    return typeof row?.value === "string" ? JSON.parse(row.value) : undefined;
  } finally {
    db.close();
  }
}

const MAX_SIGN_IN_FILE = 64 * 1024;

function guestJson(folder: string, name: string): unknown {
  const file = path.join(folder, name);
  const info = lstatSync(file);
  if (!info.isFile() || info.size > MAX_SIGN_IN_FILE) return undefined;
  return JSON.parse(readFileSync(file, "utf8"));
}

const WRITES: Record<"claude code" | "codex" | "opencode", { read: (folder: string) => unknown; asksForCode: boolean; code?: RegExp }> = {
  "claude code": { read: (f) => guestJson(f, ".credentials.json"), asksForCode: true },
  codex: { read: (f) => guestJson(f, "auth.json"), asksForCode: false, code: /one-time code[^\n]*\n[^\S\n]*([A-Z0-9]{3,}(?:-[A-Z0-9]{3,})+)\s*\n/ },
  // `Enter code: <code>`, the console's user code, of a form the source does not fix.
  opencode: { read: openCodeAccount, asksForCode: false, code: /Enter code: ([A-Za-z0-9][A-Za-z0-9-]{2,31})\s/ },
};
type SignsIn = keyof typeof WRITES;

type SignInState = "starting" | "waiting for you" | "signing in" | "done" | "refused" | "timed out" | "cancelled";

interface SignInFlow {
  harness: SignsIn;
  state: SignInState;
  link: string | null;
  code: string | null;
  asksForCode: boolean;
  startedAt: number;
  endsAt: number;
  reason: Coded | null;
}

interface SignInVms {
  list(): SignInFlow[];
  start(harness: SignsIn): SignInFlow;
  answer(harness: SignsIn, code: string): SignInFlow;
  cancel(harness: SignsIn): Promise<SignInFlow>;
  stop(): Promise<void>;
}

const TERMINAL = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-_]/g;
const MAX_OUTPUT = 64 * 1024;
const MAX_CODE = 4096;

interface Running {
  flow: SignInFlow;
  vm?: StartedAgentVm & { input: NonNullable<StartedAgentVm["input"]> };
  ending?: "timed out" | "cancelled";
  stopping: AbortController;
  answered: boolean;
  ended: Promise<void>;
}

export function signInVms(p: {
  folder: string;
  clock: Clock;
  timeoutMs: number;
  start: (harness: SignsIn, folder: string, work: string, cancel: AbortSignal) => Promise<StartedAgentVm & { input: NonNullable<StartedAgentVm["input"]> }>;
  take: (harness: SignsIn, signIn: unknown) => void;
  log: (line: string) => void;
}): SignInVms {
  const flows = new Map<SignsIn, SignInFlow>();
  const running = new Map<SignsIn, Running>();
  let stopped = false;
  const folderOf = (harness: SignsIn) => path.join(p.folder, harness.replace(/ /g, "-"));

  const remove = (harness: SignsIn) => {
    try {
      rmSync(folderOf(harness), { recursive: true, force: true });
    } catch (error) {
      p.log(`A harness sign-in's folder could not be removed (${(error as NodeJS.ErrnoException).code}): remove ${folderOf(harness)} by hand.`);
    }
  };

  function finish(r: Running, state: SignInState, reason: Coded | null) {
    Object.assign(r.flow, { state, reason, link: null, code: null });
    running.delete(r.flow.harness);
    p.log(`The sign-in of ${harnessName(r.flow.harness)} ended: ${state}.`);
  }

  function end(r: Running, why: "timed out" | "cancelled") {
    if (r.ending) return;
    r.ending = why;
    r.stopping.abort();
    void r.vm?.stop();
  }

  async function run(r: Running): Promise<void> {
    const { flow } = r;
    const { harness } = flow;
    const files = path.join(folderOf(harness), "files");
    const work = path.join(folderOf(harness), "vm");
    for (const dir of [files, work]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const notStarted = () => (remove(harness), finish(r, "refused", { code: "sign-in vm not ready" }));
    const ended = () => r.ending === "cancelled" ? finish(r, "cancelled", { code: "sign-in cancelled" })
      : finish(r, "timed out", { code: "harness sign-in timed out", minutes: Math.round(p.timeoutMs / 60_000) });
    const cancelAt = p.clock.at(flow.endsAt, () => end(r, "timed out"));
    let exit: AgentVmExit;
    try {
      try {
        r.vm = await p.start(harness, files, work, r.stopping.signal);
      } catch (error) {
        if (r.ending) return (remove(harness), ended());
        p.log(`The sign-in of ${harnessName(harness)}: the agent VM could not start: ${(error as Error).message}`);
        return notStarted();
      }
      r.vm.input.on("error", () => {}); // EPIPE: a code pasted as the VM ends
      if (r.ending) void r.vm.stop();
      let output = "";
      for await (const event of r.vm.events) {
        if (output.length > MAX_OUTPUT || flow.state !== "starting") continue;
        output += `${event.line.replace(TERMINAL, "")}\n`;
        const link = /https:\/\/[^\s"'<>]+/.exec(output)?.[0];
        const code = WRITES[harness].code?.exec(output)?.[1];
        if (link && (WRITES[harness].asksForCode || code)) Object.assign(flow, { state: "waiting for you", link, code: code ?? null });
      }
      exit = await r.vm.exit;
    } finally {
      cancelAt();
    }
    let signIn: unknown;
    if (exit.code === 0 && !r.ending) {
      try {
        signIn = WRITES[harness].read(files);
      } catch {}
    }
    remove(harness);
    if (r.ending) return ended();
    if (exit.error && !exit.stopped) {
      p.log(`The sign-in of ${harnessName(harness)}: the agent VM could not start: ${exit.error}`);
      return notStarted();
    }
    if (exit.code !== 0 && r.answered) return finish(r, "refused", { code: "harness code not taken", harness });
    if (exit.code !== 0) return finish(r, "refused", { code: "harness sign-in stopped" });
    if (signIn === undefined) return finish(r, "refused", { code: "harness ended without sign-in", harness });
    try {
      p.take(harness, signIn);
      finish(r, "done", null);
    } catch (error) {
      finish(r, "refused", error instanceof Invalid && error.coded ? error.coded : { code: "harness sign-in not kept" });
    }
  }

  const copy = (flow: SignInFlow): SignInFlow => ({ ...flow });
  const under = (harness: SignsIn, what: string) => {
    const r = running.get(harness);
    if (!r) throw new Plain(`No sign-in of ${harnessName(harness)} ${what}.`, "refused", { code: "harness sign-in not waiting", harness });
    return r;
  };

  return {
    list: () => [...flows.values()].map(copy),
    start(harness) {
      if (stopped) throw new Plain("The engine is stopping.", "unavailable", { code: "engine stopping" });
      if (running.has(harness)) throw new Plain(`A sign-in of ${harnessName(harness)} is already under way: follow that one, or cancel it first.`, "refused", { code: "harness sign-in under way", harness });
      const now = p.clock.now();
      const flow: SignInFlow = { harness, state: "starting", link: null, code: null, asksForCode: WRITES[harness].asksForCode, startedAt: now, endsAt: now + p.timeoutMs, reason: null };
      const r: Running = { flow, answered: false, stopping: new AbortController(), ended: Promise.resolve() };
      flows.set(harness, flow);
      running.set(harness, r);
      p.log(`A sign-in of ${harnessName(harness)} begins in a throw-away agent VM.`);
      r.ended = run(r).catch((error) => {
        p.log(`A harness sign-in went wrong inside the engine (${(error as NodeJS.ErrnoException).code ?? "no code"}).`);
        remove(harness);
        finish(r, "refused", { code: "internal", where: "assistant engine" });
      });
      return copy(flow);
    },
    answer(harness, code) {
      if (!WRITES[harness].asksForCode) throw new Plain(`${harnessName(harness)} asks for no code here: type the code it shows on the page you open.`, "refused", { code: "harness asks no code", harness });
      const r = under(harness, "waits for a code now");
      if (r.flow.state !== "waiting for you") throw new Plain(`No sign-in of ${harnessName(harness)} waits for a code now.`, "refused", { code: "harness sign-in not waiting", harness });
      const words = code.trim();
      if (!/^[^\s#]+#[^\s#]+$/.test(words) || words.length > MAX_CODE || /^https?:/i.test(words)) {
        throw new Invalid("That is not the code the last page shows: copy all of it, with the # in it, and paste it again.", { code: "harness code wrong" });
      }
      r.answered = true;
      r.flow.state = "signing in";
      r.vm!.input.write(`${words}\n`);
      return copy(r.flow);
    },
    async cancel(harness) {
      const r = under(harness, "is under way");
      end(r, "cancelled");
      await r.ended;
      return copy(flows.get(harness)!);
    },
    async stop() {
      stopped = true;
      const all = [...running.values()];
      for (const r of all) end(r, "cancelled");
      await Promise.all(all.map((r) => r.ended));
    },
  };
}
