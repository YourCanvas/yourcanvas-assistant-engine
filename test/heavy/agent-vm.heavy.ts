import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { krunStarter } from "../../src/krun-starter.ts";
import { type AgentVmEvent, type AgentVmRun, type StartedAgentVm, guest } from "../../src/starter.ts";

const cache = process.env.YCE_AGENTVM ?? join(homedir(), ".cache/yce-agentvm");
const starter = () => krunStarter({ binary: join(cache, "bin/yce-starter"), workRoot: dir });
let dir: string;
const servers: Server[] = [];
const received: Record<string, string> = { filter: "", forwarder: "" };
let hostPort = 0;

function answering(name: "filter" | "forwarder", path: string) {
  const server = createServer((socket) => {
    socket.setEncoding("utf8").on("data", (data: string) => {
      received[name] += data;
      socket.end(`${name} got: ${data}`);
    });
  });
  servers.push(server);
  return new Promise<void>((resolve) => server.listen(path, resolve));
}

const probe = `
import { spawnSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir, networkInterfaces, userInfo } from "node:os";
const attempt = (host, port, message) => new Promise((resolve) => {
  const socket = connect({ host, port, timeout: 3000 });
  let reply = "";
  socket.setEncoding("utf8").on("data", (d) => (reply += d));
  socket.on("connect", () => message ? socket.write(message) : resolve("connected"));
  socket.on("end", () => resolve(reply));
  socket.on("timeout", () => { socket.destroy(); resolve("timeout"); });
  socket.on("error", (e) => resolve(e.code));
});
const r = { user: userInfo().username, ids: [process.getuid(), process.getgid()], cwd: process.cwd(), env: process.env };
try { writeFileSync(homedir() + "/written-by-the-agent", "x"); r.homeWrite = "written"; } catch (e) { r.homeWrite = e.code; }
try { writeFileSync("/project/written-by-the-guest", "x"); r.projectWrite = "written"; } catch (e) { r.projectWrite = e.code; }
writeFileSync("/scratch/from-the-guest.txt", "made inside the agent VM\\n");
r.interfaces = Object.keys(networkInterfaces());
r.filter = await attempt("127.0.0.1", 3128, "hello filter\\n");
r.forwarder = await attempt("127.0.0.1", 8317, "hello forwarder\\n");
r.hostLoopback = await attempt("127.0.0.1", Number(process.env.HOST_PORT));
r.outside = await attempt("1.1.1.1", 443);
r.gateway = await attempt("192.168.64.1", 80);
r.dns = await lookup("example.com").then(() => "resolved", (e) => e.code);
r.otherVsock = spawnSync("socat", ["-T2", "-", "VSOCK-CONNECT:2:1082"], { input: "x", timeout: 5000 }).status;
console.log(JSON.stringify(r));
console.error("a line on stderr");
process.exit(7);
`;

before(async () => {
  dir = await mkdtemp("/tmp/yce-heavy-");
  await mkdir(join(dir, "project"));
  await mkdir(join(dir, "scratch"), { mode: 0o700 });
  await writeFile(join(dir, "project/probe.mjs"), probe);
  await chmod(join(dir, "project"), 0o777);
  await answering("filter", join(dir, "filter.sock"));
  await answering("forwarder", join(dir, "forwarder.sock"));
  const host = createServer((socket) => socket.end("the host's loopback"));
  servers.push(host);
  await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
  hostPort = (host.address() as { port: number }).port;
});
after(async () => {
  for (const server of servers) server.close();
  await rm(dir, { recursive: true, force: true });
});

function run(command: string[], env: Record<string, string>): AgentVmRun {
  return {
    image: join(cache, "agent-root.img"),
    project: join(dir, "project"),
    scratch: join(dir, "scratch"),
    filterSocket: join(dir, "filter.sock"),
    forwarderSocket: join(dir, "forwarder.sock"),
    cpus: 2,
    memoryMiB: 2048,
    command,
    env,
  };
}

async function collect(vm: StartedAgentVm, limitMs: number) {
  const timer = setTimeout(() => vm.stop(), limitMs);
  const events: AgentVmEvent[] = [];
  for await (const event of vm.events) events.push(event);
  const exit = await vm.exit;
  clearTimeout(timer);
  return { events, exit };
}

test("an empty VM boots and exits", async (t) => {
  const started = Date.now();
  const { events, exit } = await collect(await starter().start(run(["true"], { PATH: "/usr/bin:/bin" })), 60_000);
  t.diagnostic(`start to end: ${Date.now() - started} ms`);
  assert.deepEqual(exit, { code: 0, stopped: false });
  assert.deepEqual(events, []);
});

