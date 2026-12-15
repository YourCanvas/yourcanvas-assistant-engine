import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import { claudeCodeBeside } from "../src/claude-code-release.ts";
import { SIGN_IN, startSignInVm } from "../src/harness-sign-in.ts";
import type { Asked } from "../src/filter.ts";
import { guest, type AgentVmExit, type AgentVmRun, type Starter } from "../src/starter.ts";
import { standInImage } from "./stand-ins/starter.ts";
import { testEngine, until } from "./support/engine.ts";
import { homePaths } from "../src/home.ts";

const dirOf = (t: test.TestContext) => {
  const dir = mkdtempSync(path.join(tmpdir(), "yce-si-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "folder"));
  mkdirSync(path.join(dir, "work"));
  return dir;
};

function recordingStarter() {
  const runs: AgentVmRun[] = [];
  let end!: (exit: AgentVmExit) => void;
  const input = new PassThrough();
  const starter: Starter = {
    async start(run) {
      runs.push(run);
      const exit = new Promise<AgentVmExit>((resolve) => (end = resolve));
      return { events: (async function* () {})(), exit, input, stop: async () => (end({ code: null, stopped: true }), exit) };
    },
  };
  return { starter, runs, input, end: (exit: AgentVmExit) => end(exit) };
}

const connectThrough = (socket: string, address: string) =>
  new Promise<string>((resolve, reject) => {
    const s = net.connect(socket, () => s.write(`CONNECT ${address} HTTP/1.1\r\nhost: ${address}\r\n\r\n`));
    s.once("data", (d) => (resolve(d.toString().split("\r\n")[0]!), s.destroy()));
    s.once("error", reject);
  });

test("each harness's own sign-in command and environment, its sign-in folder the VM's one writable folder, with a live input", async (t) => {
  for (const harness of ["claude code", "codex"] as const) {
    const dir = dirOf(t);
    const s = recordingStarter();
    const vm = await startSignInVm({ agentVm: { starter: s.starter, image: standInImage() }, harness, folder: path.join(dir, "folder"), work: path.join(dir, "work"), asked: () => {} });
    const [run] = s.runs;
    assert.equal(run!.image, standInImage());
    assert.equal(run!.harness, harness === "claude code" ? path.dirname(claudeCodeBeside(standInImage())) : undefined);
    assert.equal(run!.scratch, path.join(dir, "folder"));
    assert.equal(run!.input, true);
    assert.equal(run!.stdin, undefined);
    assert.deepEqual(readdirSync(run!.project), [], "the project folder is empty");
    assert.deepEqual(run!.command, SIGN_IN[harness]!.command);
    assert.deepEqual(run!.env, SIGN_IN[harness]!.env);
    vm.input.write("abc#def\n");
    assert.equal(s.input.read()?.toString(), "abc#def\n");
    s.end({ code: 0, stopped: false });
    assert.deepEqual(await vm.exit, { code: 0, stopped: false });
  }
  assert.deepEqual(SIGN_IN["claude code"]!.command, [guest.claude, "auth", "login", "--claudeai"]);
  assert.equal(SIGN_IN["claude code"]!.env.CLAUDE_CONFIG_DIR, guest.scratch);
  assert.deepEqual(SIGN_IN.codex!.command, [guest.codex, "login", "--device-auth", "-c", 'cli_auth_credentials_store="file"']);
  assert.equal(SIGN_IN.codex!.env.CODEX_HOME, guest.scratch);
});

test("Claude Code's sign-in, while Claude Code is not on this machine: fetched first by the agent VM's fetch, then its VM; without a fetch refused in a sentence, no VM started", async (t) => {
  const dir = dirOf(t);
  const s = recordingStarter();
  const image = path.join(dir, "agent-root.img");
  await assert.rejects(startSignInVm({ agentVm: { starter: s.starter, image }, harness: "claude code", folder: path.join(dir, "folder"), work: path.join(dir, "work"), asked: () => {} }), {
    message: `Claude Code ${guest.versions.claudeCode} is not on this machine, and this engine fetches nothing`,
  });
  assert.deepEqual(s.runs, []);
  assert.deepEqual(readdirSync(path.join(dir, "work")), []);
  const failing = async () => { throw new Plain("Claude Code could not be fetched from the stand-in: it answered 404. Nothing was kept."); };
  await assert.rejects(startSignInVm({ agentVm: { starter: s.starter, image, fetch: failing }, harness: "claude code", folder: path.join(dir, "folder"), work: path.join(dir, "work"), asked: () => {} }), /could not be fetched from the stand-in/);
  assert.deepEqual(s.runs, []);
  const fetched: string[] = [];
  const fetch = async (harness: string) => {
    fetched.push(harness);
    mkdirSync(path.dirname(claudeCodeBeside(image)), { recursive: true });
    writeFileSync(claudeCodeBeside(image), "", { mode: 0o755 });
  };
  const vm = await startSignInVm({ agentVm: { starter: s.starter, image, fetch }, harness: "claude code", folder: path.join(dir, "folder"), work: path.join(dir, "work"), asked: () => {} });
  assert.deepEqual(fetched, ["claude code"]);
  assert.equal((s.runs as AgentVmRun[]).at(-1)!.harness, path.dirname(claudeCodeBeside(image)));
  await vm.stop();
});

test("under a long work folder the VM's sockets fit the starter, outside it, and their folder is gone after the VM and after a start that fails", async (t) => {
  const dir = dirOf(t);
  const work = path.join(dir, "w".repeat(110 - Buffer.byteLength(dir)));
  mkdirSync(work);
  const s = recordingStarter();
  const vm = await startSignInVm({ agentVm: { starter: s.starter, image: standInImage() }, harness: "codex", folder: path.join(dir, "folder"), work, asked: () => {} });
  await vm.stop();
  const original = s.starter.start;
  s.starter.start = async (run) => (await original(run), Promise.reject(new Error("no VM here")));
  await assert.rejects(startSignInVm({ agentVm: { starter: s.starter, image: standInImage() }, harness: "codex", folder: path.join(dir, "folder"), work, asked: () => {} }), /no VM here/);

  assert.equal(s.runs.length, 2);
  for (const run of s.runs) {
    // The byte length itself: Node, which a stand-in connects through, takes 104, libkrun 103.
    for (const socket of [run.filterSocket, run.forwarderSocket]) {
      assert.ok(Buffer.byteLength(socket) <= 103, `${socket} is ${Buffer.byteLength(socket)} bytes`);
      assert.ok(!socket.startsWith(work + "/"));
    }
    assert.equal(path.dirname(run.filterSocket), path.dirname(run.forwarderSocket));
    assert.equal(existsSync(path.dirname(run.filterSocket)), false);
  }
  assert.deepEqual(readdirSync(work), []);
});

test("the filter allows the vendor's sign-in addresses only, for that VM only, and ends with it", async (t) => {
  assert.deepEqual(SIGN_IN["claude code"]!.allow, [{ host: "platform.claude.com", port: 443 }, { host: "api.anthropic.com", port: 443 }]);
  assert.deepEqual(SIGN_IN.codex!.allow, [{ host: "auth.openai.com", port: 443 }]);
  assert.deepEqual(SIGN_IN.opencode!.allow, [{ host: "opencode.ai", port: 443 }]);

  const vendor = net.createServer((c) => c.end("the stand-in vendor"));
  await new Promise<void>((resolve) => vendor.listen(0, "127.0.0.1", resolve));
  t.after(() => vendor.close());
  const port = (vendor.address() as net.AddressInfo).port;
  const dir = dirOf(t);
  const s = recordingStarter();
  const asked: Asked[] = [];
  const vm = await startSignInVm({
    agentVm: { starter: s.starter, image: "/the/image" }, harness: "codex", folder: path.join(dir, "folder"), work: path.join(dir, "work"),
    asked: (a) => asked.push(a), allow: [{ host: "127.0.0.1", port }],
  });
  const run = s.runs[0]!;
  assert.equal(await connectThrough(run.filterSocket, `127.0.0.1:${port}`), "HTTP/1.1 200 Connection Established");
  assert.equal(await connectThrough(run.filterSocket, "example.com:443"), "HTTP/1.1 403 Forbidden");
  assert.deepEqual(asked, [{ host: "127.0.0.1", port, allowed: true }, { host: "example.com", port: 443, allowed: false }]);
  const forwarded = await new Promise<string>((resolve) => {
    const c = net.connect(run.forwarderSocket, () => c.write("GET / HTTP/1.1\r\n\r\n"));
    let got = "";
    c.on("data", (d) => (got += d)).on("close", () => resolve(got)).on("error", () => resolve(got));
  });
  assert.equal(forwarded, "");

  await vm.stop();
  assert.equal(existsSync(run.filterSocket), false);
  assert.equal(existsSync(run.forwarderSocket), false);
  assert.deepEqual(readdirSync(path.join(dir, "work")), []);
  assert.ok(existsSync(path.join(dir, "folder")), "the sign-in's folder is the caller's");
  await assert.rejects(connectThrough(run.filterSocket, `127.0.0.1:${port}`));
});

test("a starter that refuses the run leaves no filter and no socket", async (t) => {
  const dir = dirOf(t);
  const starter: Starter = { start: async () => { throw new Error("no"); } };
  await assert.rejects(startSignInVm({ agentVm: { starter, image: "/the/image" }, harness: "codex", folder: path.join(dir, "folder"), work: path.join(dir, "work"), asked: () => {} }), /no/);
  assert.deepEqual(readdirSync(path.join(dir, "work")), []);
});

async function signIn(t: test.TestContext, { agentVms }: { agentVms?: number } = {}) {
  const e = await testEngine(t, { agentVms });
  const answers: string[] = [];
  const call = async (name: string, input: object = {}) => {
    const answer = await e.call(name, input);
    answers.push(JSON.stringify(answer));
    return answer as { ok: true; data: any } | { ok: false; error: { kind: string; message: string } };
  };
  const flow = async (harness: string) => ((await call("sign-in.list")) as { data: { signIns: any[] } }).data.signIns.find((f) => f.harness === harness);
  const reaches = async (harness: string, state: string) => {
    await until(async () => (await flow(harness))?.state === state, `the sign-in of ${harness} to be ${state}`);
    return flow(harness);
  };
  const folders = () => (existsSync(homePaths(e.home).signInVms) ? readdirSync(homePaths(e.home).signInVms) : []);
  const signInRuns = () => e.starter.runs.filter((r) => r.run.input);
  const running = () => signInRuns().filter((r) => !r.exit);
  const log = () => e.operatorLog.join("\n");
  const nothingLeaked = () => {
    assert.doesNotMatch(log(), /STANDINSECRET|stand-in\.invalid|STND-4X7QK|OCST-7KQ2|stand-in-code/);
    for (const text of answers) assert.doesNotMatch(text, /STANDINSECRET/);
  };
  const approve = () => writeFileSync(e.starter.signIn.approved, "");
  return { ...e, call, flow, reaches, folders, signInRuns, running, log, nothingLeaked, approve };
}

test("Claude Code signs in for a person's device: the link, the code pasted back, the file taken in, and nothing left", async (t) => {
  const s = await signIn(t);
  const started = await s.call("sign-in.start", { harness: "claude code" });
  assert.equal(started.ok, true, JSON.stringify(started));
  const waiting = await s.reaches("claude code", "waiting for you");
  assert.equal(waiting.asksForCode, true);
  assert.equal(waiting.code, null);
  const link = new URL(waiting.link);
  assert.equal(link.origin, "https://claude.stand-in.invalid");
  assert.equal(waiting.endsAt - waiting.startedAt, 10 * 60_000);
  const [vm] = s.signInRuns();
  assert.deepEqual(vm!.run.command, SIGN_IN["claude code"]!.command);
  assert.equal(path.dirname(vm!.run.scratch), path.join(homePaths(s.home).signInVms, "claude-code"));

  const notACode = await s.call("sign-in.answer", { harness: "claude code", code: "123456" });
  assert.equal(!notACode.ok && notACode.error.kind, "invalid");
  const answered = await s.call("sign-in.answer", { harness: "claude code", code: ` stand-in-code#${link.searchParams.get("state")} ` });
  assert.equal(answered.ok && answered.data.state, "signing in");
  const done = await s.reaches("claude code", "done");
  assert.equal(done.link, null);
  assert.equal(done.reason, null);

  const status = ((await s.call("sign-in.status")) as { data: { signIns: any[] } }).data.signIns.find((x) => x.harness === "claude code");
  assert.equal(status.state, "present");
  assert.equal(status.kind, "subscription");
  assert.match(JSON.parse(readFileSync(homePaths(s.home).signIn("claude code"), "utf8")).claudeAiOauth.refreshToken, /^sk-ant-ort01-/);
  assert.deepEqual(s.running(), []);
  assert.deepEqual(s.folders(), []);
  assert.match(s.log(), /A sign-in of Claude Code begins in a throw-away agent VM/);
  assert.match(s.log(), /The sign-in of Claude Code ended: done\./);
  s.nothingLeaked();
});

test("Codex signs in with its link and one-time code, and asks for no code back", async (t) => {
  const s = await signIn(t);
  assert.equal((await s.call("sign-in.start", { harness: "codex" })).ok, true);
  const waiting = await s.reaches("codex", "waiting for you");
  assert.equal(waiting.link, "https://auth.stand-in.invalid/codex/device");
  assert.equal(waiting.code, "STND-4X7QK");
  assert.equal(waiting.asksForCode, false);
  const answer = await s.call("sign-in.answer", { harness: "codex", code: "a#b" });
  assert.equal(!answer.ok && answer.error.kind, "refused");
  s.approve();
  await s.reaches("codex", "done");
  assert.ok(existsSync(homePaths(s.home).signIn("codex")));
  assert.deepEqual(s.running(), []);
  assert.deepEqual(s.folders(), []);
  s.nothingLeaked();
});

test("OpenCode signs in with its OpenCode account: the console's link and one-time code, no code back; the account kept as a subscription for OpenCode Go, and nothing left", async (t) => {
  const s = await signIn(t);
  assert.equal((await s.call("sign-in.start", { harness: "opencode" })).ok, true);
  const waiting = await s.reaches("opencode", "waiting for you");
  assert.equal(waiting.link, "https://console.stand-in.invalid/device?user_code=OCST-7KQ2");
  assert.equal(waiting.code, "OCST-7KQ2");
  assert.equal(waiting.asksForCode, false);
  const [vm] = s.signInRuns();
  assert.deepEqual(vm!.run.command, [guest.opencode, "auth", "login", "opencode", "--method", "device"]);
  assert.equal(vm!.run.env.XDG_DATA_HOME, `${guest.scratch}/opencode/data`);
  assert.equal(vm!.run.env.OPENCODE_API_KEY, undefined, "never the variable that wakes its console");
  const answer = await s.call("sign-in.answer", { harness: "opencode", code: "a#b" });
  assert.equal(!answer.ok && answer.error.kind, "refused");
  s.approve();
  await s.reaches("opencode", "done");
  const status = ((await s.call("sign-in.status")) as { data: { signIns: any[] } }).data.signIns.find((x) => x.harness === "opencode");
  assert.deepEqual([status.state, status.kind, status.provider], ["present", "subscription", "go"]);
  assert.ok(status.goodUntil > Date.now(), "until when its access token lasts");
  const kept = JSON.parse(readFileSync(homePaths(s.home).signIn("opencode"), "utf8"));
  assert.deepEqual(Object.keys(kept).sort(), ["access", "expires", "provider", "refresh", "renewed"]);
  assert.match(kept.refresh, /^ocr_STANDINSECRET/);
  const remove = await s.call("sign-in.remove", { harness: "opencode" });
  assert.equal(!remove.ok && (remove.error as unknown as { code: string }).code, "harness sign-in refreshed");
  assert.deepEqual(s.running(), []);
  assert.deepEqual(s.folders(), []);
  s.nothingLeaked();
});

test("a wrong code is refused in words, and the VM and its folder go; a new start begins again", async (t) => {
  const s = await signIn(t);
  await s.call("sign-in.start", { harness: "claude code" });
  await s.reaches("claude code", "waiting for you");
  await s.call("sign-in.answer", { harness: "claude code", code: "stand-in-code#not-the-state" });
  assert.deepEqual((await s.reaches("claude code", "refused")).reason, { code: "harness code not taken", harness: "claude code" });
  assert.deepEqual(s.running(), []);
  assert.deepEqual(s.folders(), []);
  assert.equal((await s.call("sign-in.answer", { harness: "claude code", code: "a#b" })).ok, false);
  assert.equal((await s.call("sign-in.start", { harness: "claude code" })).ok, true);
  await s.reaches("claude code", "waiting for you");
  s.nothingLeaked();
});

test("a person who walks away: the sign-in times out on the engine's clock and the VM goes", async (t) => {
  const s = await signIn(t);
  await s.call("sign-in.start", { harness: "codex" });
  await s.reaches("codex", "waiting for you");
  s.clock.advance(10 * 60_000);
  assert.deepEqual((await s.reaches("codex", "timed out")).reason, { code: "harness sign-in timed out", minutes: 10 });
  assert.deepEqual(s.running(), []);
  assert.deepEqual(s.folders(), []);
});

test("a VM that dies, a code that runs out, a harness that ends without a sign-in or with one the engine refuses: refused in words", async (t) => {
  const s = await signIn(t);
  await s.call("sign-in.start", { harness: "claude code" });
  await s.reaches("claude code", "waiting for you");
  s.starter.signIn.kill();
  assert.deepEqual((await s.reaches("claude code", "refused")).reason, { code: "harness sign-in stopped" });
  assert.deepEqual(s.folders(), []);

  s.approve();
  s.starter.signIn.behaviour = "expires";
  await s.call("sign-in.start", { harness: "codex" });
  assert.deepEqual((await s.reaches("codex", "refused")).reason, { code: "harness sign-in stopped" });

  s.starter.signIn.behaviour = "nothing";
  await s.call("sign-in.start", { harness: "codex" });
  assert.deepEqual((await s.reaches("codex", "refused")).reason, { code: "harness ended without sign-in", harness: "codex" });

  s.starter.signIn.behaviour = "token only";
  await s.call("sign-in.start", { harness: "codex" });
  const invalid = (await s.reaches("codex", "refused")).reason;
  assert.deepEqual([invalid.code, invalid.harness], ["harness sign-in invalid", "codex"]);
  assert.equal(existsSync(homePaths(s.home).signIn("codex")), false);
  await s.call("sign-in.start", { harness: "opencode" });
  const account = (await s.reaches("opencode", "refused")).reason;
  assert.deepEqual([account.code, account.harness], ["harness sign-in invalid", "opencode"]);
  s.starter.signIn.behaviour = "nothing";
  await s.call("sign-in.start", { harness: "opencode" });
  assert.deepEqual((await s.reaches("opencode", "refused")).reason, { code: "harness ended without sign-in", harness: "opencode" });
  s.starter.signIn.behaviour = "link";
  await s.call("sign-in.start", { harness: "opencode" });
  assert.deepEqual((await s.reaches("opencode", "refused")).reason, { code: "harness ended without sign-in", harness: "opencode" });
  assert.equal(existsSync(homePaths(s.home).signIn("opencode")), false);
  for (const behaviour of ["link", "big"]) {
    s.starter.signIn.behaviour = behaviour;
    await s.call("sign-in.start", { harness: "codex" });
    assert.deepEqual((await s.reaches("codex", "refused")).reason, { code: "harness ended without sign-in", harness: "codex" }, behaviour);
  }
  assert.equal(existsSync(homePaths(s.home).signIn("codex")), false);
  assert.deepEqual(s.running(), []);
  assert.deepEqual(s.folders(), []);
  s.nothingLeaked();
});

test("one sign-in at a time per harness: of two starts at once one begins; the other harness may begin meanwhile", async (t) => {
  const s = await signIn(t, { agentVms: 2 });
  const both = await Promise.all([1, 2].map(() => s.call("sign-in.start", { harness: "claude code" })));
  assert.deepEqual(both.map((a) => a.ok).sort(), [false, true]);
  const refused = both.find((a) => !a.ok) as unknown as { error: { kind: string; code: string } };
  assert.equal(refused.error.kind, "refused");
  assert.equal(refused.error.code, "harness sign-in under way");
  assert.equal((await s.call("sign-in.start", { harness: "codex" })).ok, true);
  await s.reaches("claude code", "waiting for you");
  await s.reaches("codex", "waiting for you");
  assert.equal(s.signInRuns().length, 2);
});

test("a sign-in's VM is a place in the home's budget of agent VMs: with one place, another harness's sign-in waits for it, and a cancel ends the wait", async (t) => {
  const s = await signIn(t);
  s.starter.signIn.behaviour = "hang";
  await s.call("sign-in.start", { harness: "claude code" });
  await s.reaches("claude code", "waiting for you");
  await s.call("sign-in.start", { harness: "codex" });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await s.flow("codex")).state, "starting", "it waits for the place");
  assert.equal(s.signInRuns().length, 1, "no second VM");
  const cancelled = await s.call("sign-in.cancel", { harness: "codex" });
  assert.deepEqual(cancelled.ok && [cancelled.data.state, cancelled.data.reason], ["cancelled", { code: "sign-in cancelled" }]);
  assert.equal(s.signInRuns().length, 1, "a cancelled wait starts no VM");

  await s.call("sign-in.start", { harness: "codex" });
  assert.equal((await s.call("sign-in.cancel", { harness: "claude code" })).ok, true);
  await s.reaches("codex", "waiting for you");
  assert.equal(s.signInRuns().length, 2, "Codex's VM once Claude Code's was gone");
});

