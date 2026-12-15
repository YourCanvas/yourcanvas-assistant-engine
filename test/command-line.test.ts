import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { once } from "node:events";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { homePaths } from "../src/home.ts";
import { socketFolder } from "@yourcanvas/protocol/socket-folder";
import { startStandInConnectionEngine } from "./stand-ins/connection-engine.ts";
import { tempHome } from "./support/engine.ts";

const run = promisify(execFile);
const SRC = path.join(import.meta.dirname, "..", "src");

async function cli(...args: string[]): Promise<{ code: number; out: string }> {
  try {
    const { stdout } = await run(process.execPath, [path.join(SRC, "cli.ts"), ...args]);
    return { code: 0, out: stdout };
  } catch (error: any) {
    return { code: error.code, out: `${error.stdout}${error.stderr}` };
  }
}

test("the service starts with a home and the connection engine's address; the command line reaches it over the socket", async (t) => {
  const home = tempHome(t);
  chmodSync(home, 0o755);
  const connectionEngine = await startStandInConnectionEngine({ now: Date.now });
  const service = spawn(process.execPath, [path.join(SRC, "main.ts"), "--home", home, "--connection-engine", connectionEngine.url], { stdio: ["ignore", "pipe", "inherit"] });
  // The service goes first: the stand-in's close throws on drift, and a hook that throws skips the hooks after it.
  t.after(() => {
    service.kill("SIGKILL");
    return connectionEngine.close();
  });
  const [ready] = await once(service.stdout!, "data");
  assert.match(String(ready), /The engine runs/);

  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.ok(statSync(homePaths(home).socket).isSocket());

  const health = await cli("--home", home, "--json", "health");
  assert.equal(health.code, 0);
  assert.equal(JSON.parse(health.out).data.version, JSON.parse(readFileSync(path.join(SRC, "..", "package.json"), "utf8")).version);
  const missing = await cli("--home", home, "--json", "task", "run", "evening");
  assert.deepEqual([missing.code, JSON.parse(missing.out).error], [1, { kind: "not found", code: "no such task", task: "evening" }]);

  const events = spawn(process.execPath, [path.join(SRC, "cli.ts"), "--home", home, "--json", "events", "after", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => events.kill("SIGKILL"));
  let lines = "";
  events.stdout!.setEncoding("utf8");
  for await (const chunk of events.stdout!) if ((lines += chunk).includes("\n")) break;
  assert.deepEqual(Object.keys(JSON.parse(lines.split("\n")[0])), ["ok", "data"]);
  events.kill("SIGTERM");

  service.kill("SIGTERM");
  assert.deepEqual(await once(service, "exit"), [0, null]);
  assert.equal(existsSync(homePaths(home).socket), false);
  assert.deepEqual(await cli("--home", home, "health"), { code: 1, out: "The engine is not running with this home.\n" });
});

const LONG_HOME = `/Users/${"a".repeat(32)}/Library/Application Support/yourcanvas-supervisor/assistant-engine`;

test("the command line's socket fits macOS's 103 bytes under a home of a 32-letter user name, in a folder only its owner can enter", async (t) => {
  const home = tempHome(t, Buffer.byteLength(LONG_HOME));
  assert.ok(Buffer.byteLength(path.join(home, "engine.sock")) > 103, "inside the home it would not fit");
  const service = spawn(process.execPath, [path.join(SRC, "main.ts"), "--home", home, "--connection-engine", "http://127.0.0.1:9"], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => service.kill("SIGKILL"));
  const [ready] = await once(service.stdout!, "data");
  assert.match(String(ready), /The engine runs/);

  const socket = homePaths(home).socket;
  assert.match(socket, /^\/tmp\/yca-[0-9a-f]{16}\/engine\.sock$/);
  assert.ok(Buffer.byteLength(socket) <= 103);
  assert.equal(statSync(path.dirname(socket)).mode & 0o777, 0o700);
  assert.equal((await cli("--home", home, "--json", "health")).code, 0);
  service.kill("SIGTERM");
  await once(service, "exit");
});

test("a folder for the socket that someone else could enter is refused, and the engine does not start", async (t) => {
  const home = tempHome(t);
  mkdirSync(socketFolder("assistant engine", home), { mode: 0o755 });
  chmodSync(socketFolder("assistant engine", home), 0o755);
  const started = await run(process.execPath, [path.join(SRC, "main.ts"), "--home", home, "--connection-engine", "http://127.0.0.1:9"]).catch((error) => error);
  assert.notEqual(started.code, 0);
  const refused = new RegExp(`The folder for the engine's socket, ${socketFolder("assistant engine", home)}, is not a folder of this user's own that only they can enter: remove it, then start the engine again\\.`);
  assert.match(started.stderr, refused);
  let reached = false;
  const standIn = net.createServer((conn) => ((reached = true), conn.end(`${JSON.stringify({ ok: true, data: {} })}\n`)));
  await new Promise<void>((resolve) => standIn.listen(homePaths(home).socket, resolve));
  t.after(() => standIn.close());
  const health = await cli("--home", home, "health");
  assert.equal(health.code, 1);
  assert.match(health.out, refused);
  assert.equal(reached, false);
});

test("the command line needs to be told the home", async () => {
  const answer = await cli("health");
  assert.equal(answer.code, 2);
  assert.match(answer.out, /--home/);
});
