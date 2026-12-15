import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { homePaths } from "../src/home.ts";
import { AGENT_TASK } from "./support/agent-task.ts";
import { testEngine, until } from "./support/engine.ts";
import { account, MAIL, read } from "./support/task.ts";

const MINUTE = 60_000;
const ticking = (e: { clock: { advance(ms: number): void } }, check: () => boolean, what: string) => until(() => (e.clock.advance(0), check()), what);
const renewed = (e: { clock: { advance(ms: number): void }; operatorLog: string[] }, n: number, what: string) =>
  ticking(e, () => e.operatorLog.filter((l) => l.startsWith("Refreshed the sign-in of")).length === n, what);
const HOUR = 60 * MINUTE;

async function withSignIn(t: TestContext, { harness = "claude code", lapsesIn, task = {} }: { harness?: "claude code" | "codex"; lapsesIn?: number; task?: object } = {}) {
  const e = await testEngine(t);
  e.connectionEngine.accounts.push(account(MAIL, "webmail", "test mailbox"));
  e.connectionEngine.operations.push(read("webmail", "newest-mails", [MAIL]));
  await e.listed();
  const take = async (signIn: object) => {
    const file = path.join(e.home, "sign-in.json");
    writeFileSync(file, JSON.stringify(signIn));
    return e.command("sign-in", "take", harness, file);
  };
  const signIn = harness === "codex" ? e.vendor.codexSignIn() : e.vendor.claudeSignIn();
  if (lapsesIn !== undefined && "claudeAiOauth" in signIn) signIn.claudeAiOauth.expiresAt = e.clock.now() + lapsesIn;
  assert.equal((await take(signIn)).ok, true);
  const save = async (what: object) => {
    const file = path.join(e.home, "task.json");
    writeFileSync(file, JSON.stringify(what));
    const added = await e.command("task", "add", file);
    assert.equal(added.ok, true, added.output);
  };
  await save({ ...AGENT_TASK, accounts: [MAIL], ...task });
  const log = async () => (await e.command("log")).output.split("\n\n");
  const modelCalls = () => e.vendor.calls.filter((c) => c.path === "/v1/messages" || c.path === "/backend-api/codex/responses");
  return { ...e, take, save, log, modelCalls };
}

test("before a run, a sign-in that would lapse during it is refreshed, and the run's model calls carry the new one", async (t) => {
  const e = await withSignIn(t, { lapsesIn: 30 * MINUTE, task: { limits: { seconds: 3600 } } });
  e.starter.script = [{ turn: "ready" }];

  const answer = await e.command("task", "run", "morning");
  assert.equal(answer.ok, true, answer.output);
  assert.deepEqual(e.vendor.refreshes.map((r) => [r.harness, r.outcome]), [["claude code", "renewed"]]);
  assert.ok(e.modelCalls().length > 0 && e.modelCalls().every((c) => c.signedIn));
});

test("a sign-in nobody uses is refreshed on a timer before it lapses, and the new refresh token is kept for the next", async (t) => {
  const e = await withSignIn(t);
  e.clock.advance(7 * HOUR + 45 * MINUTE);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(e.vendor.refreshes.length, 0, "not before it is due");

  e.clock.advance(10 * MINUTE);
  await renewed(e, 1, "the refresh on the timer");
  assert.equal(e.vendor.refreshes[0].outcome, "renewed");
  assert.ok(e.vendor.refreshes[0].at < Date.parse("2026-11-22T16:00:00Z"), "before the access token lapsed");

  e.clock.advance(8 * HOUR);
  await renewed(e, 2, "the second refresh");
  assert.equal(e.vendor.refreshes[1].outcome, "renewed");

  await e.stop();
  e.clock.advance(8 * HOUR);
  await e.start();
  e.clock.advance(0);
  await renewed(e, 3, "the refresh after the restart");
  assert.equal(e.vendor.refreshes[2].outcome, "renewed");

  e.starter.script = [{ turn: "ready" }];
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  assert.ok(e.modelCalls().length > 0 && e.modelCalls().every((c) => c.signedIn), "the run's model call carried the latest access token");
  assert.equal(e.vendor.refreshes.length, 3, "a run on a fresh sign-in does not refresh");
});

test("a restart while a refresh is under way waits for it: the refresh token is sent once", async (t) => {
  const e = await withSignIn(t);
  let release!: () => void;
  e.vendor.holdRefresh = new Promise<void>((resolve) => (release = resolve));
  e.clock.advance(8 * HOUR);
  await ticking(e, () => e.vendor.calls.filter((c) => c.path === "/v1/oauth/token").length === 1, "the refresh on the timer");
  const restarted = e.restart();
  setTimeout(release, 50);
  await restarted;
  e.clock.advance(0);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(e.vendor.refreshes.map((r) => r.outcome), ["renewed"]);
});

