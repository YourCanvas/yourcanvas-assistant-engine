import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ENGINE_TOOL_NAMES } from "../src/engine-tools.ts";
import { problemOf } from "../src/tiles.ts";
import { data, QUESTION, refusal, refuse, signIn, withTasks } from "./support/assistant.ts";
import { startStandInVendor } from "./stand-ins/vendor.ts";
import { until } from "./support/engine.ts";

const words = (command: string[]) => command.join(" ");

test("a home has no default until one is set; reading it says how many tasks and conversations follow it; setting it is an event", async (t) => {
  const e = await withTasks(t, ["claude code", "codex"], { atStart: true });
  const stream = await e.events();
  const own = { model: null, effort: null, typed: false };
  const picked = (d: any) => ({ harness: d.harness, cannotRun: d.cannotRun, switchTo: d.switchTo, changedAt: d.changedAt, following: d.following, harnesses: Object.fromEntries(Object.entries(d.harnesses).map(([h, c]: [string, any]) => [h, { model: c.model, effort: c.effort, typed: c.typed }])) });
  assert.deepEqual(picked(data(await e.call("default.get"))), {
    harness: null, cannotRun: "wait", switchTo: null, changedAt: null,
    following: { tasks: 1, conversations: { "claude code": 0, codex: 0, opencode: 0 } },
    harnesses: { "claude code": own, codex: own, opencode: own },
  });
  e.clock.advance(1000);
  assert.deepEqual(data(await e.call("harness.choose", { harness: "claude code", model: "opus", effort: "high" })), { harness: "claude code", model: "opus", effort: "high", typed: false });
  const set = data(await e.call("default.set", { harness: "claude code" }));
  const expected = {
    harness: "claude code", cannotRun: "wait", switchTo: null, changedAt: e.clock.now(),
    following: { tasks: 1, conversations: { "claude code": 0, codex: 0, opencode: 0 } },
    harnesses: { "claude code": { model: "opus", effort: "high", typed: false }, codex: own, opencode: own },
  };
  assert.deepEqual(picked(set), expected);
  assert.deepEqual(picked(data(await e.call("default.get"))), expected);
  await until(() => stream.events.some((ev) => ev.type === "default changed"), "the event");
  assert.deepEqual(stream.events.find((ev) => ev.type === "default changed"), { id: `default changed:${e.clock.now()}`, type: "default changed", at: e.clock.now(), data: { harness: "claude code" } });

  data(await e.call("task.add", { task: { ...QUESTION, name: "pinned" } }));
  data(await e.call("task.pin", { name: "pinned", pin: { harness: "codex" } }));
  data(await e.call("conversation.start", {}));
  assert.deepEqual(data(await e.call("default.get")).following, { tasks: 1, conversations: { "claude code": 1, codex: 0, opencode: 0 } });
});

test("there is no switch by hand: switch.start and switch.end are no commands, and default.get has no byHand", async (t) => {
  const e = await withTasks(t, ["claude code"]);
  for (const command of ["switch.start", "switch.end"]) {
    const refused = refusal(await e.call(command, { to: "codex" }));
    assert.deepEqual([refused.kind, refused.message!.startsWith(`There is no command "${command}".`)], ["bad request", true]);
  }
  assert.equal(Object.hasOwn(data(await e.call("default.get")), "byHand"), false);
});

