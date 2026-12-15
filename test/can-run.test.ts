import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { claudeCodeBeside } from "../src/claude-code-release.ts";
import { harnessFolder } from "../src/driver.ts";
import { data, signIn, withTasks } from "./support/assistant.ts";
import { until } from "./support/engine.ts";

const state = (s: any) => ({ canRun: s.canRun, why: s.why, until: s.until, held: s.held });

test("default.get says whether the default and each harness can run now, why not, until when and how many tasks' runs it holds, and which other harness could run, with its choice", async (t) => {
  const e = await withTasks(t, ["claude code"]);
  let got = data(await e.call("default.get"));
  assert.deepEqual({ ...state(got), other: got.other }, { canRun: true, why: null, until: null, held: 0, other: null });
  assert.deepEqual(state(got.harnesses["claude code"]), { canRun: true, why: null, until: null, held: 0 });
  assert.deepEqual(state(got.harnesses.codex), { canRun: false, why: "harness not signed in", until: null, held: 0 });

  const back = e.clock.now() + 3_600_000;
  e.vendor.limited["claude code"] = { resetsAt: back };
  assert.deepEqual((await e.run()).run.outcome, { kind: "waiting for limit", until: back });
  e.vendor.limited = {};
  got = data(await e.call("default.get"));
  assert.deepEqual({ ...state(got), other: got.other }, { canRun: false, why: "waits for limit", until: back, held: 1, other: null });
  assert.deepEqual(state(got.harnesses["claude code"]), { canRun: false, why: "waits for limit", until: back, held: 1 });

  await signIn(e, "codex");
  data(await e.call("harness.choose", { harness: "codex", effort: "high" }));
  got = data(await e.call("default.get"));
  assert.deepEqual(got.other, { harness: "codex", model: null, effort: "high", typed: false });
  assert.deepEqual(state(got.harnesses.codex), { canRun: true, why: null, until: null, held: 0 });
  const none = data(await (await withTasks(t, ["claude code", "codex"], { atStart: true })).call("default.get"));
  assert.deepEqual({ ...state(none), other: none.other }, { canRun: null, why: null, until: null, held: 0, other: null });
  assert.equal(none.harnesses.codex.canRun, true);
});

test("Claude Code, kept outside the guest image, is fetched beside it at its first run once someone picks it; it is never held back for it; an engine that fetches nothing says so", async (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), "yce-no-claude-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const image = path.join(folder, "agent-root.img");
  const fetched: string[] = [];
  const fetch = async (harness: string) => {
    fetched.push(harness);
    await new Promise((resolve) => setTimeout(resolve, 50));
    mkdirSync(path.dirname(claudeCodeBeside(image)), { recursive: true });
    writeFileSync(claudeCodeBeside(image), "the stand-in's Claude Code", { mode: 0o755 });
  };
  const e = await withTasks(t, ["claude code", "codex"], { image, fetch });
  const got = data(await e.call("default.get"));
  assert.equal(got.harness, "claude code");
  assert.deepEqual(state(got.harnesses["claude code"]), { canRun: true, why: null, until: null, held: 0 }, "not held back while it is not here");
  assert.deepEqual((await e.run()).run.outcome, { kind: "done" });
  assert.deepEqual(fetched, ["claude code"]);
  assert.equal(e.starter.runs.at(-1)!.harness, "claude code");
  assert.deepEqual((await e.run()).run.outcome, { kind: "done" });
  assert.deepEqual(fetched, ["claude code"], "not again once it is here");

  const empty = mkdtempSync(path.join(tmpdir(), "yce-no-claude-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const without = await withTasks(t, ["claude code"], { image: path.join(empty, "agent-root.img") });
  assert.deepEqual((await without.run()).run.outcome, { kind: "not prepared", harness: "claude code" });
  assert.equal(without.starter.runs.length, 0, "no agent VM was started");
});

test("a run and a sign-in that ask for Claude Code at once share one fetch", async (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), "yce-no-claude-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const image = path.join(folder, "agent-root.img");
  let fetches = 0;
  const fetch = async () => {
    fetches++;
    await new Promise((resolve) => setTimeout(resolve, 50));
    mkdirSync(path.dirname(claudeCodeBeside(image)), { recursive: true });
    writeFileSync(claudeCodeBeside(image), "", { mode: 0o755 });
  };
  const folders = await Promise.all([harnessFolder("claude code", image, fetch), harnessFolder("claude code", image, fetch)]);
  assert.deepEqual(folders, [path.dirname(claudeCodeBeside(image)), path.dirname(claudeCodeBeside(image))]);
  assert.equal(fetches, 1);
  assert.equal(await harnessFolder("codex", image, fetch), undefined, "in the image: nothing to fetch");
});

const changes = (stream: { events: any[] }) => stream.events.filter((ev) => ev.type === "can run changed");

test("can run changed comes each time a harness can run again or cannot, with the reason: signed in, its sign-in refused, its limit used up and back", async (t) => {
  const e = await withTasks(t, []);
  const lapsing = e.vendor.claudeSignIn();
  lapsing.claudeAiOauth.expiresAt = e.clock.now() + 60_000;
  const file = path.join(e.home, "claude.json");
  writeFileSync(file, JSON.stringify(lapsing));
  const stream = await e.events();
  e.clock.advance(1000);
  assert.equal((await e.command("sign-in", "take", "claude code", file)).ok, true);
  await until(() => changes(stream).length === 1, "signed in");
  assert.deepEqual(changes(stream)[0], {
    id: "can run changed:claude code:1", type: "can run changed", at: e.clock.now(), data: { harness: "claude code", canRun: true, why: null, until: null },
  });

  e.vendor.refuseRefresh = true;
  assert.deepEqual((await e.run()).run.outcome, { kind: "sign in again" });
  await until(() => changes(stream).length === 2, "refused");
  assert.deepEqual(changes(stream)[1].data, { harness: "claude code", canRun: false, why: "harness sign-in refused", until: null });

  e.vendor.refuseRefresh = false;
  await signIn(e, "claude code");
  await until(() => changes(stream).length === 3, "signed in again");
  assert.equal(changes(stream)[2].data.canRun, true);
  await until(async () => (await e.call("run.list", { task: "summary" })).ok && data(await e.call("run.list", { task: "summary" })).runs[0].outcome?.kind === "done", "the owed run");

  const back = e.clock.now() + 3_600_000;
  e.vendor.limited["claude code"] = { resetsAt: back };
  await e.run();
  e.vendor.limited = {};
  await until(() => changes(stream).length === 4, "its limit");
  assert.deepEqual(changes(stream)[3].data, { harness: "claude code", canRun: false, why: "waits for limit", until: back });
  e.clock.advance(3_600_000);
  await until(() => changes(stream).length === 5, "its limit back");
  assert.deepEqual([changes(stream)[4].at, changes(stream)[4].data], [back, { harness: "claude code", canRun: true, why: null, until: null }]);
  const replay = await e.events({ after: 0 });
  await until(() => changes(replay).length > 0, "the replay");
  assert.deepEqual(changes(replay).map((ev) => ev.data.harness), ["claude code"]);
});
