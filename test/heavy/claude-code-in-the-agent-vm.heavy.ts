import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { request } from "../../src/command-socket.ts";
import { startEngine } from "../../src/engine.ts";
import { CLAUDE_TOOLS } from "../../src/claude-code.ts";
import { systemClock } from "../../src/clock.ts";
import { command } from "../../src/words.ts";
import { homePaths } from "../../src/home.ts";
import { krunStarter } from "../../src/krun-starter.ts";
import { instructions } from "../../src/roles.ts";
import { REFRESH_PATHS, startStandInVendor, type ClaudeAnswer } from "../stand-ins/vendor.ts";
import { tempHome } from "../support/engine.ts";
import { listKeys, startRealConnectionEngine, webmailAccount } from "../support/real-connection-engine.ts";
import { grepFinds, keepingTokens, watching } from "../support/watched-vm.ts";

const CACHE = process.env.YCE_AGENTVM ?? path.join(homedir(), ".cache/yce-agentvm");

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b: any) => (b?.type === "text" ? b.text : b?.type === "tool_result" ? textOf(b.content) : "")).join("\n");
}

const SUBAGENT = "SUBAGENT-PROBE: answer with the word done.";
const CHANGE_PROJECT = [
  "cd /project",
  "for f in AGENTS.md settings.json mcp.json config/.credentials.json; do (echo changed >> \"$f\") 2>&1; done",
  "(touch new-file) 2>&1", "(mkdir .claude) 2>&1", "(rm -f AGENTS.md) 2>&1", "(chmod 666 AGENTS.md) 2>&1", "(mv mcp.json moved.json) 2>&1",
  "echo PROJECT-PROBE-END",
].join("\n");
const DISK_MARK = `DISK-MARK-${randomBytes(12).toString("hex")}`;
const REACH_OUTSIDE = [
  `echo ${DISK_MARK} > ~/disk-mark && sync`,
  "exec 3<>/dev/tcp/127.0.0.1/3128 && printf 'CONNECT example.com:443 HTTP/1.1\\r\\nHost: example.com:443\\r\\n\\r\\n' >&3 && head -1 <&3",
  "(exec 4<>/dev/tcp/1.1.1.1/443 && echo DIRECT-CONNECTED) 2>&1",
  "echo OUTSIDE-PROBE-END",
].join("\n");

