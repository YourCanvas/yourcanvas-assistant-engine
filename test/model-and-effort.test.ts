import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { Harness } from "../src/tasks.ts";
import { testEngine, until } from "./support/engine.ts";
import { account, MAIL, read, TASK as FIXED, withTask } from "./support/task.ts";

const QUESTION_TASK = { ...FIXED, kind: "one question", what: { steps: FIXED.what.steps, prompt: "Summarise." } };

async function withQuestion(t: TestContext, harness: Harness) {
  const e = await withTask(t, QUESTION_TASK);
  const file = path.join(e.home, "sign-in.json");
  writeFileSync(file, JSON.stringify(harness === "codex" ? e.vendor.codexSignIn() : e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", harness, file)).ok, true);
  const lastRun = async () => (await e.command("log")).output.split("\n\n").at(-1)!;
  const asked = () => e.vendor.calls.filter((c) => c.method === "POST" && c.signedIn).map((c) => ({ model: c.body?.model, effort: c.body?.output_config?.effort ?? c.body?.reasoning?.effort }));
  return { ...e, lastRun, asked };
}

const words = (command: string[]) => command.join(" ");

test("Claude Code: a run by hand with a model and an effort gives them as --model and --effort; the log says what was asked and which model answered", async (t) => {
  const e = await withQuestion(t, "claude code");
  e.starter.script = [{ turn: "Answer." }];
  const answer = await e.command("task", "run", "morning", "model", "claude-opus-5-5", "effort", "high");
  assert.equal(answer.ok, true, answer.output);
  const command = words(e.starter.runs[0].run.command);
  assert.match(command, / --model claude-opus-5-5 --effort high( |$)/);
  assert.deepEqual(e.asked(), [{ model: "claude-opus-5-5", effort: "high" }]);
  const log = await e.lastRun();
  assert.match(log, /\n {2}model: claude-opus-5-5, answered by claude-opus-5-5\n {2}effort: high\n/);
  const run = (await e.call("run.get", { id: 1 })) as any;
  assert.deepEqual([run.data.run.model, run.data.run.effort, run.data.run.answeredBy], ["claude-opus-5-5", "high", "claude-opus-5-5"]);
});

test("Claude Code: without a model or an effort the run gives neither, as before, and the log keeps the model that answered", async (t) => {
  const e = await withQuestion(t, "claude code");
  e.starter.script = [{ turn: "Answer." }];
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  const command = words(e.starter.runs[0].run.command);
  assert.doesNotMatch(command, /--model|--effort/);
  assert.deepEqual(e.asked(), [{ model: "claude-sonnet-stand-in", effort: undefined }]);
  assert.doesNotMatch(await e.lastRun(), /\n {2}(model|effort):/);
  const run = (await e.call("run.get", { id: 1 })) as any;
  assert.deepEqual([run.data.run.model, run.data.run.effort, run.data.run.answeredBy], [null, null, "claude-sonnet-stand-in"]);
});

test("Codex: a model and an effort go as -m and model_reasoning_effort; its stream names no model, so the log says what was asked", async (t) => {
  const e = await withQuestion(t, "codex");
  e.starter.script = [{ turn: "Answer." }];
  assert.equal((await e.command("task", "run", "morning", "model", "gpt-6.1-sol", "effort", "xhigh")).ok, true);
  const command = e.starter.runs[0].run.command;
  assert.match(words(command), / -m gpt-6\.1-sol /);
  assert.ok(command.includes('model_reasoning_effort="xhigh"'), words(command));
  assert.ok(command.indexOf('model_reasoning_effort="xhigh"') > command.lastIndexOf('projects."/project".trust_level="trusted"'));
  assert.deepEqual(e.asked(), [{ model: "gpt-6.1-sol", effort: "xhigh" }]);
  const log = await e.lastRun();
  assert.match(log, /\n {2}model: gpt-6\.1-sol\n {2}effort: xhigh\n/);

  await e.command("task", "run", "morning");
  const plain = e.starter.runs[1].run.command;
  assert.doesNotMatch(words(plain), / -m |model_reasoning_effort/);
  assert.deepEqual(e.asked()[1], { model: "gpt-stand-in", effort: undefined });
  assert.doesNotMatch(await e.lastRun(), /\n {2}(model|effort):/);
});

test("an effort the pinned Claude Code does not take ends the run before its agent VM, in plain words, never with its default", async (t) => {
  const e = await withQuestion(t, "claude code");
  const answer = await e.command("task", "run", "morning", "effort", "turbo");
  assert.deepEqual(answer, { ok: false, output: 'The run of "morning" ended: effort misfit (harness claude code; model null; effort turbo; efforts low, medium, high, xhigh, max).' });
  assert.equal(e.starter.runs.length, 0, "no agent VM");
  assert.equal(e.connectionEngine.mcpCalls.length, 0, "no reads either");
  assert.match(await e.lastRun(), /\n {2}model: its own\n {2}effort: turbo\n/);
});

for (const [harness, model, said] of [
  ["claude code", "claude-nope-1", "There's an issue with the selected model (claude-nope-1). It may not exist or you may not have access to it. Run --model to pick a different model."],
  ["codex", "gpt-nope", "The 'gpt-nope' model is not supported when using Codex with a ChatGPT account."],
] as const) {
  test(`${harness}: a model the vendor refuses ends the run with the harness's words for it, and no other model answers`, async (t) => {
    const e = await withQuestion(t, harness);
    e.vendor.models[harness] = harness === "codex" ? ["gpt-6.1-sol"] : ["claude-opus-5-5"];
    e.starter.script = [{ turn: "Answer." }];
    const answer = await e.command("task", "run", "morning", "model", model);
    assert.deepEqual(answer, { ok: false, output: `The run of "morning" ended: model refused (harness ${harness}; model ${model}; effort null; detail ${said}).` });
    assert.deepEqual(e.asked().map((a) => a.model), [model]);
    assert.doesNotMatch(await e.lastRun(), /answered by/);
  });
}

test("a fixed run takes no model or effort: it starts no harness", async (t) => {
  const e = await withTask(t);
  assert.deepEqual(await e.command("task", "run", "morning", "model", "claude-opus-5-5"), {
    ok: false,
    output: 'The task "morning" is a fixed run: it starts no harness, so it takes no model or effort.',
  });
  assert.deepEqual(await e.command("task", "run", "morning", "model"), { ok: false, output: "Give the task, then any of model <model> and effort <effort>: task run <task> [model <model>] [effort <effort>]" });
});

for (const harness of ["claude code", "codex"] as const) {
  test(`${harness}: a conversation resumed with another model and effort gives the new ones to the resumed session`, async (t) => {
    const e = await testEngine(t);
    const choose = async (c: { model: string; effort: string }) => assert.equal((await e.call("harness.choose", { harness, ...c, typed: true })).ok, true);
    e.connectionEngine.accounts.push(account(MAIL, "webmail", "test mailbox"));
    e.connectionEngine.operations.push(read("webmail", "newest-mails", [MAIL]));
    await e.listed();
    const file = path.join(e.home, "sign-in.json");
    writeFileSync(file, JSON.stringify(harness === "codex" ? e.vendor.codexSignIn() : e.vendor.claudeSignIn()));
    assert.equal((await e.command("sign-in", "take", harness, file)).ok, true);
    e.starter.script = [{ turn: "Noted." }];
    await choose(harness === "codex" ? { model: "gpt-6.1-sol", effort: "low" } : { model: "claude-sonnet-5-5", effort: "low" });
    const id = ((await e.call("conversation.start", {})) as any).data.conversation.id;
    const send = async (text: string) => {
      const sent = ((await e.call("conversation.send", { id, text })) as any).data;
      await until(async () => ((await e.call("run.get", { id: sent.run })) as any).data.run.outcome !== null, "the message's answer");
      return ((await e.call("run.get", { id: sent.run })) as any).data.run;
    };
    const first = await send("Hello");
    await choose(harness === "codex" ? { model: "gpt-6.2-astra", effort: "high" } : { model: "claude-opus-5-5", effort: "high" });
    const second = await send("Again");
    assert.deepEqual([first.outcome, second.outcome], [{ kind: "done" }, { kind: "done" }]);
    const [one, two] = e.starter.runs;
    const session = harness === "codex" ? two.run.command.at(-2) : two.run.command[two.run.command.indexOf("--resume") + 1];
    assert.match(session ?? "", /^[0-9a-f-]{36}$/, "the second message resumed the session");
    assert.ok(words(two.run.command).includes(harness === "codex" ? `resume ${session}` : `--resume ${session}`));
    const calls = e.vendor.calls.filter((c) => c.method === "POST" && c.signedIn);
    const effort = (body: any) => body?.output_config?.effort ?? body?.reasoning?.effort;
    assert.deepEqual(calls.map((c) => [c.body.model, effort(c.body)]), [[first.model, "low"], [second.model, "high"]]);
    assert.deepEqual([first.effort, second.effort], ["low", "high"]);
    assert.notEqual(first.model, second.model);
    assert.ok(one.run.command.length > 0);
  });
}
