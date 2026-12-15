import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { krunStarter } from "../src/krun-starter.ts";
import type { AgentVmEvent, AgentVmRun, StartedAgentVm } from "../src/starter.ts";

let dir: string;
let binary: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "yce-starter-test-"));
  binary = join(dir, "fake-starter");
  const fixture = new URL("./fixtures/fake-starter.ts", import.meta.url).pathname;
  await writeFile(binary, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`);
  await chmod(binary, 0o755);
  await mkdir(join(dir, "project"));
  await mkdir(join(dir, "scratch"));
  await writeFile(join(dir, "image"), "the guest image");
});
after(() => rm(dir, { recursive: true, force: true }));

function run(command: string[], env: Record<string, string> = {}): AgentVmRun {
  return {
    image: join(dir, "image"),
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

async function collect(vm: StartedAgentVm): Promise<AgentVmEvent[]> {
  const events: AgentVmEvent[] = [];
  for await (const event of vm.events) events.push(event);
  return events;
}

test("the harness's output comes out line by line, and its exit code with the end", async () => {
  const starter = krunStarter({ binary, workRoot: dir });
  const vm = await starter.start(run(["lines", '{"type":"a"}', '{"type":"b"}', "--", "warning"], { EXIT_CODE: "3" }));
  const events = await collect(vm);
  assert.deepEqual(
    events.filter((e) => e.stream === "stdout"),
    [
      { stream: "stdout", line: '{"type":"a"}' },
      { stream: "stdout", line: '{"type":"b"}' },
    ],
  );
  assert.deepEqual(events.filter((e) => e.stream === "stderr"), [{ stream: "stderr", line: "warning" }]);
  assert.deepEqual(await vm.exit, { code: 3, stopped: false });
});

test("the starter is given no library path: its rpath finds libkrun and libkrunfw, as a signed program ignores one", async () => {
  // Started without the shell, which drops such variables itself.
  const direct = join(dir, "fake-starter-direct");
  await writeFile(direct, `#!${process.execPath}\nimport ${JSON.stringify(new URL("./fixtures/fake-starter.ts", import.meta.url).href)};\n`);
  await chmod(direct, 0o755);
  const vm = await krunStarter({ binary: direct, workRoot: dir }).start(run(["report"]));
  const [event] = await collect(vm);
  assert.equal((await vm.exit).code, 0);
  assert.deepEqual(JSON.parse(event!.line).dyld, []);
});

test("the starter gets the one image itself, no copy of it, the run's folders and sockets, and the command and environment as given", async () => {
  const starter = krunStarter({ binary, workRoot: dir });
  const command = ["report", "a prompt with spaces, 'quotes' and\nnewlines", "--flag=x"];
  const env = { HOME: "/home/agent", EMPTY: "", WITH_EQUALS: "a=b=c" };
  const vm = await starter.start(run(command, env));
  const [event] = await collect(vm);
  assert.equal((await vm.exit).code, 0);
  const seen = JSON.parse(event!.line);
  assert.deepEqual(seen.argv, command);
  assert.deepEqual(seen.env, env);
  assert.equal(seen.disk, "the guest image");
  assert.equal(seen.stdin, null, "no stdin given: none in the run's folder, the guest gives an empty one");
  assert.equal(seen.inputMarker, false, "no input: the guest gives the harness no live stdin");
  assert.equal(seen.options.input, undefined, "no input: the starter is given no input channel");
  assert.equal(seen.harnessMarker, false, "no harness folder: the guest mounts none");
  assert.deepEqual(
    { ...seen.options, run: undefined },
    {
      disk: join(dir, "image"),
      project: join(dir, "project"),
      scratch: join(dir, "scratch"),
      filter: join(dir, "filter.sock"),
      forwarder: join(dir, "forwarder.sock"),
      cpus: "2",
      memory: "2048",
      run: undefined,
    },
  );
  await assert.rejects(stat(vm.workDir), { code: "ENOENT" });
  assert.equal(await readFile(join(dir, "image"), "utf8"), "the guest image", "the image is as it was");
});

test("the run's stdin is a file in the run's folder, as given, for the guest to give the harness", async () => {
  const stdin = `a prompt larger than one argument may be: ${"x".repeat(200 * 1024)}\nünïcode`;
  const vm = await krunStarter({ binary, workRoot: dir }).start({ ...run(["report"]), stdin });
  const [event] = await collect(vm);
  assert.equal(JSON.parse(event!.line).stdin, stdin);
});

test("a run with input: the guest's input is a channel the engine writes to, line by line as it comes", async () => {
  const starter = krunStarter({ binary, workRoot: dir });
  const report = await starter.start({ ...run(["report"]), input: true });
  const seen = JSON.parse((await collect(report))[0]!.line);
  assert.equal(seen.options.input, true);
  assert.equal(seen.inputMarker, true);

  const vm = await starter.start({ ...run(["talk"]), input: true });
  assert.ok(vm.input);
  vm.input.write("first line\n");
  const events = vm.events[Symbol.asyncIterator]();
  assert.deepEqual((await events.next()).value, { stream: "stdout", line: 'argv: ["talk"]' });
  assert.deepEqual((await events.next()).value, { stream: "stdout", line: "got: first line" });
  vm.input.end("abc#def\n");
  assert.deepEqual((await events.next()).value, { stream: "stdout", line: "got: abc#def" });
  assert.equal((await events.next()).done, true);
  assert.deepEqual(await vm.exit, { code: 0, stopped: false });
});

