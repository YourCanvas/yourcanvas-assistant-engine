import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { MAIL, REDDIT, TASK as FIXED, withTask } from "../support/task.ts";
import { krunStarter } from "../../src/krun-starter.ts";
import { CHAT_PATH } from "../stand-ins/vendor.ts";

const cache = process.env.YCE_AGENTVM ?? path.join(homedir(), ".cache/yce-agentvm");
const MODEL = "stand-in/model";
const AGENT_TASK = { name: "morning", kind: "agent run", what: { prompt: "Summarise my three newest mails." }, accounts: [MAIL, REDDIT], when: "by hand" };
const NEWEST = { account: MAIL, operation: "newest-mails", input: { count: 3 } };

async function withOpenCode(t: TestContext, task: object, effort?: string) {
  const work = mkdtempSync("/tmp/yce-oc-");
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const starter = krunStarter({ binary: path.join(cache, "bin/yce-starter"), workRoot: work });
  const e = await withTask(t, task, { agentVm: { starter, image: path.join(cache, "agent-root.img") } });
  const key = e.vendor.chatKey();
  const file = path.join(e.home, "opencode.json");
  writeFileSync(file, JSON.stringify({ provider: "openrouter", key }));
  assert.equal((await e.command("sign-in", "take", "opencode", file)).ok, true);
  assert.equal((await e.call("harness.choose", { harness: "opencode", model: MODEL, ...(effort ? { effort } : {}), typed: true })).ok, true);
  await e.useHarness("opencode");
  const chats = () => e.vendor.calls.filter((c) => c.path === CHAT_PATH);
  return { ...e, key, chats };
}

test("OpenCode in the agent VM runs an agent run on the chosen model and effort, with both engines' tools in the log", { timeout: 300_000 }, async (t) => {
  const e = await withOpenCode(t, AGENT_TASK, "high");
  e.vendor.chatReply = (body) => {
    const results = body.messages.filter((m: any) => m.role === "tool").length;
    if (results === 0) return { tool: "connection-engine_run_read", input: NEWEST };
    if (results === 1) return { tool: "assistant-engine_set_result", input: { markdown: "Three mails, read." } };
    return "DONE";
  };
  const answer = await e.command("task", "run", "morning");
  const log = (await e.command("log")).output;
  t.diagnostic(log);
  assert.deepEqual(answer, { ok: true, output: 'The run of "morning" is done. Its result: result "morning"' }, e.operatorLog.join("\n"));
  assert.match(log, new RegExp(`\\n  operations: newest-mails on ${MAIL} \\(verified\\), set_result \\(answered\\)\\n`));
  assert.match(log, /\n  addresses: none\n/, "the filter was asked for nothing");
  assert.match(log, new RegExp(`\\n  model: ${MODEL}\\n  effort: high\\n`));
  assert.match(log, /\n  turns: 3\n/);
  assert.ok(!log.includes(e.key.slice(-24)));

  const calls = e.chats();
  assert.equal(calls.length, 3);
  for (const c of calls) {
    assert.equal(c.signedIn, true, "the forwarder put the real key on it");
    assert.equal(c.body.model, MODEL);
    assert.deepEqual(c.body.reasoning, { effort: "high" });
  }
  // Its own file and shell tools, the skill it keeps, both engines' tools, and the worktree tool that the permission
  // `edit` gives with the file tools; nothing else.
  assert.deepEqual(calls[0].body.tools.map((x: any) => x.function.name).sort(), [
    "assistant-engine_get_task", "assistant-engine_last_result", "assistant-engine_list_tasks", "assistant-engine_preview_widget", "assistant-engine_propose_task", "assistant-engine_read_notes", "assistant-engine_search_memory", "assistant-engine_set_result", "assistant-engine_write_notes",
    "connection-engine_ask_action", "connection-engine_get_action", "connection-engine_list_operations", "connection-engine_run_read",
    "edit", "glob", "grep", "opencode_worktree_remove", "read", "shell", "skill", "write",
  ]);
  assert.match(JSON.stringify(calls[0].body.messages[0]), /Working as the person's assistant/, "the role's instructions reached the model");
  assert.match((await e.command("result", "morning")).output, /Three mails, read\./);
});

test("OpenCode in the agent VM answers one question in one turn, offered only the skill tool it keeps", { timeout: 300_000 }, async (t) => {
  const task = { ...FIXED, kind: "one question", what: { steps: FIXED.what.steps, prompt: "Summarise these reads." } };
  const e = await withOpenCode(t, task);
  e.vendor.chatReply = () => "ANSWER-from the stand-in vendor";
  const answer = await e.command("task", "run", "morning");
  const log = (await e.command("log")).output;
  t.diagnostic(log);
  assert.deepEqual(answer, { ok: true, output: 'The run of "morning" is done. Its result: result "morning"' }, e.operatorLog.join("\n"));
  assert.match((await e.command("result", "morning")).output, /ANSWER-from the stand-in vendor$/);
  assert.match(log, /\n  tools left: skill\n/);
  assert.match(log, /\n  addresses: none\n/);
  const calls = e.chats();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.tools.map((x: any) => x.function.name), ["skill"]);
  assert.equal(calls[0].body.reasoning, undefined, "no effort chosen, no reasoning asked for");
  assert.match(JSON.stringify(calls[0].body.messages), /CONTENT-newest-mails/);
});

test("a shell command in the agent VM that sends model calls with the stand-in key meets the same ceiling as OpenCode", { timeout: 300_000 }, async (t) => {
  const e = await withOpenCode(t, { ...AGENT_TASK, limits: { turns: 3 } });
  const body = JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "FROM-THE-SHELL" }] });
  const command = [
    "for i in 1 2 3 4; do exec 3<>/dev/tcp/127.0.0.1/8317",
    `printf 'POST ${CHAT_PATH} HTTP/1.1\\r\\nHost: x\\r\\nAuthorization: Bearer %s\\r\\nContent-Type: application/json\\r\\nContent-Length: ${Buffer.byteLength(body)}\\r\\nConnection: close\\r\\n\\r\\n%s' "$OPENROUTER_API_KEY" '${body}' >&3`,
    "head -1 <&3; exec 3>&-; done",
  ].join("; ");
  e.vendor.chatReply = (b) => {
    if (JSON.stringify(b.messages).includes("FROM-THE-SHELL") && b.messages.length === 1) return "shell's answer";
    return b.messages.some((m: any) => m.role === "tool") ? "DONE" : { tool: "shell", input: { command, description: "calls" } };
  };
  const answer = await e.command("task", "run", "morning");
  const log = (await e.command("log")).output;
  t.diagnostic(log);
  assert.deepEqual(answer, { ok: false, output: 'The run of "morning" ended: at limit.' }, e.operatorLog.join("\n"));
  const shell = e.chats().filter((c) => JSON.stringify(c.body.messages).includes("FROM-THE-SHELL") && c.body.messages.length === 1);
  assert.equal(shell.length, 3, "the shell's fourth call never reached the vendor");
  assert.equal(e.chats().length, 4, "OpenCode's call after the shell was refused too");
});
