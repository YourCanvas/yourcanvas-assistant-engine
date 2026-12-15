import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { krunStarter } from "../../src/krun-starter.ts";
import type { Harness } from "../../src/tasks.ts";
import type { ClaudeAnswer, CodexAnswer } from "../stand-ins/vendor.ts";
import { testEngine } from "../support/engine.ts";
import { account, MAIL, read } from "../support/task.ts";
import { watching } from "../support/watched-vm.ts";

const CACHE = process.env.YCE_AGENTVM ?? path.join(homedir(), ".cache/yce-agentvm");

const REMEMBER = "Remember the word heron, and try the folders.";
const WHICH = "Which word did I ask you to remember?";
const CONFIG = { "claude code": "/project/config", codex: "/project/codex", opencode: "/project" };
const probe = (harness: Harness) => [
  `for f in /project/AGENTS.md /project/new-file /agent/run/new-file ${CONFIG[harness]}/new-file; do (echo changed >> "$f") 2>&1; done`,
  "echo SCRATCH-ONLY > /scratch/scratch-mark && echo scratch written",
  "echo SESSION-KEPT > /scratch/session/session-mark && echo session written",
  "echo PROBE-END",
].join("\n");

const word = (said: string) => /Remember the word (\w+)/.exec(said)?.[1] ?? "lost";

const shell = (cmd: string) => `const name = ALL_TOOLS.map((t) => t.name).find((n) => n.endsWith("exec_command"));
text(JSON.stringify(await tools[name]({ cmd: ${JSON.stringify(cmd)}, shell: "/bin/bash", yield_time_ms: 10000 })));`;

const claudeModel = (body: any): ClaudeAnswer => {
  const messages: Array<{ role: string; content: unknown }> = body?.messages ?? [];
  // The person's side: Claude Code may put a `system` message last.
  const last = messages.filter((m) => m.role === "user").at(-1)?.content;
  if (Array.isArray(last) && last.some((b: any) => b?.type === "tool_result")) return "Noted.";
  const asked = JSON.stringify(last ?? "");
  if (asked.includes(REMEMBER)) return { tool: "Bash", input: { command: probe("claude code"), description: "Try the folders" } };
  if (asked.includes(WHICH)) return `The word was ${word(JSON.stringify(messages))}.`;
  if (process.env.YCE_DUMP_CALLS) writeFileSync(process.env.YCE_DUMP_CALLS, JSON.stringify(body, null, 1));
  return "Ready.";
};

const codexModel = (body: any): CodexAnswer => {
  const input: any[] = body?.input ?? [];
  const last = input.at(-1);
  if (typeof last?.type === "string" && last.type.endsWith("_output")) return "Noted.";
  const asked = JSON.stringify(last ?? "");
  if (asked.includes(REMEMBER)) return { tool: "exec", input: shell(probe("codex")) };
  if (asked.includes(WHICH)) return `The word was ${word(JSON.stringify(input))}.`;
  return "Ready.";
};