test("a run with a harness's folder (Claude Code, kept outside the guest image): the starter shares it, and the run's folder tells the guest", async () => {
  const vm = await krunStarter({ binary, workRoot: dir }).start({ ...run(["report"]), harness: join(dir, "project") });
  const seen = JSON.parse((await collect(vm))[0]!.line);
  assert.equal(seen.options.harness, join(dir, "project"));
  assert.equal(seen.harnessMarker, true);
  await assert.rejects(krunStarter({ binary, workRoot: dir }).start({ ...run(["report"]), harness: "claude-code" }), { message: "harness must be an absolute path" });
});

test("a run without input has no input channel", async () => {
  const vm = await krunStarter({ binary, workRoot: dir }).start(run(["report"]));
  assert.equal(vm.input, undefined);
  const seen = JSON.parse((await collect(vm))[0]!.line);
  assert.equal(seen.options.input, undefined);
});

test("a kept work folder holds the run's folder after the run, and no disk: the guest writes its own in memory", async () => {
  const vm = await krunStarter({ binary, workRoot: dir, keep: true }).start(run(["report"]));
  await vm.exit;
  assert.deepEqual(await readdir(vm.workDir), ["run"]);
  assert.equal(await readFile(join(vm.workDir, "run", "argv"), "utf8"), "report\0");
  const guestInit = await readFile(new URL("../agentvm/guest/init.sh", import.meta.url), "utf8");
  assert.equal(await readFile(join(vm.workDir, "run", "init.sh"), "utf8"), guestInit, "the guest's start is in the run's folder, not in the image");
});

test("stop ends a running VM, more than once and after its end alike", async () => {
  const vm = await krunStarter({ binary, workRoot: dir }).start(run(["hang"]));
  const ended = { code: null, stopped: true };
  assert.deepEqual(await vm.stop(), ended);
  assert.deepEqual(await vm.stop(), ended);
  assert.deepEqual(await collect(vm), []);
});

test("a starter that cannot set up the VM ends with its reason", async () => {
  const vm = await krunStarter({ binary, workRoot: dir }).start(run(["fail"]));
  assert.deepEqual(await vm.exit, {
    code: 1,
    stopped: false,
    error: "yce-starter: add_disk failed: -2 (No such file or directory)",
  });
});

test("the guest kernel's console lines libkrun logs are no failure after a command that ended well; after one that did not, and beside the starter's own, they stay", async () => {
  const kernel = [
    "[2026-12-13T16:38:03.258589Z ERROR init_or_kernel] [    0.054475] PCI: Fatal: No config space access function found",
    "[2026-12-13T16:38:03.294478Z ERROR init_or_kernel] [    0.059326] kvm_intel: VMX not supported by CPU 0",
  ];
  const started = (code: number, lines: string[]) => krunStarter({ binary, workRoot: dir }).start(run(["own", ...lines], { EXIT_CODE: String(code) }));
  assert.deepEqual(await (await started(0, kernel)).exit, { code: 0, stopped: false });
  assert.deepEqual(await (await started(125, kernel)).exit, { code: 125, stopped: false, error: kernel.join("\n") });
  const own = "[2026-12-13T16:38:03.300000Z ERROR devices::virtio::fs] could not open the shared folder";
  assert.deepEqual(await (await started(0, [kernel[0], own])).exit, { code: 0, stopped: false, error: own });
});

test("a starter program that is missing ends the run with that reason", async () => {
  const vm = await krunStarter({ binary: join(dir, "missing"), workRoot: dir }).start(run(["report"]));
  const exit = await vm.exit;
  assert.equal(exit.code, null);
  assert.match(exit.error ?? "", /^the starter could not be run: spawn .* ENOENT$/);
});

test("a run that is not valid is refused before anything starts", async () => {
  const starter = krunStarter({ binary, workRoot: dir });
  await assert.rejects(starter.start(run(["A=b"])), /command must start with a program name/);
  await assert.rejects(starter.start(run(["-x"])), /command must start with a program name/);
  await assert.rejects(starter.start(run([])), /command must start with a program name/);
  await assert.rejects(starter.start(run(["report"], { "BAD-NAME": "x" })), /env name not allowed: BAD-NAME/);
  await assert.rejects(starter.start({ ...run(["report"]), project: "relative" }), /project must be an absolute path/);
  await assert.rejects(starter.start({ ...run(["report"]), memoryMiB: 100 }), /memoryMiB/);
  await assert.rejects(starter.start({ ...run(["report"]), input: true, stdin: "x" }), /a run with input takes no stdin/);
  await assert.rejects(starter.start({ ...run(["report"]), input: false as unknown as true }), /input must be true/);
});
