import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { writeFileSync } from "node:fs";
import { modelAddressGuard, refusedByGuard, type Resolve } from "../src/model-address.ts";
import { LOCAL } from "./stand-ins/vendor.ts";
import { testEngine, until } from "./support/engine.ts";
import { account, MAIL } from "./support/task.ts";

const PLAIN_HTTP = "A model address with http must be on this computer or your home network. Anywhere else it needs https.";
const NOT_THERE = "That model address points at a place the engine never reaches.";
const OWN = "That model address is one of Your Canvas's own. Choose the address of your model.";

const CE = "http://127.0.0.1:7100";
const DOOR = "https://127.0.0.1:7443";
const named = (map: Record<string, string[]>): Resolve => async (host) => {
  const found = map[host];
  if (!found) throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
  return found.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
};

test("by its words: https anywhere, http on this computer or the home network, never link-local, 0.0.0.0, :: or one of Your Canvas's own ports", () => {
  const g = modelAddressGuard({ own: [CE, DOOR] });
  const at = (u: string) => g.wrongWords(new URL(u));
  for (const fine of ["https://api.example.com/v1", "http://localhost:11434/v1", "http://127.0.0.1:1234/v1", "http://10.0.0.5:8000/v1", "http://172.20.1.1/v1",
    "http://192.168.1.10:11434/v1", "http://[fd00::1]:8000/v1", "http://[::1]:11434/v1", "http://gpu.local:1234/v1", "https://127.0.0.1:8443"]) {
    assert.equal(at(fine), undefined, fine);
  }
  for (const out of ["http://models.example.com/v1", "http://8.8.8.8/v1", "http://172.32.0.1/v1", "http://[2001:db8::1]/v1"]) assert.equal(at(out), PLAIN_HTTP, out);
  for (const never of ["http://169.254.169.254/latest", "https://169.254.169.254", "http://[fe80::1]:11434", "http://0.0.0.0:11434", "http://[::]:11434", "http://[::ffff:169.254.169.254]/"]) {
    assert.equal(at(never), NOT_THERE, never);
  }
  for (const ours of ["http://127.0.0.1:7100/v1", "http://localhost:7443", "http://[::1]:7443", "https://127.0.0.2:7100"]) assert.equal(at(ours), OWN, ours);
  assert.equal(at("http://192.168.1.10:7443/v1"), undefined);
  const mine = Object.values(networkInterfaces()).flat().find((a) => a && !a.internal && a.family === "IPv4")?.address;
  if (mine) assert.equal(at(`http://${mine}:7443/v1`), /^(10|172|192)\./.test(mine) ? OWN : OWN, mine);
  assert.equal(at("ftp://localhost/v1"), "A model address starts with https, or http on this computer or your home network.");
});

test("when dialled: every address a name resolves to is checked, so a name that moved to a place never reached, or to one of ours, is refused", async () => {
  const g = modelAddressGuard({
    own: [CE, DOOR],
    resolve: named({ "rebind.example.com": ["93.184.216.34", "169.254.169.254"], "gpu.local": ["8.8.8.8"], "ours.example.com": ["127.0.0.1"], "fine.example.com": ["93.184.216.34"], "nas.local": ["192.168.1.20"] }),
  });
  assert.equal(await g.wrongNow(new URL("https://rebind.example.com/v1")), NOT_THERE);
  assert.equal(await g.wrongNow(new URL("http://gpu.local:1234/v1")), PLAIN_HTTP, "a .local name that resolves to the internet takes no plain http");
  assert.equal(await g.wrongNow(new URL("https://ours.example.com:7100/v1")), OWN);
  assert.equal(await g.wrongNow(new URL("https://fine.example.com/v1")), undefined);
  assert.equal(await g.wrongNow(new URL("http://nas.local:11434/v1")), undefined);
});

const DIAL = { timeout: 30_000 };