test("a vendor that renews for less than the refresher's lead is not asked again at once, but after five minutes", async (t) => {
  const e = await withSignIn(t);
  e.vendor.claudeLifetime = 0;
  e.clock.advance(8 * HOUR);
  await renewed(e, 1, "the refresh on the timer");
  e.clock.advance(4 * MINUTE);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(e.vendor.refreshes.length, 1, "no refresh in a loop");
  e.clock.advance(MINUTE);
  await renewed(e, 2, "the next refresh, five minutes on");
  assert.deepEqual(e.vendor.refreshes.map((r) => r.outcome), ["renewed", "renewed"], "the rotated refresh token was kept");
});

test("Codex's sign-in is refreshed on the timer as Codex itself would, eight days after its last refresh", async (t) => {
  const e = await withSignIn(t, { harness: "codex" });
  e.clock.advance(7 * 24 * HOUR);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(e.vendor.refreshes.length, 0);
  e.clock.advance(24 * HOUR);
  await renewed(e, 1, "the refresh on the timer");
  assert.deepEqual(e.vendor.refreshes.map((r) => [r.harness, r.outcome]), [["codex", "renewed"]]);

  e.starter.script = [{ turn: "ready" }];
  const answer = await e.command("task", "run", "morning");
  assert.equal(answer.ok, true, answer.output);
  assert.ok(e.modelCalls().length > 0 && e.modelCalls().every((c) => c.signedIn), "the run's model call carried the new access token");
});