test("the VM boots, runs the command as the agent with its environment, and its exit is the command's", async (t) => {
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: guest.home, HOST_PORT: String(hostPort) };
  const started = Date.now();
  const { events, exit } = await collect(await starter().start(run(["node", "/project/probe.mjs"], env)), 60_000);
  t.diagnostic(`start to end: ${Date.now() - started} ms`);
  assert.deepEqual(exit, { code: 7, stopped: false });
  const out = events.filter((e) => e.stream === "stdout");
  assert.equal(out.length, 1, JSON.stringify(events));
  assert.ok(events.some((e) => e.stream === "stderr" && e.line === "a line on stderr"));
  const seen = JSON.parse(out[0]!.line);
  t.diagnostic(JSON.stringify({ ...seen, env: undefined }));

  assert.equal(seen.user, "agent");
  // One image for every host user: on Linux the agent runs under the ids of the host user that started the VM,
  // whatever the image's, and its home is its own; on a Mac, and for a host user root, under the image's.
  const hostIds = process.platform === "linux" && process.getuid!() !== 0;
  assert.deepEqual(seen.ids, hostIds ? [process.getuid!(), process.getgid!()] : [501, 1000]);
  assert.equal(seen.homeWrite, "written");
  assert.equal(seen.cwd, guest.project);
  assert.deepEqual(seen.env, env);

  assert.ok(["EROFS", "EACCES"].includes(seen.projectWrite), seen.projectWrite);
  assert.equal(await readFile(join(dir, "scratch/from-the-guest.txt"), "utf8"), "made inside the agent VM\n");

  assert.equal(seen.filter, "filter got: hello filter\n");
  assert.equal(seen.forwarder, "forwarder got: hello forwarder\n");
  assert.equal(received.filter, "hello filter\n");
  assert.equal(received.forwarder, "hello forwarder\n");

  assert.deepEqual(seen.interfaces, ["lo"]);
  assert.equal(seen.hostLoopback, "ECONNREFUSED");
  assert.notEqual(seen.outside, "connected");
  assert.notEqual(seen.gateway, "connected");
  assert.notEqual(seen.dns, "resolved");
  assert.notEqual(seen.otherVsock, 0);
});

test("the command reads the run's stdin, more than the 128 KiB of one argument; without one, an empty stdin", async () => {
  const prompt = `${"a prompt larger than one argument may be, ünïcode too. ".repeat(4000)}the end`;
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin" };
  const digest = ["node", "-e", "let b=[];process.stdin.on('data',(c)=>b.push(c)).on('end',()=>{const t=Buffer.concat(b);console.log(t.length+' '+require('node:crypto').createHash('sha256').update(t).digest('hex'))})"];
  const given = await collect(await starter().start({ ...run(digest, env), stdin: prompt }), 60_000);
  assert.deepEqual(given.exit, { code: 0, stopped: false });
  const bytes = Buffer.from(prompt);
  assert.ok(bytes.length > 128 * 1024);
  assert.deepEqual(given.events, [{ stream: "stdout", line: `${bytes.length} ${createHash("sha256").update(bytes).digest("hex")}` }]);
  const none = await collect(await starter().start(run(digest, env)), 60_000);
  assert.deepEqual(none.events.map((e) => e.line), [`0 ${createHash("sha256").digest("hex")}`]);
});

test("with input the command reads the host's lines as they come, from no terminal; without, an empty stdin", async () => {
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin" };
  const talk = ["node", "-e", "console.log('tty: '+Boolean(process.stdin.isTTY));require('node:readline').createInterface({input:process.stdin}).on('line',(l)=>{console.log('got: '+l);if(l==='exit')process.exit(4)}).on('close',()=>{console.log('ended');process.exit(0)})"];
  const vm = await starter().start({ ...run(talk, env), input: true });
  const events = vm.events[Symbol.asyncIterator]();
  assert.deepEqual((await events.next()).value, { stream: "stdout", line: "tty: false" });
  vm.input!.write("stand-in-code#state\n");
  assert.deepEqual((await events.next()).value, { stream: "stdout", line: "got: stand-in-code#state" });
  await new Promise((resolve) => setTimeout(resolve, 500));
  vm.input!.write("exit\n");
  assert.deepEqual((await events.next()).value, { stream: "stdout", line: "got: exit" });
  assert.deepEqual(await vm.exit, { code: 4, stopped: false });

  const none = await starter().start(run(talk, env));
  assert.equal(none.input, undefined);
  const seen = await collect(none, 60_000);
  assert.deepEqual(seen.events.map((e) => e.line), ["tty: false", "ended"]);
  assert.deepEqual(seen.exit, { code: 0, stopped: false });
});