test("the lookup hook refuses at dial time: a request to a name that resolves to a place never reached does not connect", DIAL, async (t) => {
  let connected = 0;
  const server = http.createServer((_, res) => (connected++, res.end("hi")));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;
  const resolve = named({ "rebind.local": ["169.254.169.254"], "home.local": ["127.0.0.1"] });
  const g = modelAddressGuard({ own: [CE], resolve });
  const get = (u: string) => new Promise<string>((done, fail) => {
    const url = new URL(u);
    http.get(url, { lookup: g.lookup(url), agent: false, signal: AbortSignal.timeout(5_000) }, (res) => (res.resume(), res.on("end", () => done(String(res.statusCode))))).on("error", fail);
  });
  await assert.rejects(get(`http://rebind.local:${port}/`), (error) => refusedByGuard(error) === NOT_THERE);
  assert.equal(connected, 0);
  assert.equal(await get(`http://home.local:${port}/`), "200");
  assert.equal(connected, 1);
});

async function withOwnAddress(t: TestContext, options: Parameters<typeof testEngine>[1] = {}) {
  const e = await testEngine(t, options);
  e.connectionEngine.accounts.push(account(MAIL, "webmail", "test mailbox"));
  await e.listed();
  await e.useHarness("opencode");
  const taskFile = path.join(e.home, "task.json");
  writeFileSync(taskFile, JSON.stringify({ name: "morning", kind: "agent run", what: { prompt: "Say hello." }, accounts: [MAIL], when: "by hand", limits: { turns: 3 } }));
  assert.equal((await e.command("task", "add", taskFile)).ok, true);
  const settings = async (harness: string, given: object) => {
    const file = path.join(e.home, `${harness}-settings.json`);
    writeFileSync(file, JSON.stringify(given));
    return e.command("settings", "take", harness, file);
  };
  return { ...e, settings };
}

test("OpenCode at a local model's address (http on loopback) runs with no key, end to end through the forwarder; its list is the address's own", async (t) => {
  const e = await withOwnAddress(t);
  const file = path.join(e.home, "key.json");
  writeFileSync(file, JSON.stringify({ provider: "openrouter", key: e.vendor.chatKey() }));
  assert.equal((await e.command("sign-in", "take", "opencode", file)).ok, true);
  const address = `${e.vendor.url}${LOCAL.root}`;
  const took = await e.settings("opencode", { baseURL: address });
  assert.equal(took.ok, true, took.output);

  const listed = (await e.call("models.list", { harness: "opencode" })) as any;
  assert.deepEqual([listed.data.from, listed.data.note, listed.data.models.map((m: any) => m.model)], ["the vendor", null, ["qwen3:8b", "llama3.2:latest"]]);
  const listCall = e.vendor.calls.find((c) => c.path === LOCAL.models)!;
  assert.ok(!listCall.headerNames.includes("authorization"), "no key to the address");

  assert.equal((await e.call("harness.choose", { harness: "opencode", model: "qwen3:8b", typed: true })).ok, true);
  assert.deepEqual((await e.call("default.get") as any).data.harnesses.opencode.canRun, true);
  e.starter.script = [{ turn: "Hello from a local model." }];
  assert.deepEqual(await e.command("task", "run", "morning"), { ok: true, output: 'The run of "morning" is done.' });

  const [run] = e.starter.runs;
  assert.deepEqual(run.run.command.slice(-2), ["--model", "own/qwen3:8b"]);
  assert.ok(run.run.env.OPENCODE_OWN_KEY, "a stand-in in the guest");
  const generated = JSON.parse(run.files["/project/opencode.json"]);
  assert.deepEqual(generated.providers, { own: { name: "Your model address", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "http://127.0.0.1:8317/own", apiKey: "{env:OPENCODE_OWN_KEY}" }, models: { "qwen3:8b": { name: "qwen3:8b" } } } });
  assert.equal(generated.baseURL, undefined, "the address is the forwarder's to dial, not the guest's");
  const calls = e.vendor.calls.filter((c) => c.path === LOCAL.chat);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.body.model, "qwen3:8b");
  assert.ok(!calls[0]!.headerNames.includes("authorization"), "no key, neither the stand-in nor the OpenRouter key");
  assert.equal(e.vendor.calls.filter((c) => c.path === "/api/v1/chat/completions").length, 0, "nothing to OpenRouter");
});