test("the default, the pins and the models are the person's device's: no tool of a run reads or changes them, and a task proposal carries no harness", async (t) => {
  for (const name of ENGINE_TOOL_NAMES) assert.doesNotMatch(name, /default|pin|model|harness|assistant/);
  const e = await withTasks(t, ["claude code"]);
  const withHarness = refusal(await e.call("task.add", { task: { ...QUESTION, name: "old", what: { ...QUESTION.what, harness: "claude code" } } }));
  assert.deepEqual(withHarness, { kind: "invalid", code: "task invalid", detail: 'what has "harness", which it does not have.' });
  const withPin = refusal(await e.call("task.add", { task: { ...QUESTION, name: "old", pin: { harness: "codex" } } }));
  assert.equal(withPin.kind, "invalid");
  const schema = JSON.parse(readFileSync(new URL(import.meta.resolve("@yourcanvas/protocol/contracts/task.schema.json")), "utf8"));
  assert.doesNotMatch(JSON.stringify(schema), /harness"/);
});

test("each harness keeps its own model and effort, default or not; harness.choose refuses one outside its list in a sentence, one typed by hand is taken and marked, its effort unchecked", async (t) => {
  const e = await withTasks(t, ["claude code", "codex"]);
  assert.deepEqual(refusal(await e.call("harness.choose", { harness: "claude code", model: "claude-opus-5-5" })), {
    kind: "invalid", code: "model not in list", harness: "claude code", model: "claude-opus-5-5",
  });
  assert.deepEqual(refusal(await e.call("harness.choose", { harness: "claude code", model: "opus", effort: "turbo" })), {
    kind: "invalid", code: "effort misfit", harness: "claude code", model: "opus", effort: "turbo", efforts: ["low", "medium", "high", "xhigh", "max"],
  });
  assert.deepEqual(refusal(await e.call("harness.choose", { harness: "claude code", effort: "turbo" })), {
    kind: "invalid", code: "effort misfit", harness: "claude code", model: null, effort: "turbo", efforts: ["low", "medium", "high", "xhigh", "max"],
  });
  const stream = await e.events();
  e.clock.advance(1000);
  const typed = data(await e.call("harness.choose", { harness: "claude code", model: "claude-opus-5-5", effort: "ultra", typed: true }));
  assert.deepEqual(typed, { harness: "claude code", model: "claude-opus-5-5", effort: "ultra", typed: true });
  await until(() => stream.events.some((ev) => ev.type === "choice changed"), "the event");
  assert.deepEqual(stream.events.find((ev) => ev.type === "choice changed"), { id: `choice changed:claude code:${e.clock.now()}`, type: "choice changed", at: e.clock.now(), data: { harness: "claude code" } });
  data(await e.call("harness.choose", { harness: "codex", effort: "high" }));
  const got = data(await e.call("default.get"));
  assert.equal(got.harness, "claude code");
  assert.deepEqual([got.harnesses["claude code"].model, got.harnesses["claude code"].typed, got.harnesses.codex.model, got.harnesses.codex.effort], ["claude-opus-5-5", true, null, "high"]);
  assert.deepEqual(data(await e.call("harness.choose", { harness: "codex" })), { harness: "codex", model: null, effort: null, typed: false });
  assert.equal(refusal(await e.call("default.set", { harness: "claude code", cannotRun: "switch" })).message, "Name the harness to switch to (switchTo).");
  assert.equal(refusal(await e.call("default.set", { harness: "claude code", cannotRun: "switch", switchTo: "claude code" })).message,
    "The harness to switch to must be another one than the default.");
  assert.equal(refusal(await e.call("default.set", { harness: "claude code", switchTo: "codex" })).message,
    'A harness to switch to is named only with "cannotRun": "switch".');
  assert.equal(refusal(await e.call("default.set", { assistant: { harness: "claude code" } })).kind, "bad request");
  const both = data(await e.call("default.set", { harness: "claude code", cannotRun: "switch", switchTo: "codex" }));
  assert.deepEqual([both.harness, both.cannotRun, both.switchTo], ["claude code", "switch", "codex"]);
});

const CODEX_LIST = {
  models: [
    { slug: "gpt-6.2-sol", display_name: "GPT 6.2 Sol", default_reasoning_level: "medium", supported_reasoning_levels: [{ effort: "low", description: "" }, { effort: "medium", description: "" }, { effort: "high", description: "" }], visibility: "list", supported_in_api: true, priority: 1 },
    { slug: "gpt-6.1-sol", display_name: "GPT 6.1 Sol", supported_reasoning_levels: [{ effort: "low", description: "" }], visibility: "list", supported_in_api: true, priority: 2 },
    { slug: "codex-internal", display_name: "Hidden", supported_reasoning_levels: [], visibility: "hide", supported_in_api: false, priority: 3 },
  ],
};

test("the models of Codex on a subscription come from the vendor's own list, asked on the host with the real sign-in and kept a while; the harness's own choice is always there", async (t) => {
  const e = await withTasks(t, ["codex"]);
  e.vendor.lists.codex = CODEX_LIST;
  const listed = data(await e.call("models.list", { harness: "codex" }));
  assert.deepEqual(listed, {
    harness: "codex", from: "the vendor", note: null,
    models: [
      { model: null, label: "Codex's own choice", efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: null, newest: false },
      { model: "gpt-6.2-sol", label: "GPT 6.2 Sol", efforts: ["low", "medium", "high"], defaultEffort: "medium", newest: false },
      { model: "gpt-6.1-sol", label: "GPT 6.1 Sol", efforts: ["low"], defaultEffort: null, newest: false },
    ],
  });
  const asked = e.vendor.calls.filter((c) => c.path === "/backend-api/codex/models");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].signedIn, true, "with the real sign-in, on the host");
  data(await e.call("models.list", { harness: "codex" }));
  assert.equal(e.vendor.calls.filter((c) => c.path === "/backend-api/codex/models").length, 1, "kept, not asked again");
  data(await e.call("harness.choose", { harness: "codex", model: "gpt-6.2-sol", effort: "high" }));
  assert.deepEqual(refusal(await e.call("harness.choose", { harness: "codex", model: "gpt-6.1-sol", effort: "high" })),
    { kind: "invalid", code: "effort misfit", harness: "codex", model: "gpt-6.1-sol", effort: "high", efforts: ["low"] });
});

