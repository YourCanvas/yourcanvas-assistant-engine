import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { testEngine, until } from "./support/engine.ts";

const MAIL = "8d0c2f4e-1b9a-4c3d-9e7f-0a1b2c3d4e5f";
const TASK = { name: "ask", kind: "agent run", what: { prompt: "Say ready." }, accounts: [MAIL], when: "by hand" };

async function withAgentTask(t: TestContext, { signedIn = true, homeBytes }: { signedIn?: boolean; homeBytes?: number } = {}) {
  const e = await testEngine(t, { homeBytes });
  e.connectionEngine.accounts.push({ id: MAIL, source: "webmail", name: "test mailbox", settings: {}, addedAt: "2026-11-20T10:00:00.000Z" });
  await e.listed();
  const taskFile = path.join(e.home, "task.json");
  writeFileSync(taskFile, JSON.stringify(TASK));
  assert.equal((await e.command("task", "add", taskFile)).ok, true);
  const signIn = e.vendor.claudeSignIn();
  if (signedIn) {
    const file = path.join(e.home, "credentials.json");
    writeFileSync(file, JSON.stringify(signIn));
    assert.equal((await e.command("sign-in", "take", "claude code", file)).ok, true);
  }
  return { ...e, signIn };
}

const lines = (run: { events: { stream: string; line: string }[] }) =>
  run.events.filter((e) => e.stream === "stdout").map((e) => JSON.parse(e.line)).filter((l) => "step" in l);
const canConnect = (socket: string) =>
  new Promise<boolean>((resolve) => {
    const c = net.connect(socket, () => (c.destroy(), resolve(true)));
    c.on("error", () => resolve(false));
  });

