import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PROPOSE_TASK } from "../../src/engine-tools.ts";
import { krunStarter } from "../../src/krun-starter.ts";
import { TASK_SCHEMA } from "@yourcanvas/protocol/widget/tasks";
import type { Harness } from "../../src/tasks.ts";
import type { ClaudeAnswer, CodexAnswer } from "../stand-ins/vendor.ts";
import { testEngine } from "../support/engine.ts";
import { account, read, REDDIT } from "../support/task.ts";

const CACHE = process.env.YCE_AGENTVM ?? path.join(homedir(), ".cache/yce-agentvm");
const ASK = "Every day at 09:30, get me a summary of what people are talking about on r/nederland.";
const TASK = {
  name: "nederland summary",
  kind: "one question",
  what: {
    steps: [
      { id: "top", account: REDDIT, operation: "subreddit-top", input: { subreddit: "nederland" } },
      { id: "comments", account: REDDIT, operation: "comments", input: { post: { $item: "id" } }, each: { $from: "top", items: "posts", limit: 3, orderBy: { field: "comments", dir: "desc" } } },
    ],
    prompt: "Summarise what people are talking about, in a few bullets.",
  },
  accounts: [REDDIT],
  when: { rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=30", timeZone: "Europe/Amsterdam" },
};
const ARGS = { change: "new", task: TASK };

const claudeModel = (body: any): ClaudeAnswer => {
  const last = (body?.messages ?? []).filter((m: any) => m.role === "user").at(-1)?.content;
  if (Array.isArray(last) && last.some((b: any) => b?.type === "tool_result")) return "Proposed a one question task.";
  if (!JSON.stringify(last ?? "").includes(ASK)) return "Ready.";
  const tool = (body.tools ?? []).find((t: any) => String(t.name).endsWith("propose_task"));
  return tool ? { tool: tool.name, input: ARGS } : "There is no propose_task.";
};

const PROPOSE = `const t = ALL_TOOLS.find((t) => t.name.endsWith("propose_task"));
text(JSON.stringify({ listed: t, answer: t ? await tools[t.name](${JSON.stringify(ARGS)}) : null }));`;

const codexModel = (body: any): CodexAnswer => {
  const last = (body?.input ?? []).at(-1);
  if (typeof last?.type === "string" && last.type.endsWith("_output")) return "Proposed a one question task.";
  return JSON.stringify(last ?? "").includes(ASK) ? { tool: "exec", input: PROPOSE } : "Ready.";
};

for (const harness of ["claude code", "codex"] as Harness[]) {
  test(`${harness} takes propose_task with the task schema as its input, and its call keeps a task proposal`, { timeout: 600_000 }, async (t) => {
    const work = mkdtempSync("/tmp/yce-propose-");
    t.after(() => rmSync(work, { recursive: true, force: true }));
    const starter = krunStarter({ binary: path.join(CACHE, "bin/yce-starter"), workRoot: work });
    const e = await testEngine(t, { agentVm: { starter, image: path.join(CACHE, "agent-root.img") } });
    e.connectionEngine.accounts.push(account(REDDIT, "reddit", "u/tester"));
    e.connectionEngine.operations.push(read("reddit", "subreddit-top", [REDDIT]), read("reddit", "comments", [REDDIT]));
    await e.listed();
    const file = path.join(e.home, "sign-in.json");
    writeFileSync(file, JSON.stringify(harness === "codex" ? e.vendor.codexSignIn() : e.vendor.claudeSignIn()));
    assert.equal((await e.command("sign-in", "take", harness, file)).ok, true);
    rmSync(file);
    e.vendor.claudeReply = claudeModel;
    e.vendor.codexReply = codexModel;

    assert.equal(((await e.call("conversation.start", {})) as any).data.conversation.id, 1);
    const sent = (await e.call("conversation.send", { id: 1, text: ASK })) as any;
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const asked = Date.now();
    while (((await e.call("run.get", { id: sent.data.run })) as any).data.run.outcome === null) {
      if (Date.now() - asked > 240_000) throw new Error(`no answer in 240 s: ${JSON.stringify(e.operatorLog)}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    const message = ((await e.call("conversation.get", { id: 1 })) as any).data.messages[0];
    assert.deepEqual(message.outcome, { kind: "done" }, JSON.stringify({ message, log: e.operatorLog }));
    assert.equal(message.answer, "Proposed a one question task.");

    const calls = e.vendor.calls.filter((c) => c.body && !c.upgrade).map((c) => c.body);
    if (harness === "claude code") {
      const listed = calls.flatMap((b) => b.tools ?? []).find((tool: any) => String(tool.name).endsWith("propose_task"));
      assert.deepEqual(listed?.input_schema, PROPOSE_TASK.inputSchema);
    } else {
      const texts = calls.flatMap((b) => b.input ?? []).filter((i: any) => String(i?.type).endsWith("_output"))
        .flatMap((i: any) => (Array.isArray(i.output) ? i.output.map((o: any) => o?.text ?? "") : [String(i.output)]));
      const listed = JSON.parse(texts.find((x: string) => x.startsWith('{"listed"')) ?? "{}").listed;
      t.diagnostic(`codex's propose_task: ${listed?.description}`);
      // Codex shrinks a tool's schema over 5,000 bytes and gives `when` as unknown: its words are in the description.
      for (const words of [TASK_SCHEMA.properties.kind.description, TASK_SCHEMA.properties.what.description, TASK_SCHEMA.properties.when.description]) assert.ok(listed?.description.includes(words), words);
    }
    const proposals = await e.command("proposal");
    assert.match(proposals.output, /^Task proposal 1, from run 1 of "conversation 1", .*: a new task "nederland summary"\.$/m, proposals.output);
    const kept = ((await e.call("proposal.list")) as any).data.proposals[0].task.what.steps;
    assert.deepEqual(kept, TASK.what.steps, "the steps, their reference and each, as the model gave them");
  });
}