for (const [what, answer] of [["fails", 500], ["answers in a shape it does not know", { data: "no" }]] as const) {
  test(`a list call that ${what} falls back to the driver's list and says so; the command never fails`, async (t) => {
    const e = await withTasks(t, ["codex"]);
    e.vendor.lists.codex = answer;
    const listed = data(await e.call("models.list", { harness: "codex" }));
    assert.equal(listed.from, "the driver");
    assert.match(listed.note, /^The vendor's list of models could not be read \((its address answered HTTP 500|its answer has no list of models)\); these are the models the engine knows\.$/);
    assert.deepEqual(listed.models.map((m: any) => m.model), [null]);
    data(await e.call("models.list", { harness: "codex" }));
    assert.equal(e.vendor.calls.filter((c) => c.path === "/backend-api/codex/models").length, 2);
  });
}

test("the models of Claude Code on a subscription are the driver's: its aliases, each always the newest, with their efforts", async (t) => {
  const e = await withTasks(t, ["claude code"]);
  const listed = data(await e.call("models.list", { harness: "claude code" }));
  const efforts = ["low", "medium", "high", "xhigh", "max"];
  assert.deepEqual(listed, {
    harness: "claude code", from: "the driver", note: "The vendor gives no list of models for this sign-in; these are the models the engine knows.",
    models: [
      { model: null, label: "Claude Code's own choice", efforts, defaultEffort: null, newest: false },
      { model: "opus", label: "Opus", efforts, defaultEffort: null, newest: true },
      { model: "sonnet", label: "Sonnet", efforts, defaultEffort: null, newest: true },
      { model: "haiku", label: "Haiku", efforts, defaultEffort: null, newest: true },
    ],
  });
  assert.equal(e.vendor.calls.length, 0, "nothing asked");
  const none = data(await e.call("models.list", { harness: "codex" }));
  assert.deepEqual([none.from, none.note], ["the driver", "Codex is not signed in; these are the models the engine knows."]);
});

test("Claude Code with a key to the person's model address: the models come from that address's list, efforts as each model says", async (t) => {
  const e = await withTasks(t, []);
  const other = await startStandInVendor({ now: e.clock.now, https: true });
  t.after(() => other.close());
  const file = path.join(e.home, "key.json");
  writeFileSync(file, JSON.stringify(other.keySignIn("claude code")));
  assert.equal((await e.command("sign-in", "take", "claude code", file)).ok, true);
  writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_BASE_URL: other.url } }));
  assert.equal((await e.command("settings", "take", "claude code", file)).ok, true);
  const listed = data(await e.call("models.list", { harness: "claude code" }));
  assert.equal(listed.from, "the vendor");
  assert.deepEqual(listed.models.slice(1), [
    { model: "claude-opus-5-5", label: "Claude Opus 5.5", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: null, newest: false },
    { model: "claude-haiku-5-5", label: "Claude Haiku 5.5", efforts: [], defaultEffort: null, newest: false },
  ]);
  const [call] = other.calls.filter((c) => c.path === "/v1/models");
  assert.equal(call.signedIn, true);
  assert.ok(call.headerNames.includes("x-api-key") && call.headerNames.includes("anthropic-version"));
});

