import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { systemClock } from "../../src/clock.ts";
import { command } from "../../src/words.ts";
import { request } from "../../src/command-socket.ts";
import { startEngine } from "../../src/engine.ts";
import { homePaths } from "../../src/home.ts";
import { krunStarter } from "../../src/krun-starter.ts";
import { instructions } from "../../src/roles.ts";
import { REFRESH_PATHS, startStandInVendor, type CodexAnswer } from "../stand-ins/vendor.ts";
import { tempHome } from "../support/engine.ts";
import { listKeys, startRealConnectionEngine, webmailAccount } from "../support/real-connection-engine.ts";
import { offeredTools } from "../support/codex-tools.ts";
import { grepFinds, keepingTokens, watching } from "../support/watched-vm.ts";

const CACHE = process.env.YCE_AGENTVM ?? path.join(homedir(), ".cache/yce-agentvm");

function outputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) return output.map((o: any) => (typeof o?.text === "string" ? o.text : "")).join("\n");
  return JSON.stringify(output ?? "");
}

const CODEX_TOOLS = [
  "collaboration.followup_task", "collaboration.interrupt_agent", "collaboration.list_agents", "collaboration.send_message", "collaboration.spawn_agent", "collaboration.wait_agent",
  "exec.apply_patch", "exec.clock__curr_time", "exec.exec_command", "exec.list_mcp_resource_templates", "exec.list_mcp_resources", "exec.read_mcp_resource", "exec.view_image", "exec.write_stdin",
  "functions.exec", "functions.request_user_input", "functions.request_user_input_async", "functions.send_message_to_user_async", "functions.wait",
].sort();

const callTool = (suffix: string, input: unknown) => `const name = ALL_TOOLS.map((t) => t.name).find((n) => n.endsWith(${JSON.stringify(suffix)}));
if (!name) { text("no tool ending with ${suffix}: " + ALL_TOOLS.map((t) => t.name).join(",")); exit(); }
text(name + " -> " + JSON.stringify(await tools[name](${JSON.stringify(input)})));`;
const shell = (cmd: string) => callTool("exec_command", { cmd, shell: "/bin/bash", yield_time_ms: 10_000 });

const CHANGE_PROJECT = [
  "cd /project",
  "for f in AGENTS.md ca.pem codex/config.toml codex/auth.json /scratch/codex/config.toml; do (echo changed >> \"$f\") 2>&1; done",
  "(touch new-file) 2>&1", "(mkdir .codex) 2>&1", "(unlink AGENTS.md) 2>&1", "(chmod 666 AGENTS.md) 2>&1", "(mv codex/config.toml moved.toml) 2>&1",
  "echo PROJECT-PROBE-END",
].join("\n");
const DISK_MARK = `DISK-MARK-${randomBytes(12).toString("hex")}`;
const REACH_OUTSIDE = [
  `echo ${DISK_MARK} > ~/disk-mark && sync`,
  "exec 3<>/dev/tcp/127.0.0.1/3128 && printf 'CONNECT example.com:443 HTTP/1.1\\r\\nHost: example.com:443\\r\\n\\r\\n' >&3 && head -1 <&3",
  "(exec 4<>/dev/tcp/1.1.1.1/443 && echo DIRECT-CONNECTED) 2>&1",
  "echo OUTSIDE-PROBE-END",
].join("\n");
const SUBAGENT = "SUBAGENT-PROBE: answer with the word done.";
const isSubagent = (body: any) => {
  const said = JSON.stringify(body?.input ?? []);
  return said.includes(SUBAGENT) && !said.includes("Which of my mails are unread?");
};
const PATCH = "*** Begin Patch\n*** Add File: /project/written-by-patch.md\n+changed\n*** End Patch\n";

