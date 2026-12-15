import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { krunStarter } from "../../src/krun-starter.ts";
import type { ClaudeAnswer } from "../stand-ins/vendor.ts";
import { testEngine } from "../support/engine.ts";
import { account, MAIL, read } from "../support/task.ts";
import { watching } from "../support/watched-vm.ts";

const CACHE = process.env.YCE_AGENTVM ?? path.join(homedir(), ".cache/yce-agentvm");

const lastAsked = (messages: Array<{ role: string; content: unknown }>) => {
  const i = messages.findLastIndex((m) => m.role === "user" && (typeof m.content === "string" || (m.content as any[]).some((b) => b?.type === "text" && !String(b.text).startsWith("<"))));
  const asked = JSON.stringify(messages[i]?.content ?? "");
  const results = messages.slice(i + 1).filter((m) => m.role === "user" && Array.isArray(m.content) && (m.content as any[]).some((b) => b?.type === "tool_result")).length;
  return { asked, results };
};

test("Claude Code in the agent VM on a sealed home: it reads the instructions and the memory, remembers with an Undo in a clean turn, gets a card after a read, resumes from its sealed session, and nothing lies in the clear", { timeout: 900_000 }, async (t) => {
  const work = mkdtempSync("/tmp/yce-mem-");
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const starter = watching(krunStarter({ binary: path.join(CACHE, "bin/yce-starter"), workRoot: work, keep: true }));
  const e = await testEngine(t, { agentVm: { starter, image: path.join(CACHE, "agent-root.img") }, key: randomBytes(32) });
  e.connectionEngine.accounts.push(account(MAIL, "webmail", "test mailbox"));
  e.connectionEngine.operations.push(read("webmail", "newest-mails", [MAIL]));
  e.connectionEngine.answerRead = () => ({ outcome: "verified", output: { said: "Invoices go to the label Receipts." } });
  await e.listed();
  const file = path.join(e.home, "sign-in.json");
  writeFileSync(file, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", file)).ok, true);
  rmSync(file);

  const bodies: string[] = [];
  e.vendor.claudeReply = (body): ClaudeAnswer => {
    bodies.push(JSON.stringify(body));
    const { asked, results } = lastAsked(body?.messages ?? []);
    const steps: ClaudeAnswer[] = asked.includes("Remember that")
      ? [{ tool: "mcp__assistant-engine__remember", input: { text: "Prefers short answers." } }]
      : asked.includes("Read my mail")
        ? [{ tool: "mcp__connection-engine__run_read", input: { account: MAIL, operation: "newest-mails", input: {} } }, { tool: "mcp__assistant-engine__remember", input: { text: "Invoices go to the label Receipts.", account: MAIL } }]
        : [];
    return results < steps.length ? steps[results]! : "Noted.";
  };

  assert.equal((await e.call("instructions.set", { text: "Sign every answer as OWN-MARK.", base: "" })).ok, true);
  assert.equal((await e.call("memory.add", { text: "My sister FACT-ANNA lives in Utrecht.", scope: "everywhere" })).ok, true);
  assert.equal((await e.call("name.set", { name: "NAME-ZOE" })).ok, true);
  assert.equal((await e.call("city.set", { city: "CITY-HAARLEM" })).ok, true);
  assert.equal(((await e.call("conversation.start", {})) as any).data.conversation.id, 1);
  const send = async (text: string) => {
    const sent = (await e.call("conversation.send", { id: 1, text })) as any;
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const asked = Date.now();
    while (((await e.call("run.get", { id: sent.data.run })) as any).data.run.outcome === null) {
      if (Date.now() - asked > 240_000) throw new Error(`no answer in 240 s: ${JSON.stringify(e.operatorLog.slice(-5))}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    const message = ((await e.call("conversation.get", { id: 1 })) as any).data.messages.at(-1);
    assert.deepEqual(message.outcome, { kind: "done" }, JSON.stringify(message));
    return message.parts.filter((p: any) => p.now !== undefined && p.part.kind !== "action");
  };

  const [remembered] = await send("Remember that I like short answers.");
  const first = bodies.join("\n");
  assert.match(first, /OWN-MARK/, "the instructions reached the model");
  assert.match(first, /FACT-ANNA/, "the memory reached the model");
  assert.match(first, /NAME-ZOE[^]*CITY-HAARLEM|CITY-HAARLEM[^]*NAME-ZOE/, "the name and the city reached the model");
  assert.deepEqual(readdirSync(path.join(e.home, "conversations", "1")), ["session.sealed"], "between turns the session is sealed only");
  assert.deepEqual([remembered.part.kind, remembered.now], ["remembered", { remembered: "kept", text: "Prefers short answers." }]);
  assert.equal((await e.call("memory.undo", { id: remembered.part.fact })).ok, true);
  assert.deepEqual(((await e.call("memory.list")) as any).data.facts.map((f: any) => f.text), ["My sister FACT-ANNA lives in Utrecht."]);

  const [card] = await send("Read my mail and remember where invoices go.");
  assert.equal(card.part.kind, "memory proposal", "after a read, remember is a card");
  assert.equal(card.now.state, "waiting");
  assert.equal(((await e.call("memory.list")) as any).data.waiting.length, 1);
  assert.equal((await e.call("memory.accept", { id: card.part.proposal })).ok, true);
  const before = bodies.length;
  await send("Thanks.");
  assert.match(bodies.slice(before).join("\n"), /Remember that I like short answers/, "the third turn resumed the session the first two left sealed");

  assert.equal(existsSync(path.join(e.home, "memory.json")), false);
  const sealed = readFileSync(path.join(e.home, "memory.json.sealed"), "utf8");
  for (const word of ["OWN-MARK", "FACT-ANNA", "Receipts"]) assert.ok(!sealed.includes(word), word);
  for (const mark of ["FACT-ANNA", "OWN-MARK", "NAME-ZOE", "CITY-HAARLEM", "Receipts"]) {
    const inTheClear = readdirSync(e.home, { recursive: true }).map(String)
      .filter((n) => { try { return readFileSync(path.join(e.home, n)).includes(mark); } catch { return false; } });
    assert.deepEqual(inTheClear, [], `${mark} is in no file of the home in the clear: not the store, its WAL, a session or a run's folder`);
  }
  assert.ok(!e.operatorLog.some((l) => /FACT-ANNA|OWN-MARK|NAME-ZOE|CITY-HAARLEM/.test(l)));
});