test("a task follows the default at the moment it runs: its harness, with that harness's model and effort; the log names the harness", async (t) => {
  const e = await withTasks(t, ["claude code", "codex"]);
  data(await e.call("harness.choose", { harness: "claude code", model: "sonnet", effort: "low" }));
  data(await e.call("default.set", { harness: "claude code" }));
  const first = await e.run();
  assert.deepEqual(first.run.outcome, { kind: "done" });
  assert.equal(e.starter.runs[0].harness, "claude code");
  assert.match(words(e.starter.runs[0].run.command), / --model sonnet --effort low( |$)/);
  assert.deepEqual([first.run.harness, first.run.model, first.run.effort, first.run.switchedFrom], ["claude code", "sonnet", "low", null]);

  e.vendor.lists.codex = CODEX_LIST;
  data(await e.call("default.set", { harness: "codex" }));
  const second = await e.run();
  assert.deepEqual(second.run.outcome, { kind: "done" });
  assert.equal(e.starter.runs[1].harness, "codex");
  assert.doesNotMatch(words(e.starter.runs[1].run.command), / -m |model_reasoning_effort/);
  assert.deepEqual([second.run.harness, second.run.model, second.run.effort], ["codex", null, null]);
  data(await e.call("harness.choose", { harness: "codex", model: "gpt-6.2-sol", effort: "high" }));
  const third = await e.run();
  assert.deepEqual([third.run.harness, third.run.model, third.run.effort], ["codex", "gpt-6.2-sol", "high"]);
  data(await e.call("default.set", { harness: "claude code" }));
  const fourth = await e.run();
  assert.deepEqual([fourth.run.harness, fourth.run.model, fourth.run.effort], ["claude code", "sonnet", "low"]);
  assert.equal((await e.run("morning")).run.harness, null);
});

test("a pinned task runs on its pin whatever the default, with its own model and effort where set, else its harness's; only the person's device sets or clears it, and an edit keeps it", async (t) => {
  const e = await withTasks(t, ["claude code", "codex"]);
  e.vendor.lists.codex = CODEX_LIST;
  data(await e.call("default.set", { harness: "claude code" }));
  data(await e.call("harness.choose", { harness: "codex", model: "gpt-6.2-sol", effort: "medium" }));
  assert.deepEqual(data(await e.call("task.pin", { name: "summary", pin: { harness: "codex", effort: "high" } })), {
    name: "summary", pin: { harness: "codex", model: null, effort: "high", typed: false },
  });
  assert.deepEqual(data(await e.call("task.get", { name: "summary" })).pin, { harness: "codex", model: null, effort: "high", typed: false });
  const pinned = (await e.run()).run;
  assert.deepEqual([pinned.harness, pinned.model, pinned.effort], ["codex", "gpt-6.2-sol", "high"], "its own effort, its harness's model");
  assert.ok(e.starter.runs[0].run.command.includes('model_reasoning_effort="high"'));
  data(await e.call("task.pin", { name: "summary", pin: { harness: "codex" } }));
  const plain = (await e.run()).run;
  assert.deepEqual([plain.harness, plain.model, plain.effort], ["codex", "gpt-6.2-sol", "medium"], "its harness's, at the moment it runs");
  data(await e.call("task.pin", { name: "summary", pin: { harness: "codex", effort: "high" } }));
  data(await e.call("task.edit", { task: { ...QUESTION, what: { ...QUESTION.what, prompt: "Shorter." } } }));
  assert.deepEqual(data(await e.call("task.list")).tasks.find((x: any) => x.name === "summary").pin, { harness: "codex", model: null, effort: "high", typed: false });
  assert.deepEqual(refusal(await e.call("task.pin", { name: "morning", pin: { harness: "codex" } })), {
    kind: "refused", message: 'The task "morning" is a fixed run: it starts no assistant, so it has none to pin.',
  });
  assert.equal(refusal(await e.call("task.pin", { name: "summary", pin: { harness: "codex", model: "nope" } })).kind, "invalid");
  assert.deepEqual(data(await e.call("task.pin", { name: "summary", pin: null })), { name: "summary", pin: null });
  assert.equal((await e.run()).run.harness, "claude code");
});