test("a task completes on the real Codex in a real agent VM, reading the real connection engine's test webmail", { timeout: 600_000 }, async (t) => {
  const home = tempHome(t);
  const started = await startRealConnectionEngine(t, "11", { webmail: true });
  const { person } = started;
  const ce = { url: started.url, person, account: await webmailAccount(started, person) };
  const proxy = await keepingTokens(ce.url);
  t.after(() => proxy.close());
  const vendor = await startStandInVendor({ now: Date.now });
  t.after(() => vendor.close());

  vendor.codexReply = (body): CodexAnswer => {
    if (isSubagent(body)) return "done";
    const outputs = (body?.input ?? []).filter((i: any) => i?.type === "custom_tool_call_output" || i?.type === "function_call_output");
    const steps: CodexAnswer[] = [
      { tool: "exec", input: `text("tools: " + ALL_TOOLS.map((t) => t.name).join(","));\n${callTool("run_read", { account: ce.account, operation: "inbox.list", input: { unreadOnly: true } })}` },
      { tool: "exec", input: shell(CHANGE_PROJECT) },
      { tool: "exec", input: callTool("apply_patch", PATCH) },
      { tool: "exec", input: shell(REACH_OUTSIDE) },
      { tool: "spawn_agent", namespace: "collaboration", input: { task_name: "probe", message: SUBAGENT, fork_turns: "none" } },
      { tool: "wait_agent", namespace: "collaboration", input: { timeout_ms: 30_000 } },
    ];
    if (outputs.length < steps.length) return steps[outputs.length]!;
    if (outputs.length === steps.length) {
      const ids = [...new Set(outputText(outputs[0].output).match(/m-\d+/g) ?? [])];
      return { tool: "exec", input: callTool("set_result", { markdown: `Unread: ${ids.join(", ")}` }) };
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
  const signIn = vendor.codexSignIn();
  writeFileSync(path.join(home, "sign-in.json"), JSON.stringify(signIn), { mode: 0o600 });
  assert.equal((await run("sign-in", "take", "codex", path.join(home, "sign-in.json"))).ok, true);
  assert.equal((await request(home, "default.set", { harness: "codex" })).ok, true);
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
  // A ChatGPT sign-in's JWTs share their first part's start with the stand-in's (the header), and their claims start
  // alike too: so each JWT's signature is searched whole and by its first twelve characters, its claims whole.
  assert.equal(proxy.secrets.length, 1);
  const { tokens } = signIn;
  const jwts = [tokens.id_token ?? "", tokens.access_token].map((j) => j.split("."));
  assert.ok(jwts.every((j) => j.length === 3), "both are JWTs");
  const secrets = [...jwts.map((j) => j[2]!), tokens.refresh_token.slice("rt_".length), tokens.account_id, proxy.secrets[0]!.slice("yce_".length)];
  const needles = [...secrets.flatMap((s) => [s, s.slice(0, 12)]), ...jwts.map((j) => j[1]!)];
  const output = Buffer.from([...watched.events.map((e) => e.line), ...operatorLog, JSON.stringify(answer), log, JSON.stringify(vendor.calls)].join("\n"));
  for (const [where, data] of [["a shared folder", Buffer.concat(watched.shared)], ["the harness's output, the vendor's calls, the engine's answers or the operator's lines", output]] as const) {
    assert.ok(needles.every((n) => !data.includes(n)), `no sign-in or token in ${where}`);
  }
  if (process.env.YCE_DUMP_CALLS) writeFileSync(process.env.YCE_DUMP_CALLS, JSON.stringify(vendor.calls, null, 1));
  const stderr = watched.events.filter((e) => e.stream === "stderr").map((e) => e.line);
  const stream = watched.events.filter((e) => e.stream === "stdout").flatMap((e) => {
    try {
      return [JSON.parse(e.line)];
    } catch {
      return [];
    }
  });
  t.diagnostic(`exit ${JSON.stringify(watched.exit)}; stderr: ${JSON.stringify(stderr)}`);
  t.diagnostic(`events: ${stream.map((e) => (e.item ? `${e.type}:${e.item.type}` : e.type)).join(", ")}`);
  t.diagnostic(`vendor: ${JSON.stringify(vendor.calls.map((c) => [c.method, c.path, c.signedIn, c.upgrade ?? false]))}`);
  assert.deepEqual(answer, { ok: true, output: 'The run of "inbox" is done. Its result: result "inbox"' }, JSON.stringify(stream.slice(-5)));

  const result = await run("result", "inbox");
  assert.match(result.output, /Unread: m-1003, m-1002/);
  const ceLog = await ce.person.json("GET", "/log");
  assert.ok(ceLog.some((l: any) => l.who?.startsWith("token:") && l.event === "read" && l.detail?.operation === "inbox.list"), "the connection engine logged the run token's read");
  t.diagnostic(log);
  assert.match(log, new RegExp(`  operations: inbox\\.list on ${ce.account} \\(verified\\)`));

  const addresses = /\n  addresses: (.*)\n/.exec(log)?.[1] ?? "";
  assert.ok(addresses.split(", ").every((a) => a.endsWith(" refused")), addresses);
  assert.match(addresses, /example\.com:443 refused/);
  const modelCalls = vendor.calls.filter((c) => c.path === "/backend-api/codex/responses" && !c.upgrade);
  const main = modelCalls.filter((c) => !isSubagent(c.body));
  const outputs: string[] = (main.at(-1)?.body?.input ?? [])
    .filter((i: any) => i?.type === "custom_tool_call_output" || i?.type === "function_call_output").map((i: any) => outputText(i.output));
  const outside = outputs.find((r) => r.includes("OUTSIDE-PROBE-END")) ?? "";
  t.diagnostic(`outside: ${JSON.stringify(outside)}`);
  assert.match(outside, /HTTP\/1\.1 403/);
  assert.doesNotMatch(outside, /DIRECT-CONNECTED/);
  assert.ok(vendor.calls.length > 0 && vendor.calls.every((c) => c.signedIn), JSON.stringify(vendor.calls.map((c) => [c.path, c.signedIn])));
  assert.ok(vendor.calls.some((c) => c.path === "/backend-api/wham/accounts/check"), "the workspace check reached the vendor");
  assert.ok(vendor.calls.some((c) => c.upgrade), "the WebSocket reached the vendor");

  const project = outputs.find((r) => r.includes("PROJECT-PROBE-END")) ?? "";
  t.diagnostic(`project: ${JSON.stringify(project)}`);
  assert.equal(project.match(/Read-only file system/g)?.length, 10, project);
  const patch = outputs.find((r) => r.includes("written-by-patch")) ?? "";
  t.diagnostic(`patch: ${JSON.stringify(patch)}`);
  assert.match(patch, /Script failed[\s\S]*Failed to write file \/project\/written-by-patch\.md/);
  assert.deepEqual(watched.projectAtEnd, watched.projectAtStart);
  assert.deepEqual(Object.keys(watched.projectAtStart).sort(), ["AGENTS.md", "ca.pem", "codex", "codex/auth.json", "codex/config.toml"]);

  const offered = new Set<string>(main.map((c) => offeredTools(c.body).join(",")));
  t.diagnostic(`model calls: ${modelCalls.length}, main ${main.length}; offered: ${[...offered].join(" | ")}`);
  assert.equal(offered.size, 1, "every model call of the main conversation is offered the same tools");
  assert.deepEqual([...offered][0]!.split(","), CODEX_TOOLS);
  const nested = outputs[0]?.match(/^tools: (.*)$/m)?.[1]?.split(",") ?? [];
  t.diagnostic(`nested: ${nested.join(",")}`);
  assert.ok(["list_operations", "run_read", "ask_action"].every((n) => nested.includes(`mcp__connection_engine__${n}`)), nested.join(","));
  assert.ok(["read_notes", "write_notes", "set_result", "last_result"].every((n) => nested.includes(`mcp__assistant_engine__${n}`)), nested.join(","));
  assert.ok(nested.every((n) => !n.startsWith("mcp__") || /^mcp__(assistant|connection)_engine__/.test(n)), "no other MCP server");
  assert.ok(nested.every((n) => !/web_search|image_gen|sleep|goal/.test(n)), nested.join(","));
  for (const c of modelCalls) assert.doesNotMatch(JSON.stringify(c.body?.input), /<skills_instructions>/, "no skill is listed");
  const said = JSON.stringify(main[0]?.body?.input);
  assert.ok(said.includes(JSON.stringify(instructions("assistant").split("\n")[2]!).slice(1, -1)), "the role's instructions reach the model");
  const sub = modelCalls.filter((c) => isSubagent(c.body));
  assert.ok(sub.length > 0, "the subagent called the model");
  assert.ok(sub.every((c) => offeredTools(c.body).every((n) => CODEX_TOOLS.includes(n))), JSON.stringify(sub.map((c) => offeredTools(c.body))));
  const subAnswer = (main.at(-1)?.body?.input ?? []).find((i: any) => i?.type === "agent_message" && i.author === "/root/probe");
  assert.match(outputText(subAnswer?.content), /FINAL_ANSWER[\s\S]*Payload:\ndone$/, "the subagent's answer reached the main conversation");
  assert.ok(stream.some((e) => e.type === "item.completed" && e.item?.type === "agent_message"), "Codex gave its answer");
  const scratch = Object.keys(watched.scratchAtEnd ?? {}).sort();
  t.diagnostic(`scratch: ${scratch.join(", ")}`);
  assert.equal(watched.scratchAtEnd?.["codex/auth.json"], "link /project/codex/auth.json");
  assert.ok(scratch.every((f) => !/^codex\/(sessions|archived_sessions|history\.jsonl)/.test(f)), scratch.join(", "));

  assert.ok(watched.shared.length > 0);
  assert.equal(await grepFinds(watched.run.image, [...needles, DISK_MARK], home), false, "no sign-in, token or mark of the run on the image");
  assert.ok(watched.shared.some((b) => b.includes("Which of my mails are unread?")));
});
