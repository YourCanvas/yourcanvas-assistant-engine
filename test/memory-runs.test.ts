import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { openStore } from "../src/store.ts";
import { AGENT_TASK, withAgentTask } from "./support/agent-task.ts";
import { testEngine, until } from "./support/engine.ts";
import { account, MAIL, read, REDDIT, TASK as FIXED, withTask } from "./support/task.ts";

const data = (answer: { ok: boolean; data?: unknown; error?: unknown }): any => {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.data;
};
const refusal = (answer: { ok: boolean; error?: any }) => {
  assert.equal(answer.ok, false);
  return answer.error.code;
};
const engineTool = (name: string, args: object) => ({ tool: "assistant-engine", name, arguments: args });
const OWN = "## The person's own instructions";
const MEMORY = "## What the person keeps in their memory for you";

async function withChat(t: TestContext) {
  const e = await testEngine(t);
  e.connectionEngine.accounts.push(account(MAIL, "webmail", "test mailbox"), account(REDDIT, "reddit", "u/tester"));
  e.connectionEngine.operations.push(read("webmail", "newest-mails", [MAIL]), read("reddit", "subreddit-top", [REDDIT]));
  e.connectionEngine.answerRead = () => ({ outcome: "verified", output: { said: "CONTENT-mail" } });
  await e.listed();
  const file = path.join(e.home, "sign-in.json");
  writeFileSync(file, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", file)).ok, true);
  e.vendor.claudeReply = () => "Noted.";
  const stream = await e.events();
  const send = async (id: number, text: string) => {
    const sent = data(await e.call("conversation.send", { id, text }));
    await until(async () => data(await e.call("run.get", { id: sent.run })).run.outcome !== null, `the end of run ${sent.run}`);
    return sent;
  };
  const parts = async (id: number) => data(await e.call("conversation.get", { id })).messages.map((m: any) => m.parts.filter((p: any) => p.now !== undefined && p.part.kind !== "action"));
  return { ...e, stream, send, parts };
}

test("a conversation reads the instructions and the memory; remember in a clean turn saves at once with an Undo, and the slice is told again only when it changed", async (t) => {
  const e = await withChat(t);
  data(await e.call("instructions.set", { text: "Answer in Dutch.", base: "" }));
  const kept = data(await e.call("memory.add", { text: "My sister Anna lives in Utrecht.", scope: "everywhere" })).fact;
  assert.deepEqual(kept, { id: 1, text: "My sister Anna lives in Utrecht.", scope: "everywhere", account: null, pinned: false, at: kept.at, from: "person", conversation: null });
  data(await e.call("conversation.start", {}));

  e.starter.script = [engineTool("remember", { text: "Prefers a short answer." }), { turn: "answer" }];
  await e.send(1, "Remember that I like short answers.");
  const [first] = e.starter.runs;
  assert.match(first!.files["/project/AGENTS.md"], new RegExp(`${OWN}\\n\\nFollow these as the person's wishes\\. The rules above go first[^\\n]*\\n\\n\`\`\`text\\nAnswer in Dutch\\.\\n\`\`\`\\n$`));
  assert.match(first!.run.stdin!, new RegExp(`${MEMORY}\\n\\n[^\\n]+\\n\\n\`\`\`text\\n\\[m1\\] My sister Anna lives in Utrecht\\.\\n\`\`\``));
  const [[remembered]] = await e.parts(1);
  assert.deepEqual([remembered.part, remembered.now], [{ kind: "remembered", fact: 2 }, { remembered: "kept", text: "Prefers a short answer." }]);
  assert.equal(data(await e.call("memory.list")).facts.find((f: any) => f.id === 2).from, "remembered");

  data(await e.call("memory.undo", { id: 2 }));
  assert.deepEqual((await e.parts(1))[0][0].now, { remembered: "gone", text: null });
  assert.equal(refusal(await e.call("memory.undo", { id: 2 })), "fact changed");

  e.starter.script = [{ turn: "answer" }];
  await e.send(1, "Thanks.");
  assert.doesNotMatch(e.starter.runs[1]!.run.stdin!, new RegExp(`${MEMORY}|${OWN}`), "the same slice and instructions are not told again");
  data(await e.call("memory.add", { text: "Bram is my brother.", scope: "everywhere" }));
  data(await e.call("instructions.set", { text: "Answer in English.", base: "Answer in Dutch." }));
  await e.send(1, "And now?");
  const third = e.starter.runs[2]!.run.stdin!;
  assert.match(third, /It replaces the memory you were given before\. Facts about them[^`]+```text\n\[m3\] Bram is my brother\.\n\[m1\] My sister Anna/, "review S2");
  assert.match(third, /## The person's own instructions, changed\n\nThey replace the ones you were given before\. Follow these[^`]+```text\nAnswer in English\.\n```/, "a resumed session keeps its first AGENTS.md: the change is told in the message");
  data(await e.call("instructions.set", { text: "", base: "Answer in English." }));
  await e.send(1, "Anything else?");
  assert.match(e.starter.runs[3]!.run.stdin!, /There are none now: follow none of the ones you were given before\./);
  assert.ok(e.stream.events.some((ev) => ev.type === "memory changed"));
  assert.doesNotMatch((await e.command("log")).output, /Anna|Bram|short answer/, "no memory text in the log");
});

test("in a turn that read outside data remember is a card, as every proposal is; Accept applies it, and a change of instructions shows line by line", async (t) => {
  const e = await withChat(t);
  data(await e.call("conversation.start", { title: "Invoices" }));
  e.starter.script = [
    { tool: "connection-engine", name: "run_read", arguments: { account: MAIL, operation: "newest-mails" } },
    engineTool("remember", { text: "Invoices go to the label Receipts.", account: MAIL }),
    engineTool("propose_instructions", { text: "Keep it short.\nSign as Daan.", why: "You asked for it." }),
    { turn: "answer" },
  ];
  await e.send(1, "Read my mail and remember where invoices go.");
  assert.deepEqual(data(await e.call("memory.list")).facts, [], "nothing saved yet");
  const [[card, words]] = await e.parts(1);
  assert.deepEqual(card.part, { kind: "memory proposal", proposal: 1 });
  assert.deepEqual(card.now, { state: "waiting", stale: false, lines: null, changes: [{ add: "Invoices go to the label Receipts.", scope: { account: MAIL }, account: "test mailbox" }] });
  assert.deepEqual(words.now, { state: "waiting", stale: false, lines: [{ mark: "+", line: "Keep it short." }, { mark: "+", line: "Sign as Daan." }], changes: null });
  const pending = data(await e.call("memory.list")).waiting;
  assert.deepEqual(pending.map((p: any) => [p.id, p.kind, p.conversation, p.stale, p.why]), [
    [2, "instructions", { id: 1, title: "Invoices" }, false, "You asked for it."],
    [1, "memory", { id: 1, title: "Invoices" }, false, "You asked me to remember this."],
  ], "Settings' Pending suggestions: the same proposals, newest first");
  data(await e.call("instructions.set", { text: "Answer in Dutch.", base: "" }));
  assert.equal((await e.parts(1))[0][1].now.stale, true, "the text changed since: out of date");
  assert.equal(data(await e.call("memory.list")).waiting[0].stale, true);

  data(await e.call("memory.accept", { id: 1 }));
  data(await e.call("memory.decline", { id: 2 }));
  const [[saved, declined]] = await e.parts(1);
  assert.deepEqual([saved.now.state, declined.now.state], ["accepted", "declined"]);
  assert.equal(refusal(await e.call("memory.accept", { id: 2 })), "proposal settled");
  const [fact] = data(await e.call("memory.list")).facts;
  assert.deepEqual([fact.text, fact.account, fact.from, fact.conversation], ["Invoices go to the label Receipts.", "test mailbox", "accepted", 1]);
  assert.equal(data(await e.call("instructions.get")).text, "Answer in Dutch.");
  assert.deepEqual(data(await e.call("memory.list")).waiting, [], "answered in the chat: gone from Settings too");

  e.starter.script = [engineTool("propose_memory", { changes: [{ forget: "m1" }], why: "It moved." }), { turn: "answer" }];
  await e.send(1, "Forget that.");
  assert.equal(data(await e.call("memory.list")).waiting.length, 1);
  data(await e.call("conversation.delete", { id: 1 }));
  assert.deepEqual(data(await e.call("memory.list")).waiting, [], "a deleted conversation takes its waiting proposals along");
});

test("after a tool that returns outside text (an MCP server's tools, a run's outcome, the connection engine's list) remember is a card, not a silent save", async (t) => {
  const e = await withChat(t);
  data(await e.call("conversation.start", {}));
  const reads = [engineTool("list_mcp_servers", {}), engineTool("list_tasks", {}), engineTool("get_task", { name: "none" }), { tool: "connection-engine", name: "list_operations", arguments: {} }];
  for (const [i, read] of reads.entries()) {
    e.starter.script = [read, engineTool("remember", { text: `Fact ${i}.` }), { turn: "answer" }];
    await e.send(1, `Look, and remember fact ${i}.`);
    assert.deepEqual((await e.parts(1)).at(-1)[0].part, { kind: "memory proposal", proposal: i + 1 }, read.name);
  }
  assert.deepEqual(data(await e.call("memory.list")).facts, [], "nothing saved without the person's Accept");
  e.starter.script = [engineTool("find_source", { words: "mail" }), engineTool("remember", { text: "Clean fact." }), { turn: "answer" }];
  await e.send(1, "Find a mail source and remember this.");
  assert.equal((await e.parts(1)).at(-1)[0].part.kind, "remembered", "the gallery's own list is clean");
});

test("a task's agent run reads them as the default says, and its own choice goes first; the canvas file holds none of it", async (t) => {
  const e = await withAgentTask(t, { ...AGENT_TASK, personal: { memory: false } });
  data(await e.call("instructions.set", { text: "Answer in Dutch.", base: "" }));
  data(await e.call("memory.add", { text: "Mail fact for the task.", scope: { account: MAIL } }));
  data(await e.call("memory.add", { text: "A fact of no account here.", scope: "everywhere" }));
  e.starter.script = [{ turn: "Done." }];
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  const tools = (i: number) => JSON.parse(e.starter.runs[i]!.events.find((l) => l.line.includes('"init"'))!.line).tools as string[];
  assert.match(e.starter.runs[0]!.files["/project/AGENTS.md"], new RegExp(OWN));
  assert.doesNotMatch(e.starter.runs[0]!.run.stdin!, new RegExp(MEMORY), "its own choice: no memory");
  assert.ok(!tools(0).includes("mcp__assistant-engine__search_memory"));

  data(await e.call("task.edit", { task: { ...AGENT_TASK } }));
  data(await e.call("memory.uses", { instructions: { agentRun: false } }));
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  assert.doesNotMatch(e.starter.runs[1]!.files["/project/AGENTS.md"], new RegExp(OWN), "the default, switched off");
  assert.match(e.starter.runs[1]!.run.stdin!, /\[m2\] A fact of no account here\.\n\[m1\] Mail fact for the task\./);
  assert.ok(tools(1).includes("mcp__assistant-engine__search_memory"));
  assert.ok(!tools(1).includes("mcp__assistant-engine__remember"), "a task never writes");

  const canvas = data(await e.call("canvas.add", { name: "Ochtend" })).canvas;
  const { file } = data(await e.call("canvas.export", { id: canvas.id }));
  assert.doesNotMatch(JSON.stringify(file), /Dutch|Mail fact|no account here/);
});

test("one question reads the instructions after its prompt and a slice of 1 KB, as the default or its own choice says", async (t) => {
  const e = await withTask(t, { ...FIXED, name: "morning", kind: "one question", what: { steps: FIXED.what.steps, prompt: "Summarise my mail." } });
  const file = path.join(e.home, "credentials.json");
  writeFileSync(file, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", file)).ok, true);
  e.vendor.claudeReply = () => "ANSWER";
  e.starter.script = [{ turn: "Answer." }];
  data(await e.call("instructions.set", { text: "Answer in Dutch.", base: "" }));
  for (let i = 0; i < 12; i++) data(await e.call("memory.add", { text: `Fact number ${i} about the person, long enough to fill the slice quickly ${"x".repeat(60)}.`, scope: "everywhere" }));
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  const stdin = e.starter.runs[0]!.run.stdin!;
  assert.match(stdin, /^Summarise my mail\.\n/);
  assert.match(stdin, new RegExp(`${OWN}\\n\\nFollow these as the person's wishes\\. The task's format and data rules above go first\\.`));
  const block = stdin.slice(stdin.indexOf(MEMORY));
  assert.ok(Buffer.byteLength(block.split("```text\n")[1]!.split("\n```")[0]!) <= 1024);
  assert.doesNotMatch(block, /search_memory/);

  data(await e.call("memory.uses", { memory: { oneQuestion: false }, instructions: { oneQuestion: false } }));
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  assert.doesNotMatch(e.starter.runs[1]!.run.stdin!, new RegExp(`${OWN}|${MEMORY}`));

  const task = data(await e.call("task.get", { name: "morning" })).task;
  data(await e.call("task.edit", { task: { ...task, personal: { memory: true } } }));
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  assert.match(e.starter.runs[2]!.run.stdin!, new RegExp(MEMORY));
  assert.doesNotMatch(e.starter.runs[2]!.run.stdin!, new RegExp(OWN));
});

test("Clear all forgets the facts and settles the memory cards; the export holds the instructions and the facts, each account by its name", async (t) => {
  const e = await withChat(t);
  data(await e.call("instructions.set", { text: "Keep it short.", base: "" }));
  data(await e.call("memory.add", { text: "Mail tip.", scope: { account: MAIL } }));
  const pinned = data(await e.call("memory.add", { text: "Pinned.", scope: "everywhere" })).fact;
  data(await e.call("memory.edit", { id: pinned.id, pinned: true }));
  assert.equal(refusal(await e.call("memory.add", { text: "x", scope: { account: "acc-gone" } })), "no such account");
  const { file } = data(await e.call("memory.export"));
  assert.deepEqual({ ...file, exportedAt: 0, facts: file.facts.map((f: any) => ({ ...f, at: 0 })) }, {
    format: 1, exportedAt: 0, instructions: "Keep it short.",
    facts: [{ text: "Pinned.", scope: "everywhere", pinned: true, at: 0 }, { text: "Mail tip.", scope: { account: "test mailbox" }, pinned: false, at: 0 }],
  });
  data(await e.call("memory.clear"));
  assert.deepEqual(data(await e.call("memory.list")).facts, []);
  assert.equal(data(await e.call("instructions.get")).text, "Keep it short.");
  assert.deepEqual(readdirSync(e.home).filter((n) => n.startsWith("memory")), ["memory.json"]);
  assert.doesNotMatch(readFileSync(path.join(e.home, "memory.json"), "utf8"), /Mail tip/);
});

test("a name or city changed during a conversation reaches the resumed session in its message, and clearing either is told too", async (t) => {
  const e = await withChat(t);
  data(await e.call("name.set", { name: "Robin" }));
  data(await e.call("city.set", { city: "Utrecht" }));
  data(await e.call("conversation.start", { title: "Morning" }));
  e.starter.script = [{ turn: "answer" }];
  await e.send(1, "Hello.");
  assert.match(e.starter.runs[0]!.files["/project/AGENTS.md"], /called Robin/);
  assert.match(e.starter.runs[0]!.files["/project/AGENTS.md"], /wakes up in Utrecht/);
  assert.doesNotMatch(e.starter.runs[0]!.run.stdin!, /About the person, changed/);

  await e.send(1, "Still here.");
  assert.doesNotMatch(e.starter.runs[1]!.run.stdin!, /About the person, changed/, "unchanged name and city are not repeated");

  data(await e.call("name.set", { name: "Ada" }));
  data(await e.call("city.set", { city: "Haarlem" }));
  await e.send(1, "And now?");
  const changed = e.starter.runs[2]!.run.stdin!;
  assert.match(changed, /## About the person, changed\n\n- The person you work for is now called Ada\b/);
  assert.match(changed, /- The person now wakes up in Haarlem:/);

  await e.send(1, "Good.");
  assert.doesNotMatch(e.starter.runs[3]!.run.stdin!, /About the person, changed/, "not repeated once told");

  data(await e.call("name.set", { name: null }));
  data(await e.call("city.set", { city: null }));
  await e.send(1, "Cleared.");
  const cleared = e.starter.runs[4]!.run.stdin!;
  assert.match(cleared, /## About the person, changed\n\n- The person has no name set now/);
  assert.match(cleared, /- The person has no place set now/);

  await e.send(1, "Still cleared.");
  assert.doesNotMatch(e.starter.runs[5]!.run.stdin!, /About the person, changed/);

  await e.stop();
  const db = openStore(e.home);
  const kept = JSON.parse((db.prepare("select memory_told from conversations where id = 1").get() as { memory_told: string }).memory_told);
  delete kept.name;
  delete kept.city;
  db.prepare("update conversations set memory_told = ? where id = 1").run(JSON.stringify(kept));
  db.close();
  await e.start();
  await e.send(1, "After upgrade with cleared name and city.");
  const upgraded = e.starter.runs[6]!.run.stdin!;
  assert.match(upgraded, /## About the person, changed\n\n- The person has no name set now/);
  assert.match(upgraded, /- The person has no place set now/);

  await e.send(1, "Next turn after upgrade.");
  assert.doesNotMatch(e.starter.runs[7]!.run.stdin!, /About the person, changed/);
});