test("the engine never picks a default itself, not with only one harness signed in: an AI run holds with one plain reason, and a fixed run goes on", async (t) => {
  const e = await withTasks(t, ["claude code"], { atStart: true });
  assert.equal(data(await e.call("default.get")).harness, null);
  const held = await e.run();
  assert.deepEqual([held.run.outcome, held.run.harness], [{ kind: "no assistant" }, null]);
  assert.equal(e.starter.runs.length, 0);
  assert.deepEqual((await e.run("morning")).run.outcome, { kind: "done" });
  assert.deepEqual(refusal(await e.call("conversation.start", {})), { kind: "refused", code: "no assistant" });
  data(await e.call("task.edit", { task: { ...QUESTION, when: { rrule: "FREQ=HOURLY", timeZone: "UTC" } } }));
  e.clock.advance(3 * 3_600_000);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(data(await e.call("run.list", { task: "summary" })).runs.length, 1, "only the run by hand");
  data(await e.call("default.set", { harness: "claude code" }));
  await until(async () => data(await e.call("run.list", { task: "summary" })).runs.some((r: any) => r.outcome?.kind === "done"), "the held run");
  const runs = data(await e.call("run.list", { task: "summary" })).runs;
  assert.equal(runs.length, 2, "the held times fold into one run");
});

test("a conversation gets the default's harness and keeps it; each message takes that harness's model and effort of that moment, also once the default is elsewhere", async (t) => {
  const e = await withTasks(t, ["claude code", "codex"]);
  assert.equal(refusal(await e.call("conversation.start", { harness: "codex" })).kind, "bad request");
  data(await e.call("harness.choose", { harness: "claude code", model: "sonnet", effort: "low" }));
  data(await e.call("default.set", { harness: "claude code" }));
  const c = data(await e.call("conversation.start", {})).conversation;
  assert.equal(c.harness, "claude code");
  const send = async (text: string) => {
    const sent = data(await e.call("conversation.send", { id: c.id, text }));
    await until(async () => data(await e.call("run.get", { id: sent.run })).run.outcome !== null, "the answer");
    return data(await e.call("run.get", { id: sent.run })).run;
  };
  const one = await send("Hello");
  data(await e.call("harness.choose", { harness: "claude code", model: "opus", effort: "high" }));
  const two = await send("Again");
  data(await e.call("default.set", { harness: "codex" }));
  const three = await send("And again");
  assert.deepEqual([one, two, three].map((r) => [r.outcome, r.harness, r.model, r.effort]), [
    [{ kind: "done" }, "claude code", "sonnet", "low"], [{ kind: "done" }, "claude code", "opus", "high"], [{ kind: "done" }, "claude code", "opus", "high"],
  ]);
  assert.ok(e.starter.runs.every((r) => r.harness === "claude code"));
  const agents = (i: number) => e.starter.runs[i].files["/project/AGENTS.md"].replaceAll(/\s+/g, " ");
  assert.doesNotMatch(agents(0), /Claude Code|cost money/, "no harness's name and no cost on a subscription");
  assert.doesNotMatch(agents(2), /Codex|cost money/);
  assert.ok(words(e.starter.runs[2].run.command).includes("--resume"), "the third resumes its session on its own harness");
  assert.equal(data(await e.call("conversation.get", { id: c.id })).conversation.harness, "claude code");
});