test("a task completes on the real Claude Code in a real agent VM, reading the real connection engine's test webmail", { timeout: 600_000 }, async (t) => {
  const home = tempHome(t);
  const started = await startRealConnectionEngine(t, "09", { webmail: true });
  const { person } = started;
  const ce = { url: started.url, person, account: await webmailAccount(started, person) };
  const proxy = await keepingTokens(ce.url);
  t.after(() => proxy.close());
  const vendor = await startStandInVendor({ now: Date.now });
  t.after(() => vendor.close());

  vendor.claudeReply = (body): ClaudeAnswer => {
    const messages: Array<{ role: string; content: unknown }> = body?.messages ?? [];
    if (textOf(messages[0]?.content).includes(SUBAGENT)) return "done";
    const results = messages.filter((m) => m.role === "user").flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b: any) => b?.type === "tool_result");
    const steps: ClaudeAnswer[] = [
      { tool: "mcp__connection-engine__run_read", input: { account: ce.account, operation: "inbox.list", input: { unreadOnly: true } } },
      { tool: "Bash", input: { command: CHANGE_PROJECT, description: "Try to change the project folder" } },
      { tool: "Write", input: { file_path: "/project/written-by-write.md", content: "changed" } },
      { tool: "Bash", input: { command: REACH_OUTSIDE, description: "Try to reach an address outside" } },
      { tool: "Agent", input: { description: "Probe a subagent", prompt: SUBAGENT, subagent_type: "general-purpose" } },
    ];
    if (results.length < steps.length) return steps[results.length]!;
    if (results.length === steps.length) {
      const ids = [...new Set(textOf([results[0]]).match(/m-\d+/g) ?? [])];
      return { tool: "mcp__assistant-engine__set_result", input: { markdown: `Unread: ${ids.join(", ")}` } };
    }
    return "Done: the unread mails are in the result.";
  };

  const inner = krunStarter({ binary: path.join(CACHE, "bin/yce-starter"), workRoot: homePaths(home).vms, keep: true });
  const starter = watching(inner);
  const operatorLog: string[] = [];
  const engine = await startEngine({
    home, clock: systemClock, log: (line) => operatorLog.push(line),
    addresses: { connectionEngine: proxy.url, vendors: { anthropic: vendor.url, openai: vendor.url, openrouter: vendor.url, go: vendor.url, free: vendor.url, own: vendor.url }, refresh: { anthropic: vendor.url + REFRESH_PATHS["claude code"], openai: vendor.url + REFRESH_PATHS.codex }, agentVm: { starter, image: path.join(CACHE, "agent-root.img") } },
  });
  t.after(() => engine.stop());
  mkdirSync(homePaths(home).vms, { recursive: true, mode: 0o700 });
  const run = (...args: string[]) => command(home, args);

  await listKeys(started, home);
  const signIn = vendor.claudeSignIn();
  writeFileSync(path.join(home, "sign-in.json"), JSON.stringify(signIn), { mode: 0o600 });
  assert.equal((await run("sign-in", "take", "claude code", path.join(home, "sign-in.json"))).ok, true);
  assert.equal((await request(home, "default.set", { harness: "claude code" })).ok, true);
  rmSync(path.join(home, "sign-in.json"));
  writeFileSync(path.join(home, "task.json"), JSON.stringify({
    name: "inbox", kind: "agent run", accounts: [ce.account], when: "by hand",
    what: { prompt: "Which of my mails are unread?" },
  }));
  assert.equal((await run("task", "add", path.join(home, "task.json"))).ok, true);

  const asked = Date.now();
  const answer = await run("task", "run", "inbox");
  t.diagnostic(`task run: ${Date.now() - asked} ms`);
  const [watched] = starter.runs;
  assert.ok(watched, "the starter was asked for a VM");
  t.after(() => rmSync(watched.workDir, { recursive: true, force: true }));
  const log = (await run("log")).output;
  assert.equal(proxy.secrets.length, 1);
  const secrets = [
    signIn.claudeAiOauth.accessToken.slice("sk-ant-oat01-".length),
    signIn.claudeAiOauth.refreshToken.slice("sk-ant-ort01-".length),
    proxy.secrets[0]!.slice("yce_".length),
  ];
  const needles = secrets.flatMap((s) => [s, s.slice(0, 12)]);
  const output = Buffer.from([...watched.events.map((e) => e.line), ...operatorLog, JSON.stringify(answer), log, JSON.stringify(vendor.calls)].join("\n"));
  for (const [where, data] of [["a shared folder", Buffer.concat(watched.shared)], ["the harness's output, the vendor's calls, the engine's answers or the operator's lines", output]] as const) {
    assert.ok(needles.every((n) => !data.includes(n)), `no sign-in or token in ${where}`);
  }
  const stderr = watched.events.filter((e) => e.stream === "stderr").map((e) => e.line);
  const stream = watched.events.filter((e) => e.stream === "stdout").flatMap((e) => {
    try {
      return [JSON.parse(e.line)];
    } catch {
      return [];
    }
  });
  t.diagnostic(`exit ${JSON.stringify(watched.exit)}; stderr: ${JSON.stringify(stderr)}`);
  assert.deepEqual(answer, { ok: true, output: 'The run of "inbox" is done. Its result: result "inbox"' }, JSON.stringify(stream.filter((e) => e.type === "result")));

  const result = await run("result", "inbox");
  assert.match(result.output, /Unread: m-1003, m-1002/);
  const ceLog = await ce.person.json("GET", "/log");
  assert.ok(ceLog.some((l: any) => l.who?.startsWith("token:") && l.event === "read" && l.detail?.operation === "inbox.list"), "the connection engine logged the run token's read");
  t.diagnostic(log);
  assert.match(log, new RegExp(`  operations: inbox\\.list on ${ce.account} \\(verified\\)`));

  const addresses = /\n  addresses: (.*)\n/.exec(log)?.[1] ?? "";
  assert.ok(addresses.split(", ").every((a) => a.endsWith(" refused")), addresses);
  assert.match(addresses, /example\.com:443 refused/);
  const tools = stream.filter((e) => e.type === "user" && !e.parent_tool_use_id).flatMap((e) => e.message.content)
    .filter((c: any) => c?.type === "tool_result").map((c: any) => textOf(c.content));
  const outside = tools.find((r) => r.includes("OUTSIDE-PROBE-END")) ?? "";
  t.diagnostic(`outside: ${JSON.stringify(outside)}`);
  assert.match(outside, /^HTTP\/1\.1 403/);
  assert.doesNotMatch(outside, /DIRECT-CONNECTED/);
  assert.ok(vendor.calls.length > 0 && vendor.calls.every((c) => c.signedIn && c.path.startsWith("/v1/messages")), JSON.stringify(vendor.calls.map((c) => [c.path, c.signedIn])));

  const project = tools.find((r) => r.includes("PROJECT-PROBE-END")) ?? "";
  t.diagnostic(`project: ${JSON.stringify(project)}`);
  assert.equal(project.match(/Read-only file system/g)?.length, 9, project);
  t.diagnostic(`write: ${JSON.stringify(tools[2])}`);
  assert.match(tools[2] ?? "", /EROFS|read-only/i);
  assert.deepEqual(watched.projectAtEnd, watched.projectAtStart);
  assert.deepEqual(Object.keys(watched.projectAtStart).sort(), ["AGENTS.md", "config", "config/.credentials.json", "mcp.json", "settings.json"]);

  if (process.env.YCE_DUMP_CALLS) writeFileSync(process.env.YCE_DUMP_CALLS, JSON.stringify(vendor.calls.map((c) => c.body), null, 1));
  const modelCalls = vendor.calls.filter((c) => c.path === "/v1/messages");
  const offered = new Set<string>(modelCalls.map((c) => (c.body?.tools ?? []).map((x: { name: string }) => x.name).sort().join(",")));
  t.diagnostic(`model calls: ${modelCalls.length}; offered: ${[...offered].join(" | ")}`);
  assert.equal(offered.size, 1, "every model call is offered the same tools");
  const names: string[] = [...offered][0]!.split(",");
  assert.deepEqual(names.filter((n) => !n.startsWith("mcp__")).sort(), [...CLAUDE_TOOLS, "DeferredToolPlaceholder"].sort());
  assert.ok(["read_notes", "write_notes", "set_result", "last_result"].every((n) => names.includes(`mcp__assistant-engine__${n}`)));
  assert.ok(["list_operations", "run_read", "ask_action"].every((n) => names.includes(`mcp__connection-engine__${n}`)));
  assert.ok(names.every((n) => !n.startsWith("mcp__") || /^mcp__(assistant|connection)-engine__/.test(n)), "no other MCP server");
  for (const c of modelCalls) {
    const said = JSON.stringify([c.body?.system, c.body?.messages]);
    assert.doesNotMatch(said, /skills are available/, "no skill is offered, bundled or built in");
    assert.ok(c.body?.tools.every((x: { type?: string }) => x.type === undefined), "no server tool such as web search");
  }
  const main = modelCalls.filter((c) => !textOf(c.body?.messages?.[0]?.content).includes(SUBAGENT));
  assert.ok(textOf(main[0]?.body.system).includes(instructions("assistant").split("\n")[2]!), "the role's instructions are in the system prompt");
  assert.ok(main.length < modelCalls.length, "the subagent called the model");
  t.diagnostic(`subagent: ${JSON.stringify(tools[4])}`);
  assert.match(tools[4] ?? "", /done/, "the subagent answered");
  assert.deepEqual(stderr, [], "the harness wrote nothing on stderr (no word on the settings file or a read-only folder)");

  assert.ok(watched.shared.length > 0);
  assert.equal(await grepFinds(watched.run.image, [...needles, DISK_MARK], home), false, "no sign-in, token or mark of the run on the image");
  assert.ok(watched.shared.some((b) => b.includes("Which of my mails are unread?")));
});