test("two runs due at the same moment wait for one refresh: two refreshes never run at once", async (t) => {
  const at9 = { when: { rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", timeZone: "UTC" }, limits: { seconds: 3600 } };
  const e = await withSignIn(t, { lapsesIn: HOUR + 15 * MINUTE, task: at9 });
  await e.save({ ...AGENT_TASK, name: "evening", accounts: [MAIL], ...at9 });
  e.starter.script = [{ turn: "ready" }];
  let release!: () => void;
  e.vendor.holdRefresh = new Promise<void>((resolve) => (release = resolve));
  const refreshCalls = () => e.vendor.calls.filter((c) => c.path === "/v1/oauth/token").length;

  e.clock.advance(HOUR);
  await until(() => refreshCalls() === 1, "the first refresh");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(refreshCalls(), 1, "the second run waits for the refresh under way");
  release();

  await until(() => e.modelCalls().length === 2, "both runs' model calls");
  assert.deepEqual(e.vendor.refreshes.map((r) => [r.outcome, r.atOnce]), [["renewed", 1]], "one refresh, and the second run used its sign-in");
  assert.equal(e.starter.runs.length, 2);
  assert.ok(e.modelCalls().every((c) => c.signedIn));
});

test("a refused refresh ends the run as \"sign in again\", holds every task on that harness without retrying, and a new sign-in lets them go on", async (t) => {
  const at9 = { when: { rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", timeZone: "UTC" } };
  const e = await withSignIn(t, { lapsesIn: 30 * MINUTE, task: { limits: { seconds: 3600 } } });
  await e.save({ ...AGENT_TASK, name: "daily", accounts: [MAIL], ...at9 });
  const codexFile = path.join(e.home, "codex-sign-in.json");
  writeFileSync(codexFile, JSON.stringify(e.vendor.codexSignIn()));
  assert.equal((await e.command("sign-in", "take", "codex", codexFile)).ok, true);
  await e.save({ ...AGENT_TASK, name: "on codex", accounts: [MAIL], ...at9 });
  assert.equal((await e.call("task.pin", { name: "on codex", pin: { harness: "codex" } })).ok, true);
  e.starter.script = [{ turn: "ready" }];
  e.vendor.refuseRefresh = true;

  assert.deepEqual(await e.command("task", "run", "morning"), { ok: false, output: 'The run of "morning" ended: sign in again.' });
  assert.match((await e.log()).at(-1)!, /outcome: sign in again/);
  assert.equal(e.starter.runs.length, 0, "no harness started");
  assert.ok(e.operatorLog.some((l) => /refused to refresh the sign-in of Claude Code/.test(l)));

  e.clock.advance(HOUR);
  await until(async () => (await e.log()).filter((r) => r.includes('"on codex"') && r.includes("outcome: done")).length === 1, "the run on Codex");
  e.clock.advance(24 * HOUR);
  await until(async () => (await e.log()).filter((r) => r.includes('"on codex"') && r.includes("outcome: done")).length === 2, "the second run on Codex");
  assert.deepEqual(await e.command("task", "run", "morning"), { ok: false, output: 'The run of "morning" ended: sign in again.' });
  assert.equal(e.vendor.refreshes.length, 1, "nothing retried the refresh");
  assert.ok(!(await e.log()).some((r) => r.includes('"daily"')), "the task on Claude Code held");

  e.vendor.refuseRefresh = false;
  e.clock.advance(HOUR);
  const taken = await e.take(e.vendor.claudeSignIn());
  assert.equal(taken.ok, true, taken.output);
  const ended = (task: string) => async () => (await e.log()).some((r) => r.includes(`"${task}"`) && r.includes("the schedule") && !r.includes("outcome: running"));
  await until(ended("daily"), "the held task's run");
  const daily = (await e.log()).filter((r) => r.includes('"daily"'));
  assert.equal(daily.length, 1);
  assert.match(daily[0], /missed 2 times/);
  assert.doesNotMatch(daily[0], /sign in again/);
  await until(ended("morning"), "the owed run by hand");
  assert.doesNotMatch((await e.log()).filter((r) => r.includes('"morning"')).at(-1)!, /sign in again/);
  for (const line of [...e.operatorLog, ...(await e.log())]) assert.doesNotMatch(line, /sk-ant-o[ar]t01-|rt_/);
});

test("a scheduled run that ended as \"sign in again\" runs once the owner signs in again", async (t) => {
  const e = await withSignIn(t, { lapsesIn: HOUR + 15 * MINUTE, task: { when: { rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", timeZone: "UTC" }, limits: { seconds: 3600 } } });
  e.starter.script = [{ turn: "ready" }];
  e.vendor.refuseRefresh = true;
  e.clock.advance(HOUR);
  await until(async () => (await e.log()).at(-1)!.includes("outcome: sign in again"), "the refused run");

  e.clock.advance(HOUR);
  e.vendor.refuseRefresh = false;
  assert.equal((await e.take(e.vendor.claudeSignIn())).ok, true);
  await until(async () => (await e.log()).at(-1)!.includes("outcome: done"), "the run, late");
  assert.match((await e.log()).at(-1)!, /late: due at 2026-11-22 09:00:00 UTC, missed 1 time/);
});

test("a refresh the timer makes and the vendor refuses holds the harness's tasks too", async (t) => {
  const e = await withSignIn(t, { task: { when: { rrule: "FREQ=DAILY;BYHOUR=17;BYMINUTE=0", timeZone: "UTC" } } });
  e.vendor.refuseRefresh = true;
  e.clock.advance(8 * HOUR);
  await ticking(e, () => e.vendor.refreshes.length === 1, "the refresh on the timer");
  await until(() => e.operatorLog.some((l) => /refused to refresh/.test(l)), "the refusal");
  e.clock.advance(2 * 24 * HOUR);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(e.vendor.refreshes.length, 1, "the timer does not ask again");
  assert.deepEqual(await e.log(), ["No run yet."]);
  assert.equal(e.starter.runs.length, 0);

  await e.restart();
  e.clock.advance(24 * HOUR);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(e.vendor.refreshes.length, 1);
  assert.deepEqual(await e.log(), ["No run yet."]);
});

test("a 403 that is no OAuth refusal, as from a firewall, is a refresh that failed for now: nothing holds and the timer asks again", async (t) => {
  const e = await withSignIn(t, { lapsesIn: 30 * MINUTE, task: { limits: { seconds: 3600 } } });
  e.starter.script = [{ turn: "ready" }];
  e.vendor.refreshBlocked = true;
  assert.deepEqual(await e.command("task", "run", "morning"), {
    ok: false, output: 'The run of "morning" ended: sign-in not renewed (harness claude code; detail its refresh address answered HTTP 403).',
  });
  assert.equal(e.operatorLog.some((l) => /refused to refresh/.test(l)), false);
  e.vendor.refreshBlocked = false;
  e.clock.advance(20 * MINUTE);
  await ticking(e, () => e.vendor.refreshes.some((r) => r.outcome === "renewed"), "the timer's try");
  assert.deepEqual(await e.command("task", "run", "morning"), { ok: true, output: 'The run of "morning" is done.' });
});

test("a refresh the vendor could not answer ends the run in plain words, holds nothing, and the timer asks again", async (t) => {
  const e = await withSignIn(t, { lapsesIn: 30 * MINUTE, task: { limits: { seconds: 3600 } } });
  e.starter.script = [{ turn: "ready" }];
  e.vendor.refreshDown = true;
  assert.deepEqual(await e.command("task", "run", "morning"), {
    ok: false, output: 'The run of "morning" ended: sign-in not renewed (harness claude code; detail its refresh address answered HTTP 503).',
  });
  e.clock.advance(20 * MINUTE);
  await ticking(e, () => e.operatorLog.filter((l) => /could not be refreshed/.test(l)).length === 2, "the timer's try");
  e.vendor.refreshDown = false;
  e.clock.advance(5 * MINUTE);
  await renewed(e, 1, "the timer's next try");
  assert.equal((await e.command("task", "run", "morning")).ok, true, "nothing held");
});

test("a key for another model address is never refreshed, on the timer or before a run", async (t) => {
  const e = await withSignIn(t, { task: { limits: { seconds: 3600 } } });
  for (const harness of ["claude code", "codex"] as const) {
    const file = path.join(e.home, "key.json");
    writeFileSync(file, JSON.stringify(e.vendor.keySignIn(harness)));
    const taken = await e.command("sign-in", "take", harness, file);
    assert.equal(taken.ok, true, taken.output);
    assert.doesNotMatch(taken.output, /refreshes/);
  }
  e.clock.advance(400 * 24 * HOUR);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const run = await e.command("task", "run", "morning");
  assert.doesNotMatch(run.output, /sign in again|refresh/);
  assert.equal(e.vendor.calls.filter((c) => c.path.endsWith("/oauth/token")).length, 0);
});

for (const harness of ["claude code", "codex"] as const) {
  test(`a run on ${harness} never refreshes: the guest's try at the refresh address never reaches the vendor`, async (t) => {
    const e = await withSignIn(t, { harness });
    const refreshPath = harness === "codex" ? "/oauth/token" : "/v1/oauth/token";
    e.starter.script = [{ model: "refresh", path: refreshPath }, { turn: "ready" }];
    const answer = await e.command("task", "run", "morning");
    assert.equal(answer.ok, true, answer.output);
    const said = e.starter.runs[0].events.filter((l) => l.stream === "stdout").map((l) => JSON.parse(l.line)).filter((l) => l.step === "model");
    assert.deepEqual(said, [{ step: "model", status: 403 }], "the forwarder refuses it");
    assert.equal(e.vendor.calls.filter((c) => c.path === refreshPath).length, 0);
    assert.equal(e.vendor.refreshes.length, 0);
  });
}

test("OpenCode's account is refreshed on the host as OpenCode itself does: its refresh token with OpenCode's client id at the console, both tokens kept; a refusal holds it until a new sign-in", async (t) => {
  const e = await testEngine(t);
  const file = path.join(e.home, "account.json");
  writeFileSync(file, JSON.stringify(e.vendor.openCodeAccount()));
  assert.equal((await e.command("sign-in", "take", "opencode", file)).ok, true);
  const kept = () => JSON.parse(readFileSync(homePaths(e.home).signIn("opencode"), "utf8"));
  const before = kept();

  e.clock.advance(40 * MINUTE);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(e.vendor.refreshes.length, 0, "not before it is due");
  e.clock.advance(15 * MINUTE);
  await renewed(e, 1, "the refresh on the timer");
  assert.deepEqual(e.vendor.refreshes.map((r) => [r.harness, r.outcome]), [["opencode", "renewed"]]);
  const after = kept();
  assert.notEqual(after.access, before.access);
  assert.notEqual(after.refresh, before.refresh, "the new refresh token is kept: the old one worked once");
  assert.equal(after.expires, e.clock.now() + 3600_000);

  e.vendor.refuseRefresh = true;
  e.clock.advance(HOUR);
  await ticking(e, () => e.vendor.refreshes.length === 2, "the refused refresh");
  await until(() => e.operatorLog.some((l) => /refused to refresh the sign-in of OpenCode \(HTTP 400\)/.test(l)), "the refusal");
  const status = ((await e.call("sign-in.status", {})) as { data: { signIns: any[] } }).data.signIns.find((x) => x.harness === "opencode");
  assert.deepEqual([status.state, status.kind, status.provider], ["refused", "subscription", "go"]);
  for (const line of e.operatorLog) assert.doesNotMatch(line, /STANDINSECRET|oca_|ocr_/);
});

test("OpenCode's account whose console gave no lifetime is refreshed a day after it was taken in, not never", async (t) => {
  const e = await testEngine(t);
  const file = path.join(e.home, "account.json");
  writeFileSync(file, JSON.stringify({ ...e.vendor.openCodeAccount(), expires: 0 }));
  assert.equal((await e.command("sign-in", "take", "opencode", file)).ok, true);
  e.clock.advance(23 * HOUR);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(e.vendor.refreshes.length, 0);
  e.clock.advance(HOUR);
  await renewed(e, 1, "the refresh a day on");
});