async function lastEnded(e: Awaited<ReturnType<typeof withTasks>>, after: number) {
  await until(async () => data(await e.call("run.list", { task: "summary" })).runs.some((r: any) => r.id > after && r.outcome !== null), "the owed run");
  return data(await e.call("run.list", { task: "summary" })).runs[0];
}

const CANNOT: Array<[string, (e: Awaited<ReturnType<typeof withTasks>>) => Promise<void> | void, object, string]> = [
  ["is not signed in", () => {}, { kind: "harness not signed in", harness: "codex" }, "harness not signed in"],
  ["has its sign-in refused", async (e) => (await signIn(e, "codex"), refuse(e, "codex")), { kind: "sign in again" }, "harness sign-in refused"],
  ["waits for its limit", async (e) => {
    await signIn(e, "codex");
    e.vendor.limited.codex = { resetsAt: e.clock.now() + 3_600_000 };
    await e.run();
    e.vendor.limited = {};
  }, { kind: "waiting for limit", until: Date.parse("2026-11-22T09:00:00Z") }, "waits for limit"],
];

for (const [what, make, waits, reason] of CANNOT) {
  test(`a default that ${what}: with "wait" the run holds with its plain reason; with "switch" it runs on the other, and says so`, async (t) => {
    const e = await withTasks(t, ["claude code"]);
    data(await e.call("default.set", { harness: "codex", cannotRun: "wait" }));
    data(await e.call("harness.choose", { harness: "claude code", effort: "low" }));
    await make(e);
    const before = e.starter.runs.length;
    const waited = await e.run();
    assert.deepEqual([waited.run.outcome, waited.run.harness], [waits, "codex"]);
    assert.equal(e.starter.runs.length, before, "no agent VM");

    const stream = await e.events();
    data(await e.call("default.set", { harness: "codex", cannotRun: "switch", switchTo: "claude code" }));
    const owed = waits !== CANNOT[0][2];
    const switched = owed ? { run: await lastEnded(e, waited.run.id) } : await e.run();
    assert.equal(e.starter.runs.at(-1)!.harness, "claude code");
    assert.deepEqual([switched.run.outcome, switched.run.harness, switched.run.effort, switched.run.switchedFrom], [
      { kind: "done" }, "claude code", "low", { harness: "codex", reason },
    ]);
    assert.match((await e.command("run", "show", String(switched.run.id))).output, new RegExp(`\\n {2}assistant: Claude Code, in place of Codex: ${reason}\\n`));
    await until(() => stream.events.some((ev) => ev.type === "run switched"), "the event");
    assert.deepEqual(stream.events.find((ev) => ev.type === "run switched").data, { run: switched.run.id, task: "summary", from: "codex", to: "claude code", reason });
  });
}

test("with \"switch\" to OpenCode without a model, a run the default's refused sign-in held goes to OpenCode once its model is chosen", async (t) => {
  const e = await withTasks(t, ["codex"]);
  const file = path.join(e.home, "opencode.json");
  writeFileSync(file, JSON.stringify({ provider: "openrouter", key: e.vendor.chatKey() }));
  assert.equal((await e.command("sign-in", "take", "opencode", file)).ok, true);
  data(await e.call("default.set", { harness: "codex", cannotRun: "switch", switchTo: "opencode" }));
  refuse(e, "codex");
  const waited = await e.run();
  assert.deepEqual([waited.run.outcome, waited.run.harness], [{ kind: "sign in again" }, "codex"]);
  data(await e.call("harness.choose", { harness: "opencode", model: "stand-in/model" }));
  const switched = await lastEnded(e, waited.run.id);
  assert.deepEqual([switched.harness, switched.switchedFrom], ["opencode", { harness: "codex", reason: "harness sign-in refused" }]);
});

