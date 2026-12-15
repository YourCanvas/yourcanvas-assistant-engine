import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { account, MAIL, read, TASK as FIXED, withTask } from "../support/task.ts";
import { testEngine } from "../support/engine.ts";
import { krunStarter } from "../../src/krun-starter.ts";
import type { Harness } from "../../src/tasks.ts";
import { watching } from "../support/watched-vm.ts";

const CACHE = process.env.YCE_AGENTVM ?? path.join(homedir(), ".cache/yce-agentvm");

function agentVm(t: TestContext) {
  const work = mkdtempSync("/tmp/yce-me-");
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const starter = watching(krunStarter({ binary: path.join(CACHE, "bin/yce-starter"), workRoot: work, keep: true }));
  return { starter, image: path.join(CACHE, "agent-root.img") };
}

const signIn = (e: Awaited<ReturnType<typeof testEngine>>, harness: Harness) => {
  const file = path.join(e.home, "sign-in.json");
  writeFileSync(file, JSON.stringify(harness === "codex" ? e.vendor.codexSignIn() : e.vendor.claudeSignIn()));
  return e.command("sign-in", "take", harness, file);
};

const asked = (e: Awaited<ReturnType<typeof testEngine>>, from = 0) => e.vendor.calls.slice(from).filter((c) => c.method === "POST" && c.signedIn && /\/(messages|responses)$/.test(c.path))
  .map((c) => ({ model: c.body?.model, effort: c.body?.output_config?.effort ?? c.body?.reasoning?.effort }));

async function oneQuestion(t: TestContext, harness: Harness) {
  const vm = agentVm(t);
  const e = await withTask(t, { ...FIXED, kind: "one question", what: { steps: FIXED.what.steps, prompt: "Say ready." } }, { agentVm: vm });
  assert.equal((await signIn(e, harness)).ok, true);
  const run = async (...words: string[]) => {
    const from = e.vendor.calls.length;
    const answer = await e.command("task", "run", "morning", ...words);
    const id = ((await e.call("run.list", { limit: 1 })) as any).data.runs[0];
    return { answer, run: id, asked: asked(e, from), log: (await e.command("log")).output.split("\n\n").at(-1)! };
  };
  return { e, vm, run };
}

test("Claude Code 2.1.329: --model and --effort reach the vendor as given; the stream names the model that answered", { timeout: 300_000 }, async (t) => {
  const { run } = await oneQuestion(t, "claude code");
  const given = await run("model", "claude-opus-5-5", "effort", "high");
  assert.equal(given.answer.ok, true, given.answer.output);
  assert.deepEqual(given.asked, [{ model: "claude-opus-5-5", effort: "high" }]);
  assert.deepEqual([given.run.model, given.run.effort, given.run.answeredBy], ["claude-opus-5-5", "high", "claude-opus-5-5"]);
  assert.match(given.log, /\n {2}model: claude-opus-5-5, answered by claude-opus-5-5\n {2}effort: high\n/);

  const alias = await run("model", "sonnet", "effort", "low");
  assert.deepEqual(alias.asked, [{ model: "claude-sonnet-5-5", effort: "low" }]);
  assert.equal(alias.run.answeredBy, "claude-sonnet-5-5");

  const plain = await run();
  assert.equal(plain.answer.ok, true);
  assert.equal(plain.asked.length, 1);
  assert.equal(plain.asked[0].effort, "medium");
  assert.equal(plain.run.model, null);
  assert.equal(plain.run.answeredBy, plain.asked[0].model);
});

test("Codex 0.171.0: -m and model_reasoning_effort reach the vendor as given, any effort unchecked; its stream names no model", { timeout: 300_000 }, async (t) => {
  const { run } = await oneQuestion(t, "codex");
  const given = await run("model", "gpt-6.1-sol", "effort", "xhigh");
  assert.equal(given.answer.ok, true, given.answer.output);
  assert.deepEqual(given.asked, [{ model: "gpt-6.1-sol", effort: "xhigh" }]);
  assert.deepEqual([given.run.model, given.run.effort, given.run.answeredBy], ["gpt-6.1-sol", "xhigh", null]);
  // Codex passes an effort it does not know on to the vendor: the vendor decides.
  const unknown = await run("effort", "turbo");
  assert.equal(unknown.asked[0].effort, "turbo");
  const plain = await run();
  assert.equal(plain.answer.ok, true);
  assert.equal(plain.run.model, null);
});

for (const [harness, model, said] of [
  ["claude code", "claude-nope-1", "There's an issue with the selected model (claude-nope-1). It may not exist or you may not have access to it. Run --model to pick a different model."],
  ["codex", "gpt-nope", "The 'gpt-nope' model is not supported when using Codex with a ChatGPT account."],
] as const) {
  test(`${harness}: a model the vendor refuses ends the run in the harness's words, and no other model is asked`, { timeout: 300_000 }, async (t) => {
    const { e, run } = await oneQuestion(t, harness);
    e.vendor.models[harness] = harness === "codex" ? ["gpt-6.1-sol"] : ["claude-opus-5-5"];
    const refused = await run("model", model);
    assert.deepEqual(refused.answer, { ok: false, output: `The run of "morning" ended: model refused (harness ${harness}; model ${model}; effort null; detail ${said}).` });
    assert.ok(refused.asked.length >= 1 && refused.asked.every((a) => a.model === model), JSON.stringify(refused.asked));
    assert.equal(refused.run.answeredBy, null);
  });
}

for (const harness of ["claude code", "codex"] as Harness[]) {
  test(`${harness}: a resumed session takes another model and effort than it started with`, { timeout: 600_000 }, async (t) => {
    const vm = agentVm(t);
    const [first, second] = harness === "codex"
      ? [{ model: "gpt-6.1-sol", effort: "low" }, { model: "gpt-6.2-astra", effort: "high" }]
      : [{ model: "claude-sonnet-5-5", effort: "low" }, { model: "claude-haiku-5-5", effort: "high" }];
    const e = await testEngine(t, { agentVm: vm });
    const choose = async (c: { model: string; effort: string }) => assert.equal((await e.call("harness.choose", { harness, ...c, typed: true })).ok, true);
    e.connectionEngine.accounts.push(account(MAIL, "webmail", "test mailbox"));
    e.connectionEngine.operations.push(read("webmail", "newest-mails", [MAIL]));
    await e.listed();
    assert.equal((await signIn(e, harness)).ok, true);
    await choose(first);
    const id = ((await e.call("conversation.start", {})) as any).data.conversation.id;
    const send = async (text: string) => {
      const from = e.vendor.calls.length;
      const sent = ((await e.call("conversation.send", { id, text })) as any).data;
      const since = Date.now();
      while (((await e.call("run.get", { id: sent.run })) as any).data.run.outcome === null) {
        if (Date.now() - since > 240_000) throw new Error("no answer in 240 s");
        await new Promise((r) => setTimeout(r, 500));
      }
      return { run: ((await e.call("run.get", { id: sent.run })) as any).data.run, asked: asked(e, from) };
    };
    const one = await send("Hello");
    await choose(second);
    const two = await send("Again");
    assert.deepEqual([one.run.outcome, two.run.outcome], [{ kind: "done" }, { kind: "done" }]);
    const resumed = vm.starter.runs[1]!.run.command;
    assert.ok(resumed.includes(harness === "codex" ? "resume" : "--resume"), resumed.join(" "));
    assert.deepEqual(one.asked, [first]);
    assert.deepEqual(two.asked, [second]);
    if (harness === "claude code") assert.deepEqual([one.run.answeredBy, two.run.answeredBy], [first.model, second.model]);
  });
}
