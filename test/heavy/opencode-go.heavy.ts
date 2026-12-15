import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { MAIL, REDDIT, withTask } from "../support/task.ts";
import { krunStarter } from "../../src/krun-starter.ts";
import { GO_PATHS } from "../stand-ins/vendor.ts";

const cache = process.env.YCE_AGENTVM ?? path.join(homedir(), ".cache/yce-agentvm");
const AGENT_TASK = { name: "morning", kind: "agent run", what: { prompt: "Summarise my three newest mails." }, accounts: [MAIL, REDDIT], when: "by hand" };
const NEWEST = { account: MAIL, operation: "newest-mails", input: { count: 3 } };

async function withGo(t: TestContext, model: string, effort?: string) {
  const work = mkdtempSync("/tmp/yce-go-");
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const starter = krunStarter({ binary: path.join(cache, "bin/yce-starter"), workRoot: work });
  const e = await withTask(t, AGENT_TASK, { agentVm: { starter, image: path.join(cache, "agent-root.img") } });
  const key = e.vendor.goKey();
  const file = path.join(e.home, "opencode.json");
  writeFileSync(file, JSON.stringify({ provider: "go", key }));
  assert.equal((await e.command("sign-in", "take", "opencode", file)).ok, true);
  assert.equal((await e.call("harness.choose", { harness: "opencode", model, ...(effort ? { effort } : {}), typed: true })).ok, true);
  await e.useHarness("opencode");
  return { ...e, key };
}

const results = (body: any) => JSON.stringify(body.messages ?? body.input ?? []).match(/"tool_result"|"role":"tool"|"function_call_output"/g)?.length ?? 0;

for (const { shape, model, at, header } of [
  { shape: "chat completions", model: "kimi-k3", at: GO_PATHS.chat, header: "authorization" },
  { shape: "responses", model: "gpt-6-luna", at: GO_PATHS.responses, header: "authorization" },
  { shape: "Anthropic messages", model: "minimax-m3", at: GO_PATHS.messages, header: "x-api-key" },
]) {
  test(`OpenCode in the agent VM runs an agent run on OpenCode Go's ${shape}, the key put on in its header, with both engines' tools`, { timeout: 300_000 }, async (t) => {
    const e = await withGo(t, model, "high");
    e.vendor.chatReply = (body) => {
      const n = results(body);
      if (n === 0) return { tool: "connection-engine_run_read", input: NEWEST };
      if (n === 1) return { tool: "assistant-engine_set_result", input: { markdown: "Three mails, read." } };
      return "DONE";
    };
    const answer = await e.command("task", "run", "morning");
    const log = (await e.command("log")).output;
    t.diagnostic(log);
    const calls = e.vendor.calls;
    for (const c of calls) t.diagnostic(`${c.method} ${c.path} signedIn=${c.signedIn} headers=${c.headerNames.join(",")} fields=${JSON.stringify(Object.fromEntries(Object.entries(c.body ?? {}).filter(([k]) => !["messages", "input", "tools", "system", "instructions"].includes(k))))}`);
    assert.deepEqual(answer, { ok: true, output: 'The run of "morning" is done. Its result: result "morning"' }, e.operatorLog.join("\n"));
    assert.match(log, new RegExp(`\\n  operations: newest-mails on ${MAIL} \\(verified\\), set_result \\(answered\\)\\n`));
    assert.match(log, /\n  addresses: none\n/, "the filter was asked for nothing");
    assert.match(log, new RegExp(`\\n  model: ${model}\\n  effort: high\\n`));
    assert.ok(!log.includes(e.key.slice(-24)));
    assert.equal(calls.length, 3);
    for (const c of calls) {
      assert.deepEqual([c.method, c.path, c.signedIn, c.body.model], ["POST", at, true, model], "the forwarder sent it to the shape's path at Go with the real key");
      assert.ok(c.headerNames.includes(header) && !c.headerNames.includes("x-goog-api-key"));
      assert.ok(!c.headerNames.includes(header === "x-api-key" ? "authorization" : "x-api-key"), "the key in its shape's header only");
    }
    assert.match((await e.command("result", "morning")).output, /Three mails, read\./);
  });
}

test("OpenCode in the agent VM on a model of OpenCode Go that speaks Google's API ends in its sentence, nothing reaching Go", { timeout: 300_000 }, async (t) => {
  const e = await withGo(t, "gemini-4-argon");
  const answer = await e.command("task", "run", "morning");
  t.diagnostic((await e.command("log")).output);
  assert.deepEqual(answer, { ok: false, output: `The run of "morning" ended: model not passed.` }, e.operatorLog.join("\n"));
  assert.deepEqual(e.vendor.calls, []);
});