test("a model address that is one of Your Canvas's own ports, or a place never reached, is refused when taken in", async (t) => {
  const frontDoor = "https://127.0.0.1:7443";
  const e = await withOwnAddress(t, { frontDoor });
  const ce = new URL(e.connectionEngine.url);
  for (const [given, why] of [
    [`http://127.0.0.1:${ce.port}/v1`, OWN], [`http://localhost:${ce.port}/v1`, OWN], ["http://127.0.0.1:7443/v1", OWN],
    ["http://169.254.169.254/v1", NOT_THERE], ["http://[fe80::1]/v1", NOT_THERE], ["http://0.0.0.0:11434/v1", NOT_THERE], ["http://[::]:11434/v1", NOT_THERE],
    ["http://models.example.com/v1", PLAIN_HTTP],
  ] as const) {
    assert.deepEqual(await e.settings("opencode", { baseURL: given }), { ok: false, output: `settings invalid (detail The setting baseURL is refused. ${why})` }, given);
  }
});

test("a name that resolves to a place never reached when the run dials it ends the run in that sentence, nothing sent", DIAL, async (t) => {
  const e = await withOwnAddress(t, { resolve: named({ "rebind.local": ["169.254.169.254"] }) });
  assert.equal((await e.settings("opencode", { baseURL: "http://rebind.local:11434/v1" })).ok, true, "by its words it is fine");
  assert.equal((await e.call("harness.choose", { harness: "opencode", model: "qwen3:8b", typed: true })).ok, true);
  e.starter.script = [{ turn: "Hello." }];
  assert.deepEqual(await e.command("task", "run", "morning"), { ok: false, output: `The run of "morning" ended: failed (detail The engine's forwarder refuses this call. ${NOT_THERE}).` });
  const listed = (await e.call("models.list", { harness: "opencode" })) as any;
  assert.match(listed.data.note, /could not be read \(That model address points at a place the engine never reaches\.\)/);
});

test("a redirect from the person's model address is never followed: the run ends in a sentence, the list says so", DIAL, async (t) => {
  const e = await withOwnAddress(t);
  let asked = 0;
  const redirecting = http.createServer((req, res) => (asked++, req.resume(), res.writeHead(302, { location: "http://169.254.169.254/latest" }).end()));
  await new Promise<void>((resolve) => redirecting.listen(0, "127.0.0.1", resolve));
  t.after(() => redirecting.close());
  const address = `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}/v1`;
  assert.equal((await e.settings("opencode", { baseURL: address })).ok, true);
  const listed = (await e.call("models.list", { harness: "opencode" })) as any;
  assert.match(listed.data.note, /answered with a redirect, which the engine never follows/);
  assert.equal((await e.call("harness.choose", { harness: "opencode", model: "qwen3:8b", typed: true })).ok, true);
  e.starter.script = [{ turn: "Hello." }];
  assert.deepEqual(await e.command("task", "run", "morning"), {
    ok: false, output: `The run of "morning" ended: failed (detail The engine's forwarder refuses this call. The model address answered with a redirect, which the engine never follows. Set the address it redirects to.).`,
  });
  assert.equal(asked, 2, "the list and the one call, neither followed");
});

test("at the person's own address a refused OpenCode key no longer holds OpenCode: it can run there, with no key", async (t) => {
  const e = await withOwnAddress(t);
  const file = path.join(e.home, "key.json");
  writeFileSync(file, JSON.stringify({ provider: "openrouter", key: e.vendor.chatKey() }));
  assert.equal((await e.command("sign-in", "take", "opencode", file)).ok, true);
  e.vendor.lists.openrouter = 401;
  await e.call("models.list", { harness: "opencode" });
  assert.equal(((await e.call("sign-in.status")) as any).data.signIns[2].state, "refused");
  assert.equal((await e.call("harness.choose", { harness: "opencode", model: "qwen3:8b", typed: true })).ok, true);
  const state = async () => { const o = ((await e.call("default.get")) as any).data.harnesses.opencode; return { canRun: o.canRun, why: o.why }; };
  assert.deepEqual(await state(), { canRun: false, why: "harness sign-in refused" });
  assert.equal((await e.settings("opencode", { baseURL: `${e.vendor.url}${LOCAL.root}` })).ok, true);
  assert.deepEqual(await state(), { canRun: true, why: null });
  e.starter.script = [{ turn: "Hello." }];
  assert.deepEqual(await e.command("task", "run", "morning"), { ok: true, output: 'The run of "morning" is done.' });
  assert.equal(e.vendor.calls.filter((c) => c.path === LOCAL.chat).length, 1);
});

