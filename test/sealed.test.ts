import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { readSealed, sealedPath, writeSealed } from "@yourcanvas/protocol/sealed";
import { request } from "../src/command-socket.ts";
import { startStandInConnectionEngine } from "./stand-ins/connection-engine.ts";
import { AGENT_TASK } from "./support/agent-task.ts";
import { tempHome, testEngine } from "./support/engine.ts";
import { account, MAIL, read } from "./support/task.ts";

const SRC = path.join(import.meta.dirname, "..", "src");

function holding(dir: string, text: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .filter((file) => readFileSync(file).includes(text));
}

test("with the key, a sign-in taken in and the one the refresher writes back are kept sealed: no token in any file of the home", async (t) => {
  const key = randomBytes(32);
  const e = await testEngine(t, { key });
  e.connectionEngine.accounts.push(account(MAIL, "webmail", "test mailbox"));
  e.connectionEngine.operations.push(read("webmail", "newest-mails", [MAIL]));
  await e.listed();
  const own = await e.call("key.get");
  assert.ok(own.ok);
  const { publicKey } = own.data as { publicKey: string };
  assert.equal(existsSync(path.join(e.home, "device-key.json")), false);
  assert.ok(existsSync(path.join(e.home, "device-key.json.sealed")));

  const signIn = e.vendor.claudeSignIn();
  signIn.claudeAiOauth.expiresAt = e.clock.now() + 30 * 60_000;
  const given = path.join(path.dirname(e.home), `${path.basename(e.home)}-given.json`);
  writeFileSync(given, JSON.stringify(signIn));
  t.after(() => rmSync(given, { force: true }));
  assert.equal((await e.command("sign-in", "take", "claude code", given)).ok, true);
  const file = path.join(e.home, "sign-in-claude-code.json");
  assert.equal(existsSync(file), false);
  assert.equal(JSON.parse(readSealed(file, key)).claudeAiOauth.refreshToken, signIn.claudeAiOauth.refreshToken);

  const task = path.join(e.home, "task.json");
  writeFileSync(task, JSON.stringify({ ...AGENT_TASK, accounts: [MAIL], limits: { seconds: 3600 } }));
  assert.equal((await e.command("task", "add", task)).ok, true);
  e.starter.script = [{ turn: "ready" }];
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  assert.deepEqual(e.vendor.refreshes.map((r) => r.outcome), ["renewed"]);
  const renewed = JSON.parse(readSealed(file, key)).claudeAiOauth;
  assert.notEqual(renewed.refreshToken, signIn.claudeAiOauth.refreshToken);
  assert.equal(existsSync(file), false);
  for (const token of [signIn.claudeAiOauth.accessToken, signIn.claudeAiOauth.refreshToken, renewed.accessToken, renewed.refreshToken]) {
    assert.deepEqual(holding(e.home, token), []);
  }

  await e.restart();
  const answers = async (name: string): Promise<any> => {
    const answer = await e.call(name);
    assert.ok(answer.ok);
    return answer.data;
  };
  assert.equal((await answers("key.get")).publicKey, publicKey);
  assert.equal((await answers("sign-in.status")).signIns.find((s: { harness: string }) => s.harness === "claude code").state, "present");
});

test("the service started with --sealed takes its key from standard input and reads the sign-ins sealed under it; a key of another length is refused in a sentence", async (t) => {
  const home = tempHome(t);
  const key = randomBytes(32);
  writeSealed(path.join(home, "sign-in-codex.json"), key, JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-proj-standinstandinstandinstandinstandinstand" }));
  const connectionEngine = await startStandInConnectionEngine({ now: Date.now });
  const services: ReturnType<typeof spawn>[] = [];
  // The services go first: the stand-in's close throws on drift, and a hook that throws skips the hooks after it.
  t.after(() => {
    for (const service of services) service.kill("SIGKILL");
    return connectionEngine.close();
  });
  const start = (given: Buffer) => {
    const service = spawn(process.execPath, [path.join(SRC, "main.ts"), "--home", home, "--connection-engine", connectionEngine.url, "--sealed"], { stdio: ["pipe", "pipe", "pipe"] });
    services.push(service);
    service.stdin.end(`${given.toString("base64url")}\n`);
    return service;
  };

  const short = start(randomBytes(16));
  let said = "";
  short.stderr.on("data", (d) => (said += d));
  const [code] = await once(short, "exit");
  assert.equal(code, 2);
  assert.equal(said, "The key on standard input is not one of 32 bytes.\n");

  const service = start(key);
  const [ready] = await once(service.stdout, "data");
  assert.match(String(ready), /The engine runs/);
  const status = await request(home, "sign-in.status", {});
  assert.ok(status.ok);
  assert.equal((status.data as any).signIns.find((s: { harness: string }) => s.harness === "codex").state, "present");
});
