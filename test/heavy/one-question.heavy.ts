import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MAIL, REDDIT, TASK as FIXED, withTask } from "../support/task.ts";
import { TOOLS_LEFT } from "../../src/codex.ts";
import { krunStarter } from "../../src/krun-starter.ts";
import { offeredTools } from "../support/codex-tools.ts";

const cache = process.env.YCE_AGENTVM ?? path.join(homedir(), ".cache/yce-agentvm");

test("Claude Code in the agent VM takes a prompt larger than one argument on its stdin and answers it in one turn", { timeout: 300_000 }, async (t) => {
  const work = mkdtempSync("/tmp/yce-1q-");
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const starter = krunStarter({ binary: path.join(cache, "bin/yce-starter"), workRoot: work });
  const task = { ...FIXED, kind: "one question", what: { steps: FIXED.what.steps, prompt: "Summarise these reads." } };
  const e = await withTask(t, task, { agentVm: { starter, image: path.join(cache, "agent-root.img") } });
  const big = "CONTENT-".repeat(40 * 1024);
  e.connectionEngine.answerRead = ({ account }) => ({ outcome: "verified", output: { said: account === MAIL ? big : "MARKER-small" } });
  e.vendor.claudeReply = () => "ANSWER-from the stand-in vendor";
  const credentials = path.join(e.home, "credentials.json");
  writeFileSync(credentials, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", credentials)).ok, true);

  const answer = await e.command("task", "run", "morning");
  const log = (await e.command("log")).output;
  t.diagnostic(log);
  t.diagnostic(JSON.stringify(e.vendor.calls.map((c) => [c.method, c.path, c.signedIn])));
  assert.deepEqual(answer, { ok: true, output: 'The run of "morning" is done. Its result: result "morning"' }, e.operatorLog.join("\n"));
  assert.match((await e.command("result", "morning")).output, /\n\nANSWER-from the stand-in vendor$/);
  assert.match(log, /\n {2}turns: 1\n/);
  assert.match(log, new RegExp(`newest-mails on ${MAIL} \\(verified\\), subreddit-top on ${REDDIT} \\(verified\\)`));

  const messages = e.vendor.calls.filter((c) => c.path === "/v1/messages" && c.signedIn);
  assert.ok(messages.length >= 1);
  const asked = JSON.stringify(messages.at(-1)!.body.messages);
  assert.ok(asked.includes(big) && asked.includes("MARKER-small"), "the reads' output reached the model");
  assert.deepEqual(messages.at(-1)!.body.tools ?? [], []);
});

test("Codex in the agent VM answers one question in one turn, offered only the tools it cannot switch off, and the log names them", { timeout: 300_000 }, async (t) => {
  const work = mkdtempSync("/tmp/yce-1q-");
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const starter = krunStarter({ binary: path.join(cache, "bin/yce-starter"), workRoot: work });
  const task = { ...FIXED, kind: "one question", what: { steps: FIXED.what.steps, prompt: "Summarise these reads." } };
  const e = await withTask(t, task, { agentVm: { starter, image: path.join(cache, "agent-root.img") } });
  e.vendor.codexReply = () => "ANSWER-from the stand-in vendor";
  const signIn = path.join(e.home, "auth.json");
  writeFileSync(signIn, JSON.stringify(e.vendor.codexSignIn()));
  assert.equal((await e.command("sign-in", "take", "codex", signIn)).ok, true);

  const answer = await e.command("task", "run", "morning");
  const log = (await e.command("log")).output;
  t.diagnostic(log);
  t.diagnostic(JSON.stringify(e.vendor.calls.map((c) => [c.method, c.path, c.signedIn])));
  assert.deepEqual(answer, { ok: true, output: 'The run of "morning" is done. Its result: result "morning"' }, e.operatorLog.join("\n"));
  assert.match((await e.command("result", "morning")).output, /\n\nANSWER-from the stand-in vendor$/);
  assert.match(log, /\n {2}turns: 1\n/);
  assert.match(log, new RegExp(`\\n  tools left: ${TOOLS_LEFT.join(", ").replaceAll(".", "\\.")}\\n`));

  const calls = e.vendor.calls.filter((c) => c.method === "POST" && c.path === "/backend-api/codex/responses" && c.signedIn);
  assert.ok(calls.length >= 1);
  for (const c of calls) {
    t.diagnostic(`offered: ${offeredTools(c.body).join(",")}`);
    assert.deepEqual(offeredTools(c.body), [...TOOLS_LEFT].sort());
    const tools = JSON.stringify([c.body?.tools, (c.body?.input ?? []).filter((i: any) => i?.type === "additional_tools")]);
    // Deferred MCP tools are only in `ALL_TOOLS`; the one `mcp__` name in the request is `exec`'s own example.
    assert.deepEqual(tools.match(/mcp__\w+/g), ["mcp__ologs__get_profile"]);
    assert.ok(offeredTools(c.body).every((n) => !/exec_command|write_stdin|view_image|web_search|image_gen|sleep|goal/.test(n)));
  }
  assert.match(JSON.stringify(calls[0]!.body.input), /CONTENT-newest-mails-3/, "the reads' output reached the model");
});