test("at the person's own address a refused OpenCode account (OAuth, OpenCode Go) neither holds a run nor is refreshed for it: the run goes to the address", async (t) => {
  const e = await withOwnAddress(t);
  e.vendor.openCodeLifetime = 1;
  e.vendor.refuseRefresh = true;
  const file = path.join(e.home, "account.json");
  writeFileSync(file, JSON.stringify(e.vendor.openCodeAccount()));
  assert.equal((await e.command("sign-in", "take", "opencode", file)).ok, true);
  assert.equal((await e.call("harness.choose", { harness: "opencode", model: "qwen3:8b", typed: true })).ok, true);
  e.starter.script = [{ turn: "Hello." }];
  e.clock.advance(5_000);
  const before = await e.command("task", "run", "morning");
  assert.equal(before.ok, false, "on the account, refused at its refresh");
  assert.equal(((await e.call("sign-in.status")) as any).data.signIns[2].state, "refused");
  const refreshes = e.vendor.refreshes.length;

  assert.equal((await e.settings("opencode", { baseURL: `${e.vendor.url}${LOCAL.root}` })).ok, true);
  const state = ((await e.call("default.get")) as any).data.harnesses.opencode;
  assert.deepEqual([state.canRun, state.why, state.held], [true, null, 0]);
  await until(() => e.vendor.calls.some((c) => c.path === LOCAL.chat), "the held task's run on the local model");
  await until(async () => ((await e.call("run.list")) as any).data.runs.every((r: any) => r.outcome !== null), "the held task's run to end");
  assert.equal(e.vendor.refreshes.length, refreshes, "the account was not refreshed for the run");
});

test("taking in the person's own address wakes the scheduler: a scheduled task held for a refused OpenCode account runs on the local model when its time comes", async (t) => {
  const e = await withOwnAddress(t);
  e.vendor.openCodeLifetime = 1;
  e.vendor.refuseRefresh = true;
  const file = path.join(e.home, "account.json");
  writeFileSync(file, JSON.stringify(e.vendor.openCodeAccount()));
  assert.equal((await e.command("sign-in", "take", "opencode", file)).ok, true);
  assert.equal((await e.call("harness.choose", { harness: "opencode", model: "qwen3:8b", typed: true })).ok, true);
  e.clock.advance(5_000);
  e.starter.script = [{ turn: "Hello." }];
  assert.equal((await e.command("task", "run", "morning")).ok, false, "the account is refused at its refresh");
  assert.equal(((await e.call("sign-in.status")) as any).data.signIns[2].state, "refused");
  const hourly = { name: "morning", kind: "agent run", what: { prompt: "Say hello." }, accounts: [MAIL], when: { rrule: "FREQ=HOURLY", timeZone: "UTC" }, limits: { turns: 3 } };
  assert.equal((await e.call("task.edit", { task: hourly })).ok, true);
  e.clock.advance(2 * 3_600_000);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(e.vendor.calls.filter((c) => c.path === LOCAL.chat).length, 0, "held, and no local address yet");

  assert.equal((await e.settings("opencode", { baseURL: `${e.vendor.url}${LOCAL.root}` })).ok, true);
  e.clock.advance(2 * 3_600_000);
  await until(() => e.vendor.calls.some((c) => c.path === LOCAL.chat), "a scheduled run on the local model");
  await until(async () => ((await e.call("run.list")) as any).data.runs.every((r: any) => r.outcome !== null), "the scheduled run to end");
});