test("with \"switch\", a model the vendor refuses moves the run to the other; if the other cannot run either, it waits on the default", async (t) => {
  const e = await withTasks(t, ["claude code", "codex"]);
  e.vendor.models.codex = ["gpt-6.1-sol"];
  data(await e.call("harness.choose", { harness: "codex", model: "gpt-nope", typed: true }));
  data(await e.call("default.set", { harness: "codex", cannotRun: "switch", switchTo: "claude code" }));
  const moved = await e.run();
  assert.deepEqual(e.starter.runs.map((r) => r.harness), ["codex", "claude code"]);
  assert.deepEqual([moved.run.outcome, moved.run.switchedFrom], [{ kind: "done" }, { harness: "codex", reason: "model refused" }]);
  assert.deepEqual([moved.run.harness, moved.run.model], ["claude code", null]);

  refuse(e, "codex");
  refuse(e, "claude code");
  const waited = await e.run();
  assert.deepEqual([waited.run.outcome, waited.run.harness, waited.run.switchedFrom], [{ kind: "sign in again" }, "codex", null]);
});

test("a pinned task never switches, and neither does a conversation that has begun; a new conversation does", async (t) => {
  const e = await withTasks(t, ["claude code"]);
  data(await e.call("default.set", { harness: "claude code", cannotRun: "switch", switchTo: "codex" }));
  await signIn(e, "codex");
  const c = data(await e.call("conversation.start", {})).conversation;
  const send = async (id: number, text: string) => {
    const sent = data(await e.call("conversation.send", { id, text }));
    await until(async () => data(await e.call("run.get", { id: sent.run })).run.outcome !== null, "the answer");
    return data(await e.call("run.get", { id: sent.run })).run;
  };
  assert.deepEqual((await send(c.id, "Hello")).outcome, { kind: "done" });
  data(await e.call("task.pin", { name: "summary", pin: { harness: "claude code" } }));
  refuse(e, "claude code");
  assert.deepEqual([(await e.run()).run.outcome], [{ kind: "sign in again" }]);
  const begun = await send(c.id, "Again");
  assert.deepEqual([begun.outcome, begun.harness], [{ kind: "sign in again" }, "claude code"]);
  const fresh = data(await e.call("conversation.start", {})).conversation;
  assert.equal(fresh.harness, "claude code");
  const first = await send(fresh.id, "Hello");
  assert.deepEqual([first.outcome, first.harness, first.switchedFrom], [{ kind: "done" }, "codex", { harness: "claude code", reason: "harness sign-in refused" }]);
  assert.equal(data(await e.call("conversation.get", { id: fresh.id })).conversation.harness, "codex", "and keeps it");
});

test("an effort Claude Code lowered without a word: the log keeps the effort the model call carried next to the one asked, and the outcome says so", async (t) => {
  const e = await withTasks(t, ["claude code"]);
  data(await e.call("harness.choose", { harness: "claude code", model: "claude-opus-4-6", effort: "xhigh", typed: true }));
  const lowered = await e.run();
  assert.equal(lowered.ended.ok, true);
  assert.deepEqual([lowered.run.effort, lowered.run.effortSent], ["xhigh", "high"]);
  assert.deepEqual(lowered.run.outcome, { kind: "done" });
  assert.match((await e.command("run", "show", String(lowered.run.id))).output, /\n {2}effort: xhigh, sent as high\n/);
  data(await e.call("harness.choose", { harness: "claude code", model: "opus", effort: "xhigh" }));
  const kept = await e.run();
  assert.deepEqual([kept.run.outcome, kept.run.effortSent], [{ kind: "done" }, "xhigh"]);
});

test("a run checks the default's model against the list at hand when it starts, and asks no vendor for it", async (t) => {
  const e = await withTasks(t, ["codex"]);
  e.vendor.lists.codex = CODEX_LIST;
  data(await e.call("harness.choose", { harness: "codex", model: "gpt-6.1-sol" }));
  e.vendor.lists.codex = { models: CODEX_LIST.models.slice(0, 1) };
  e.clock.advance(3_600_000);
  data(await e.call("models.list", { harness: "codex" }));
  const refused = await e.run();
  assert.deepEqual(refused.run.outcome, { kind: "model not in list", harness: "codex", model: "gpt-6.1-sol" });
  assert.equal(e.starter.runs.length, 0);
  assert.equal(e.vendor.calls.filter((c) => c.path === "/backend-api/codex/models").length, 2, "the person's two lists, none for the run");
});