test("a cancel ends it at once, a harness that does not listen too; the engine's stop removes what still runs", async (t) => {
  const s = await signIn(t);
  s.starter.signIn.behaviour = "hang";
  await s.call("sign-in.start", { harness: "claude code" });
  await s.reaches("claude code", "waiting for you");
  const cancelled = await s.call("sign-in.cancel", { harness: "claude code" });
  assert.equal(cancelled.ok && cancelled.data.state, "cancelled");
  assert.deepEqual(s.running(), []);
  assert.deepEqual(s.folders(), []);
  assert.equal((await s.call("sign-in.cancel", { harness: "claude code" })).ok, false);

  await s.call("sign-in.start", { harness: "codex" });
  await s.reaches("codex", "waiting for you");
  await s.stop();
  assert.deepEqual(s.running(), []);
  assert.deepEqual(s.folders(), []);
  assert.match(s.log(), /The sign-in of Codex ended: cancelled/);
});

test("an agent VM that cannot start is refused in words that say what to do, and its words go to the log", async (t) => {
  const s = await signIn(t);
  s.starter.cannotSetUp = "the starter could not be run: spawn yce-starter ENOENT";
  await s.call("sign-in.start", { harness: "codex" });
  const refused = await s.reaches("codex", "refused");
  assert.deepEqual(refused.reason, { code: "sign-in vm not ready" });
  assert.match(s.log(), /The sign-in of Codex: the agent VM could not start: the starter could not be run/);
  assert.deepEqual(s.folders(), []);
});

test("a link that comes in pieces is shown whole", async (t) => {
  const s = await signIn(t);
  s.starter.signIn.behaviour = "split link";
  await s.call("sign-in.start", { harness: "claude code" });
  assert.match((await s.reaches("claude code", "waiting for you")).link, /&state=[a-z0-9]+$/);
});

test("what an engine that did not stop left of a sign-in is removed at its next start", async (t) => {
  const s = await signIn(t);
  await s.stop();
  mkdirSync(path.join(homePaths(s.home).signInVms, "codex", "files"), { recursive: true });
  writeFileSync(path.join(homePaths(s.home).signInVms, "codex", "files", "auth.json"), "{}");
  await s.start();
  assert.deepEqual(s.folders(), []);
});