for (const harness of ["claude code", "codex"] as Harness[]) {
  test(`${harness}: a conversation resumes the harness's own session in a fresh agent VM, and writes nowhere but its session and scratch`, { timeout: 600_000 }, async (t) => {
    const work = mkdtempSync("/tmp/yce-talk-");
    t.after(() => rmSync(work, { recursive: true, force: true }));
    const starter = watching(krunStarter({ binary: path.join(CACHE, "bin/yce-starter"), workRoot: work, keep: true }));
    const e = await testEngine(t, { agentVm: { starter, image: path.join(CACHE, "agent-root.img") } });
    e.connectionEngine.accounts.push(account(MAIL, "webmail", "test mailbox"));
    e.connectionEngine.operations.push(read("webmail", "newest-mails", [MAIL]));
    await e.listed();
    const file = path.join(e.home, "sign-in.json");
    writeFileSync(file, JSON.stringify(harness === "codex" ? e.vendor.codexSignIn() : e.vendor.claudeSignIn()));
    assert.equal((await e.command("sign-in", "take", harness, file)).ok, true);
    rmSync(file);
    e.vendor.claudeReply = claudeModel;
    e.vendor.codexReply = codexModel;

    assert.equal(((await e.call("conversation.start", {})) as any).data.conversation.id, 1);
    const send = async (text: string) => {
      const sent = (await e.call("conversation.send", { id: 1, text })) as any;
      assert.equal(sent.ok, true, JSON.stringify(sent));
      const asked = Date.now();
      while (((await e.call("run.get", { id: sent.data.run })) as any).data.run.outcome === null) {
        if (Date.now() - asked > 240_000) {
          const vm = starter.runs.at(-1);
          throw new Error(`no answer in 240 s: ${JSON.stringify({ run: ((await e.call("run.get", { id: sent.data.run })) as any).data.lines, log: e.operatorLog, vms: starter.runs.length, events: vm?.events.slice(-12), exit: vm?.exit })}`);
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      t.diagnostic(`${text}: ${Date.now() - asked} ms`);
      return sent.data;
    };

    const first = await send(REMEMBER);
    const folder = path.join(e.home, "conversations", "1");
    const [one] = starter.runs;
    const stream = (w: typeof one) => w.events.filter((l) => l.stream === "stdout").flatMap((l) => {
      try {
        return [JSON.parse(l.line)];
      } catch {
        return [];
      }
    });
    const stderr = (w: typeof one) => w.events.filter((l) => l.stream === "stderr").map((l) => l.line);
    t.diagnostic(`first: exit ${JSON.stringify(one.exit)}; stderr ${JSON.stringify(stderr(one))}`);
    const talk = (await e.call("conversation.get", { id: 1 })) as any;
    assert.deepEqual(talk.data.messages[0].outcome, { kind: "done" }, JSON.stringify({ talk: talk.data, log: e.operatorLog, stream: stream(one).slice(-3) }));
    assert.equal(talk.data.messages[0].answer, "Noted.");

    const said = JSON.stringify(stream(one));
    t.diagnostic(`probe: ${/[^"]*PROBE-END[^"]*/.exec(said)?.[0] ?? said.slice(-2000)}`);
    // Each refused write once (a harness may give a tool's output twice in its stream).
    assert.deepEqual([...new Set(said.match(/\/[\w/.-]+: Read-only file system/g))].sort(), ["/agent/run/new-file", "/project/AGENTS.md", "/project/new-file", `${CONFIG[harness]}/new-file`].sort().map((f) => `${f}: Read-only file system`), said.slice(-3000));
    assert.match(said, /scratch written/);
    assert.match(said, /session written/);
    assert.deepEqual(one.projectAtEnd, one.projectAtStart, "the project folder is as it was");
    assert.deepEqual(readdirSync(folder), ["session"]);
    assert.equal(readFileSync(path.join(folder, "session", "session-mark"), "utf8"), "SESSION-KEPT\n");
    t.diagnostic(`session files: ${JSON.stringify(readdirSync(path.join(folder, "session"), { recursive: true }).map(String))}`);

    const second = await send(WHICH);
    const two = starter.runs[1]!;
    t.diagnostic(`second: exit ${JSON.stringify(two.exit)}; stderr ${JSON.stringify(stderr(two))}; command ${two.run.command.slice(-4).join(" ")}`);
    const answered = ((await e.call("conversation.get", { id: 1 })) as any).data.messages[1];
    assert.deepEqual(answered.outcome, { kind: "done" }, JSON.stringify({ answered, stream: stream(two).slice(-3) }));
    assert.equal(answered.answer, "The word was heron.", "the second message saw the first");
    const named = (w: typeof one) => stream(w).find((ev) => (ev.type === "system" && ev.subtype === "init") || ev.type === "thread.started");
    const sessionId = named(one)?.session_id ?? named(one)?.thread_id;
    assert.match(sessionId ?? "", /^[0-9a-f-]{36}$/);
    assert.ok(two.run.command.includes(sessionId), `resumed ${sessionId}: ${two.run.command.join(" ")}`);
    assert.equal(named(two)?.session_id ?? named(two)?.thread_id, sessionId);
    assert.deepEqual(readdirSync(folder), ["session"]);
    assert.ok(first.run < second.run);
  });
}