test("a run that went to another harness or took another effort leaves a tile without a problem, and a sign-in to renew one", () => {
  const ended = (outcome: object, extra: object) => ({ outcome, ...extra } as Parameters<typeof problemOf>[0]);
  assert.equal(problemOf(ended({ kind: "done" }, { switchedFrom: { harness: "claude code", reason: "harness sign-in refused" } })), null);
  assert.equal(problemOf(ended({ kind: "done" }, { effort: "xhigh", effortSent: "high" })), null);
  assert.equal(problemOf(ended({ kind: "sign in again" }, { switchedFrom: { harness: "claude code", reason: "waits for limit" } }))?.kind, "sign in again");
});

test("a read of an MCP server that failed on its sign-in asks to connect again, not that the site changed (stripe review S2)", () => {
  const failed = (reason: string) => problemOf({ outcome: { kind: "read failed", operation: "balance", account: "Stripe", reason } } as Parameters<typeof problemOf>[0])?.kind;
  assert.equal(failed("mcp account unclear"), "sign in again");
  assert.equal(failed("mcp needs sign-in"), "sign in again");
  assert.equal(failed("missing-value"), "the site changed");
  assert.equal(failed("too-slow"), "did not finish", "a site that did not answer in time has not changed");
  assert.equal(failed("a reason from a newer engine"), "did not finish");
  assert.equal(failed("mcp home network"), "the site changed", "an address to allow is no sign-in");
});

test("with \"switch\", a refresh the vendor refuses at the run's start moves it to the other: a new conversation's first message goes there", async (t) => {
  const e = await withTasks(t, []);
  const lapsing = e.vendor.claudeSignIn();
  lapsing.claudeAiOauth.expiresAt = e.clock.now() + 60_000;
  const file = path.join(e.home, "claude.json");
  writeFileSync(file, JSON.stringify(lapsing));
  assert.equal((await e.command("sign-in", "take", "claude code", file)).ok, true);
  await signIn(e, "codex");
  data(await e.call("default.set", { harness: "claude code", cannotRun: "switch", switchTo: "codex" }));
  e.vendor.refuseRefresh = true;
  const c = data(await e.call("conversation.start", {})).conversation;
  const sent = data(await e.call("conversation.send", { id: c.id, text: "Hello" }));
  await until(async () => data(await e.call("run.get", { id: sent.run })).run.outcome !== null, "the answer");
  const run = data(await e.call("run.get", { id: sent.run })).run;
  assert.deepEqual([run.outcome, run.harness, run.switchedFrom], [{ kind: "done" }, "codex", { harness: "claude code", reason: "harness sign-in refused" }]);
  assert.equal(data(await e.call("conversation.get", { id: c.id })).conversation.harness, "codex");
  assert.deepEqual(e.starter.runs.map((r) => r.harness), ["codex"]);
});

test("with \"switch\", the other assistant's model is checked against its list before a run goes to it", async (t) => {
  const e = await withTasks(t, ["claude code", "codex"]);
  e.vendor.lists.codex = CODEX_LIST;
  e.vendor.models["claude code"] = ["claude-opus-5-5"];
  data(await e.call("harness.choose", { harness: "claude code", model: "claude-nope-1", typed: true }));
  data(await e.call("harness.choose", { harness: "codex", model: "gpt-6.1-sol" }));
  data(await e.call("default.set", { harness: "claude code", cannotRun: "switch", switchTo: "codex" }));
  e.vendor.lists.codex = { models: CODEX_LIST.models.slice(0, 1) };
  e.clock.advance(3_600_000);
  data(await e.call("models.list", { harness: "codex" }));
  const refused = await e.run();
  assert.deepEqual(refused.run.outcome, { kind: "model not in list", harness: "codex", model: "gpt-6.1-sol" });
  assert.deepEqual(e.starter.runs.map((r) => r.harness), ["claude code"], "no agent VM on Codex");
});