test("a harness's folder (Claude Code, kept outside the image) is read-only in the guest, its program runs from it; without one the folder is empty", async () => {
  const harness = join(dir, "harness");
  await mkdir(harness, { recursive: true });
  await chmod(harness, 0o777);
  await writeFile(join(harness, "program"), "#!/bin/sh\necho \"ran as $(id -un) from $0\"\ntouch /agent/harness/written 2>&1 | sed 's/.*: //'\nmount | grep ' /agent/harness ' | cut -d' ' -f5-\n", { mode: 0o755 });
  const env = { PATH: "/usr/bin:/bin" };
  const shared = await collect(await starter().start({ ...run(["/agent/harness/program"], env), harness }), 60_000);
  assert.deepEqual(shared.exit, { code: 0, stopped: false });
  const lines = shared.events.filter((e) => e.stream === "stdout").map((e) => e.line);
  assert.equal(lines[0], "ran as agent from /agent/harness/program");
  assert.match(lines[1]!, /Read-only file system|Permission denied/);
  assert.match(lines[2]!, /^virtiofs \(ro,nosuid,nodev/);
  const none = await collect(await starter().start(run(["ls", "-A", "/agent/harness"], env)), 60_000);
  assert.deepEqual([none.exit, none.events], [{ code: 0, stopped: false }, []]);
});

const imageDigest = () =>
  new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(join(cache, "agent-root.img")).on("error", reject).on("data", (c) => hash.update(c)).on("end", () => resolve(hash.digest("hex")));
  });

test("two runs at once boot the one image read-only: each writes in a layer of its own in memory, gone at its end; a write past the layer fails as on a full disk", async () => {
  const before = await imageDigest();
  const env = { PATH: "/usr/bin:/bin", HOME: guest.home };
  const write = (mark: string) => [
    "sh", "-c",
    `ls ~/mark-* 2> /dev/null; echo ${mark} > ~/mark-${mark} && cat ~/mark-*; stat -f -c %T /; ` +
      "(dd if=/dev/zero of=$HOME/big bs=1M count=1024 2>&1 > /dev/null | grep -o 'No space left on device'); rm -f ~/big; df -m / | tail -1 | tr -s ' ' | cut -d' ' -f2",
  ];
  const [a, b] = await Promise.all([collect(await starter().start(run(write("a"), env)), 60_000), collect(await starter().start(run(write("b"), env)), 60_000)]);
  for (const [mark, seen] of [["a", a], ["b", b]] as const) {
    assert.deepEqual(seen.exit, { code: 0, stopped: false });
    const lines = seen.events.map((e) => e.line);
    assert.deepEqual(lines.slice(0, 3), [mark, "overlayfs", "No space left on device"], "only this run's own mark, on the layer, which fills");
    assert.ok(Number(lines[3]) > 400 && Number(lines[3]) <= 512, `the layer's size: ${lines[3]} MiB`);
  }
  const later = await collect(await starter().start(run(write("c"), env)), 60_000);
  assert.equal(later.events[0]?.line, "c", "a later run sees nothing of the runs before it");
  assert.equal(await imageDigest(), before, "the image is as it was");
});

test("/tmp is in the layer and fills with it, /dev/shm has a cap of 64 MiB: a write past either fails as on a full disk, and the VM lives", async () => {
  const env = { PATH: "/usr/bin:/bin", HOME: guest.home };
  const full = (path: string, mib: number) => `(dd if=/dev/zero of=${path} bs=1M count=${mib} 2>&1 > /dev/null | grep -o 'No space left on device'); rm -f ${path}`;
  const command = [
    "sh", "-c",
    `stat -f -c %T /tmp; ${full("/tmp/big", 1024)}; df -m /dev/shm | tail -1 | tr -s ' ' | cut -d' ' -f2; ${full("/dev/shm/big", 128)}; echo alive`,
  ];
  const seen = await collect(await starter().start(run(command, env)), 60_000);
  assert.deepEqual(seen.exit, { code: 0, stopped: false });
  assert.deepEqual(seen.events.map((e) => e.line), ["overlayfs", "No space left on device", "64", "No space left on device", "alive"]);
});

test("stop ends a VM whose command does not end", async (t) => {
  const vm = await starter().start(run(["sleep", "600"], { PATH: "/usr/bin:/bin" }));
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const asked = Date.now();
  assert.deepEqual(await vm.stop(), { code: null, stopped: true });
  t.diagnostic(`stop to end: ${Date.now() - asked} ms`);
  assert.ok(Date.now() - asked < 5000);
});