test("the model call goes out with the stand-in and arrives at the vendor with the engine's sign-in", async (t) => {
  const e = await withAgentTask(t);
  e.vendor.claudeReply = () => "ready from the stand-in vendor";
  e.starter.script = [{ model: "Say ready." }];

  const answer = await e.command("task", "run", "ask");
  assert.equal(answer.ok, true, answer.output);

  const [run] = e.starter.runs;
  assert.equal(run.harness, "claude code");
  assert.deepEqual(lines(run), [{ step: "model", status: 200, text: "ready from the stand-in vendor" }]);
  assert.deepEqual(e.vendor.calls.map((c) => [c.method, c.path, c.signedIn]), [["POST", "/v1/messages", true]]);
  assert.ok(!e.vendor.calls[0].headerNames.includes("x-api-key"));

  const standIn = JSON.parse(Object.entries(run.files).find(([name]) => name.endsWith("/.credentials.json"))![1]).claudeAiOauth;
  const real = e.signIn.claudeAiOauth;
  assert.notEqual(standIn.accessToken, real.accessToken);
  assert.notEqual(standIn.refreshToken, real.refreshToken);
  assert.match(standIn.accessToken, /^sk-ant-oat01-[A-Za-z0-9_-]{40,}$/);
  assert.match(standIn.refreshToken, /^sk-ant-ort01-[A-Za-z0-9_-]{40,}$/);
  assert.deepEqual([standIn.scopes, standIn.subscriptionType, standIn.rateLimitTier], [real.scopes, real.subscriptionType, real.rateLimitTier]);
  assert.ok(standIn.expiresAt >= e.clock.now() + 300 * 86_400_000, "a stand-in that never looks expired");
  assert.equal(run.run.env.CLAUDE_CONFIG_DIR, path.dirname(Object.keys(run.files).find((n) => n.endsWith("/.credentials.json"))!));
  assert.equal(run.run.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:8317");
  assert.equal(run.run.env.HTTPS_PROXY, "http://127.0.0.1:3128");
});

test("a run without a sign-in for its harness ends saying how to take one in, and starts no VM", async (t) => {
  const e = await withAgentTask(t, { signedIn: false });
  await e.useHarness("claude code");
  const answer = await e.command("task", "run", "ask");
  assert.deepEqual(answer, {
    ok: false,
    output: 'The run of "ask" ended: harness not signed in (harness claude code).',
  });
  assert.equal(e.starter.runs.length, 0);
});

test("the filter allows nothing, the sign-in addresses neither; the vendor and the engines only through the forwarder; the log lists each address", async (t) => {
  const e = await withAgentTask(t);
  const vendor = new URL(e.vendor.url).host;
  const connectionEngine = new URL(e.connectionEngine.url).host;
  e.starter.script = [
    { model: "hello" },
    { connect: vendor, around: true },
    { connect: connectionEngine },
    { connect: "api.anthropic.com:443" },
    { connect: "example.com:443" },
    { get: "http://example.com/?q=CONTENT-IN-A-QUERY" },
    { connect: "example.com:443" },
    { connect: "platform.claude.com:443" },
    { connect: "auth.openai.com:443" },
  ];
  assert.equal((await e.command("task", "run", "ask")).ok, true);
  assert.equal(e.starter.runs[0]!.run.input, undefined, "a run has no live input");

  assert.deepEqual(lines(e.starter.runs[0]), [
    { step: "model", status: 200, text: "ready" },
    // Claude Code asks api.anthropic.com for its sign-in's profile itself: the vendor's
    // address is never a tunnel, whatever the vendor is, so nothing reaches it round the forwarder.
    { step: "connect", to: vendor, status: 403 },
    { step: "connect", to: connectionEngine, status: 403 },
    { step: "connect", to: "api.anthropic.com:443", status: 403 },
    { step: "connect", to: "example.com:443", status: 403 },
    { step: "get", status: 403 },
    { step: "connect", to: "example.com:443", status: 403 },
    { step: "connect", to: "platform.claude.com:443", status: 403 },
    { step: "connect", to: "auth.openai.com:443", status: 403 },
  ]);
  assert.deepEqual(e.vendor.calls.map((c) => c.signedIn), [true]);

  const log = (await e.command("log")).output;
  assert.match(log, new RegExp(`\\n  addresses: ${vendor} refused, ${connectionEngine} refused, api.anthropic.com:443 refused, example.com:443 refused, example.com:80 refused, platform.claude.com:443 refused, auth.openai.com:443 refused\\n`));
  assert.doesNotMatch(log, /CONTENT-IN-A-QUERY|\?q=/);
});

test("the filter and the forwarder exist for that one run and are gone after it", async (t) => {
  const e = await withAgentTask(t);
  e.starter.script = [{ model: "one" }];
  assert.equal((await e.command("task", "run", "ask")).ok, true);
  assert.equal((await e.command("task", "run", "ask")).ok, true);

  const [first, second] = e.starter.runs;
  assert.deepEqual([first.socketsAtStart, second.socketsAtStart], [{ filter: true, forwarder: true }, { filter: true, forwarder: true }]);
  assert.notEqual(first.run.filterSocket, second.run.filterSocket);
  assert.notEqual(first.run.forwarderSocket, second.run.forwarderSocket);
  for (const socket of [first.run.filterSocket, first.run.forwarderSocket, second.run.filterSocket, second.run.forwarderSocket]) {
    assert.equal(existsSync(socket), false);
    assert.equal(await canConnect(socket), false);
  }
  for (const folder of [first.run.project, first.run.scratch, second.run.project, second.run.scratch]) assert.equal(existsSync(folder), false);
  assert.notEqual(
    JSON.parse(first.files[Object.keys(first.files).find((n) => n.endsWith("/.credentials.json"))!]).claudeAiOauth.accessToken,
    JSON.parse(second.files[Object.keys(second.files).find((n) => n.endsWith("/.credentials.json"))!]).claudeAiOauth.accessToken,
    "a stand-in per run",
  );
});

test("under a long home and at a run number of six digits, the VM's sockets fit the starter, and their folder is gone after the run and after a start that fails", async (t) => {
  const e = await withAgentTask(t, { homeBytes: 91 });
  await e.stop();
  const db = new DatabaseSync(path.join(e.home, "engine.db"));
  db.prepare("insert into sqlite_sequence (name, seq) values ('runs', 123455)").run();
  db.close();
  await e.start();
  e.starter.script = [{ model: "one" }];
  assert.equal((await e.command("task", "run", "ask")).ok, true);
  const failing: { filterSocket: string; forwarderSocket: string }[] = [];
  e.starter.start = async (run) => (failing.push(run), Promise.reject(new Error("no VM here")));
  assert.equal((await e.command("task", "run", "ask")).ok, false);

  const [{ run, socketsAtStart }] = e.starter.runs;
  assert.ok(run.project.startsWith(path.join(e.home, "runs", "123456") + "/"));
  assert.deepEqual(socketsAtStart, { filter: true, forwarder: true });
  for (const given of [run, failing[0]!]) {
    // The byte length itself: the stand-in starter connects through Node, which takes 104, libkrun 103.
    for (const socket of [given.filterSocket, given.forwarderSocket]) {
      assert.ok(Buffer.byteLength(socket) <= 103, `${socket} is ${Buffer.byteLength(socket)} bytes`);
      assert.ok(!socket.startsWith(e.home + "/"));
    }
    assert.equal(path.dirname(given.filterSocket), path.dirname(given.forwarderSocket));
    assert.equal(existsSync(path.dirname(given.filterSocket)), false);
  }
});

test("a call to the forwarder without the run's stand-in, or not a model call, is refused and never reaches the vendor", async (t) => {
  const e = await withAgentTask(t);
  e.starter.script = [{ model: "fine" }, { model: "elsewhere", path: "/api/oauth/profile" }, { model: "up", path: "/v1/messages/../../admin" }, { model: "no path", path: "http://[" }, { model: "still here" }];
  const original = e.starter.start;
  e.starter.start = async (run) => {
    const file = readdirSync(run.project, { recursive: true }).map(String).find((n) => n.endsWith(".credentials.json"))!;
    const full = path.join(run.project, file);
    const json = JSON.parse(readFileSync(full, "utf8"));
    json.claudeAiOauth.accessToken = "sk-ant-oat01-not-the-run-s-stand-in";
    writeFileSync(full, JSON.stringify(json));
    return original(run);
  };
  assert.equal((await e.command("task", "run", "ask")).ok, true);
  assert.deepEqual(lines(e.starter.runs[0]), [401, 403, 403, 403, 401].map((status) => ({ step: "model", status })));
  assert.equal(e.vendor.calls.length, 0);
});

test("a model call that unpacks past the largest one is refused without unpacking it whole, and the engine goes on", async (t) => {
  const e = await withAgentTask(t);
  e.vendor.claudeReply = () => "still up";
  e.starter.script = [{ model: "bomb", gzip: 128 * 1024 * 1024 }, { model: "after" }];

  assert.equal((await e.command("task", "run", "ask")).ok, true);

  assert.deepEqual(lines(e.starter.runs[0]), [{ step: "model", status: 413 }, { step: "model", status: 200, text: "still up" }]);
  assert.equal(e.vendor.calls.length, 1, "the bomb never reached the vendor");
  assert.deepEqual(e.operatorLog, ["run 1 took 3 input and 0 output tokens, Claude Code with its default model"], "only the run's token use");
});

test("no token, and no part of one, in the log, an answer, the run's command line, environment or folders", async (t) => {
  const e = await withAgentTask(t);
  e.starter.script = [{ model: "hello" }, { connect: new URL(e.vendor.url).host, around: true }, { connect: "example.com:443" }];
  const answers = [await e.command("task", "run", "ask"), await e.command("log"), await e.command("result", "ask"), await e.command("sign-in", "take", "claude code", "/nope")];

  const real = e.signIn.claudeAiOauth;
  const run = e.starter.runs[0];
  const standIn = JSON.parse(Object.entries(run.files).find(([n]) => n.endsWith("/.credentials.json"))![1]).claudeAiOauth;
  // Every Claude token begins with its kind (sk-ant-oat01-, sk-ant-ort01-); the rest is the secret.
  const secrets = [real.accessToken, real.refreshToken, standIn.refreshToken].map((s: string) => s.replace(/^sk-ant-[a-z]+\d+-/, ""));
  secrets.push(...e.connectionEngine.tokens.map((token) => token.secret.replace(/^yce_/, "")));
  assert.equal(e.connectionEngine.tokens.length, 1);
  const homeFiles = readdirSync(e.home, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && !f.name.startsWith("sign-in-") && f.name !== "credentials.json")
    .map((f) => readFileSync(path.join(f.parentPath, f.name), "latin1"));
  const seen = [
    ...answers.map((a) => a.output),
    ...e.operatorLog,
    JSON.stringify(run.run.command),
    JSON.stringify(run.run.env),
    ...Object.entries(run.files).filter(([n]) => !n.endsWith("/.credentials.json")).flat(),
    ...run.events.map((x) => x.line),
    ...homeFiles,
  ].join("\n");
  for (const secret of secrets) {
    assert.ok(!seen.includes(secret), "a whole token");
    assert.ok(!seen.includes(secret.slice(0, 12)), "a token's first twelve characters");
  }
  for (const part of [standIn.accessToken.slice(13, 25), real.accessToken.slice(13, 25)]) {
    assert.ok(!JSON.stringify(run.run.command).includes(part));
    assert.ok(!JSON.stringify(run.run.env).includes(part));
  }
});

test("what an engine stopped during a run left in its home, the run's folder with the stand-in and the agent VM's work folder, is gone once it starts again", async (t) => {
  const e = await withAgentTask(t);
  e.starter.script = [{ hang: true }];
  const pending = e.command("task", "run", "ask").catch(() => undefined);
  await until(() => e.starter.runs.length === 1 && e.starter.runs[0].events.length > 0, "the harness");
  const folder = path.join(e.home, "runs", "1");
  assert.ok(existsSync(path.join(folder, "project", "config", ".credentials.json")));
  await e.stop();
  await pending;
  const vm = path.join(e.home, "vms", "vm-left");
  mkdirSync(path.join(vm, "run"), { recursive: true });
  writeFileSync(path.join(vm, "run", "env"), "env");
  await e.start();
  assert.deepEqual([existsSync(folder), existsSync(vm)], [false, false]);
  assert.match((await e.command("log")).output, /\n  outcome: cut off by a restart \(of engine\)(\n|$)/);
});
