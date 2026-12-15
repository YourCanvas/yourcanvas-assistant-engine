import { bareCanvas, refused } from "./support/canvas.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { TILE_GUIDE } from "@yourcanvas/protocol/widget/guide";
import type { Harness } from "../src/tasks.ts";
import { AGENT_TASK, toolResults } from "./support/agent-task.ts";
import { inZone, testEngine, until } from "./support/engine.ts";
import { account, MAIL, read, REDDIT } from "./support/task.ts";

const CANCELLED = { kind: "cancelled" };
const GUIDE = Buffer.from(TILE_GUIDE, "utf8").toString("latin1");

const data = (answer: { ok: boolean; data?: unknown; error?: unknown }): any => {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.data;
};

function said(body: any): string[] {
  const texts: string[] = (body?.messages ?? body?.input ?? [])
    .filter((m: any) => m.role === "user")
    .map((m: any) => (typeof m.content === "string" ? m.content : m.content.map((c: any) => c.text ?? "").join("")));
  return texts.map((t) => t.split("\n")[0]);
}

async function withConversations(t: TestContext, options?: Parameters<typeof testEngine>[1]) {
  const e = await testEngine(t, options);
  const ce = e.connectionEngine;
  ce.accounts.push(account(MAIL, "webmail", "test mailbox"), account(REDDIT, "reddit", "u/tester"));
  ce.operations.push(read("webmail", "newest-mails", [MAIL]), read("reddit", "subreddit-top", [REDDIT]));
  ce.answerRead = ({ operation }) => ({ outcome: "verified", output: { said: `CONTENT-${operation}` } });
  await e.listed();
  for (const [harness, signIn] of [["claude code", e.vendor.claudeSignIn()], ["codex", e.vendor.codexSignIn()]] as const) {
    const file = path.join(e.home, "sign-in.json");
    writeFileSync(file, JSON.stringify(signIn));
    assert.equal((await e.command("sign-in", "take", harness, file)).ok, true);
  }
  const heard = (body: any) => `Heard: ${said(body).join(" | ")}`;
  e.vendor.claudeReply = heard;
  e.vendor.codexReply = heard;
  e.starter.script = [{ turn: "answer" }];
  const stream = await e.events();
  const send = async (conversation: number, text: string, more: object = {}) => {
    const sent = data(await e.call("conversation.send", { id: conversation, text, ...more }));
    let outcome: string | null = null;
    await until(async () => (outcome = data(await e.call("run.get", { id: sent.run })).run.outcome) !== null, `the end of run ${sent.run}`);
    return { ...sent, outcome };
  };
  const folder = (id: number) => path.join(e.home, "conversations", String(id));
  const begin = async (harness: Harness, input: object = {}) => {
    await e.useHarness(harness);
    return e.call("conversation.start", input);
  };
  return { ...e, stream, send, folder, begin };
}

for (const harness of ["claude code", "codex"] as Harness[]) {
  test(`${harness}: a conversation of three messages keeps what was said, and streams each answer as it comes`, async (t) => {
    const e = await withConversations(t);
    const started = data(await e.begin(harness, { title: "Planning the week" }));
    assert.deepEqual(started, { conversation: { id: 1, harness, title: "Planning the week", startedAt: e.clock.now(), lastAt: null, messages: 0, running: null } });

    const first = await e.send(1, "My name is Ada.");
    assert.deepEqual(first.outcome, { kind: "done" });
    const second = await e.send(1, "What is my name?");
    const third = await e.send(1, "And what did I ask last?");
    assert.deepEqual([first.message, second.message, third.message], [1, 2, 3]);

    const { conversation, messages } = data(await e.call("conversation.get", { id: 1 }));
    assert.equal(conversation.messages, 3);
    assert.deepEqual(data(await e.call("conversation.list")).conversations.map((c: any) => [c.messages, c.lastAt]), [[3, messages.at(-1).sentAt]], "the list says when the newest was sent");
    assert.deepEqual(messages.map((m: any) => [m.text, m.answer, m.outcome]), [
      ["My name is Ada.", "Heard: My name is Ada.", { kind: "done" }],
      ["What is my name?", "Heard: My name is Ada. | What is my name?", { kind: "done" }],
      ["And what did I ask last?", "Heard: My name is Ada. | What is my name? | And what did I ask last?", { kind: "done" }],
    ], "the second answer can use the first");
    const sessionFlags = e.starter.runs.map((r) => r.run.command.join(" "));
    assert.doesNotMatch(sessionFlags[0], /resume/);
    const id = harness === "codex" ? /resume ([0-9a-f-]{36}) -$/.exec(sessionFlags[1])?.[1] : /--resume ([0-9a-f-]{36})/.exec(sessionFlags[1])?.[1];
    assert.ok(id, sessionFlags[1]);
    assert.ok(sessionFlags[2].includes(id), "the third resumes the same session");

    const ofRun = e.stream.events.filter((ev) => ev.data.run === second.run).map((ev) => ev.type);
    const written = harness === "claude code" ? ["message part", "message part"] : ["message part"];
    assert.deepEqual(ofRun, ["run started", "run queued", "run has its harness", ...written, "run finished"]);
    const parts = e.stream.events.filter((ev) => ev.type === "message part" && ev.data.run === second.run);
    const whole = "Heard: My name is Ada. | What is my name?";
    assert.deepEqual(parts.at(-1).data, { conversation: 1, message: 2, run: second.run, part: { kind: "text", text: whole } });
    if (harness === "claude code") {
      assert.deepEqual(parts[0].data.part, { kind: "text", text: whole.slice(0, Math.ceil(whole.length / 2)) });
    }
    assert.equal(data(await e.call("conversation.get", { id: 1 })).messages[1].parts.length, 1, "one text part, not one per piece");

    const run = data(await e.call("run.get", { id: second.run })).run;
    assert.deepEqual([run.task, run.kind, run.trigger, run.outcome, run.turns], ["conversation 1", "agent run", "person", { kind: "done" }, 1]);
    assert.doesNotMatch(JSON.stringify(data(await e.call("run.list", {}))), /Ada/, "the log holds no content");
  });
}

test("a message's tool calls go on the stream by their operation and account, never their input", async (t) => {
  inZone(t, "America/Halifax");
  const e = await withConversations(t);
  data(await e.begin("claude code"));
  e.starter.script = [
    { tool: "connection-engine", name: "run_read", arguments: { account: MAIL, operation: "newest-mails", input: { count: 3, secret: "INPUT-kept-out" } } },
    { tool: "assistant-engine", name: "list_tasks" },
    { tool: "assistant-engine", name: "write_notes", arguments: { notes: "INPUT-a note" } },
    { turn: "answer" },
  ];
  const sent = await e.send(1, "What is new in my mail?");
  const parts = e.stream.events.filter((ev) => ev.type === "message part").map((ev) => ev.data.part);
  assert.deepEqual(parts.slice(0, 3), [
    { kind: "tool call", tool: "run_read", engine: "connection engine", operation: "newest-mails", account: MAIL },
    { kind: "tool call", tool: "list_tasks", engine: "assistant engine" },
    { kind: "tool call", tool: "write_notes", engine: "assistant engine" },
  ]);
  assert.doesNotMatch(JSON.stringify(e.stream.events), /INPUT-/);
  const init = JSON.parse(e.starter.runs[0].events.find((l) => l.line.includes('"init"'))!.line);
  assert.deepEqual(init.tools.filter((n: string) => n.startsWith("mcp__assistant-engine__")).sort(), ["mcp__assistant-engine__ask_question", "mcp__assistant-engine__change_text_widget", "mcp__assistant-engine__find_source",
    "mcp__assistant-engine__get_task", "mcp__assistant-engine__list_mcp_servers", "mcp__assistant-engine__list_tasks", "mcp__assistant-engine__list_text_widgets", "mcp__assistant-engine__preview_widget",
    "mcp__assistant-engine__propose_instructions", "mcp__assistant-engine__propose_mcp_server", "mcp__assistant-engine__propose_memory", "mcp__assistant-engine__propose_source", "mcp__assistant-engine__propose_task",
    "mcp__assistant-engine__propose_written_source", "mcp__assistant-engine__remember", "mcp__assistant-engine__search_memory", "mcp__assistant-engine__source_format",
    "mcp__assistant-engine__suggest_changes", "mcp__assistant-engine__test_read"]);
  assert.deepEqual(e.connectionEngine.tokens.at(-1)!.accounts, [MAIL, REDDIT]);
  assert.match(e.starter.runs[0].run.stdin!, /^What is new in my mail\?\n\n## The accounts you may use\n\n- 8d0c2f4e[^\n]+: test mailbox \(webmail\)\n/);
  assert.match(e.starter.runs[0].files["/project/AGENTS.md"], /^# Talking with the person\n[^]*\n- The person's time zone is America\/Halifax: /);
  const { messages } = data(await e.call("conversation.get", { id: 1 }));
  assert.deepEqual(messages[0].parts.map((p: any) => p.part.kind), ["tool call", "tool call", "tool call", "text"]);
  assert.deepEqual(sent.outcome, { kind: "done" });
});

test("the assistant reads times in the person's time zone, the home's own until one is set, and hears of a screen in another", async (t) => {
  inZone(t, "America/Halifax");
  const e = await withConversations(t);
  data(await e.begin("claude code"));
  const said = (i: number) => {
    const agents = e.starter.runs[i].files["/project/AGENTS.md"];
    return [/\n- The person's time zone is ([^:]+): /.exec(agents)?.[1], /\n- This message comes from a device in ([^:]+): /.exec(agents)?.[1]];
  };
  await e.send(1, "Remind me at 9.", { timeZone: "America/New_York" });
  await e.send(1, "And at 10.", { timeZone: "Not/AZone" });
  assert.equal(data(await e.call("zone.set", { zone: "Europe/Amsterdam" })).zone, "Europe/Amsterdam");
  await e.send(1, "And at 11.", { timeZone: "America/New_York" });
  await e.send(1, "And at 12.", { timeZone: "Europe/Amsterdam" });
  await e.send(1, "And at 13.");
  assert.deepEqual([0, 1, 2, 3, 4].map(said), [
    ["America/Halifax", "America/New_York"], ["America/Halifax", undefined],
    ["Europe/Amsterdam", "America/New_York"], ["Europe/Amsterdam", undefined], ["Europe/Amsterdam", undefined],
  ]);
});

test("every conversation is for anything: it has no purpose, and its instructions tell the assistant to propose a task with its tile when the person asks for a widget (D31)", async (t) => {
  const e = await withConversations(t);
  const started = data(await e.begin("claude code")).conversation;
  assert.equal("for" in started, false);
  const refused = await e.call("conversation.start", { for: "tile" });
  assert.equal(refused.ok, false);
  assert.equal((refused as any).error.kind, "bad request");
  assert.equal(data(await e.call("conversation.list")).conversations.length, 1);

  await e.send(1, "My unread mail on my canvas, please.");
  const agents = e.starter.runs[0].files["/project/AGENTS.md"];
  assert.match(agents, /^# Talking with the person\n/);
  const said = agents.replaceAll(/\s+/g, " ");
  assert.match(said, /When the person asks for something to see on their canvas, find out what, look at it with `preview_widget`, then propose a new task with three options, every time but for a text widget, also for a clear ask \("just the number": three ways to show it\): each its own main block and its own size, so the person really chooses \(`propose_task` with "change": "new", `task` and `options`\)/);
  assert.match(said, /your proposal is the question, and the app shows it as a card with its own yes and no\. Never ask whether to propose; a "yes" typed in the chat never does it\./);
  assert.match(said, /A reply is a draft \(the source's draft action, where it has one\) unless the person asked to send it\./);
  assert.match(said, /The person approves an action only on the app's own approval, which shows exactly what goes out: never in the chat or in a widget\./);
  assert.match(said, /Read before you state a fact about the person's mail, contacts or sites, or about what a widget can do\./);
  assert.match(said, /A list a condition filters shows what it left out, any list: a quiet "Hidden \(n\)" that opens them/);
  assert.equal(agents.includes("## This conversation is for"), false);
  assert.ok(agents.endsWith(`\n${GUIDE}`));
});

test("a conversation's rules: build or answer (owner, 8 December 2026); sized to its data; as rich as the read; nothing cut; the state word kept", async (t) => {
  const e = await withConversations(t);
  data(await e.begin("claude code"));
  await e.send(1, "When are the next school holidays?");
  const agents = e.starter.runs[0].files["/project/AGENTS.md"];
  const rules = agents.slice(0, -GUIDE.length).replaceAll(/\s+/g, " ");
  assert.match(rules, /Build or answer\. A wish to build \("show me", "keep track of", "every morning", "make", "add"; a widget, a task, a change\) gets a proposal\./);
  assert.match(rules, /A one-off question about what you can read .* gets a direct answer from a read, in a few words, and no proposal; at most one short line offering a widget when it is something they would look at again\. When unclear, answer first\./);
  assert.doesNotMatch(rules, /never the words alone/, "replaced by the owner's build or answer");
  assert.match(rules, /Size each option to its data: .* Never leave half the widget empty\./);
  assert.match(rules, /show each item's time or age, who wrote or sent it, how much it changed, a face or a picture, where the read gives them\. One way of writing times per widget/);
  assert.match(rules, /Never propose while `preview_widget` finds a text cut: fix the tree first/);
  assert.match(rules, /In a status row the state word \("open", "down"\) beside its dot is of high priority, so on a phone it stays after the parts around it go: colour is never the only cue\./);
});

test("the guide \"Making a tile\" reaches a conversation's instructions whole, after its rules, in place of a task's lines about a tile", async (t) => {
  const e = await withConversations(t);
  data(await e.begin("claude code"));
  await e.send(1, "Hello.");
  const agents = e.starter.runs[0].files["/project/AGENTS.md"];
  assert.ok(agents.endsWith(`\n${GUIDE}`), "the guide, as the protocol has it, last");
  assert.equal(agents.indexOf("# Making a tile"), agents.length - GUIDE.length);
  const rules = agents.slice(0, -GUIDE.length).replaceAll(/\s+/g, " ");
  assert.match(rules, /A new task's tile, which the person calls a widget, comes as three `options` of `propose_task` to choose from, made as "Making a tile" below says, each a different widget on the same task with one line why; a text widget \("kind": "text"\) is one `tile`\./);
  assert.doesNotMatch(rules, /these rules win/, "the guide says the same since v0.1.46");
  assert.match(rules, /You only propose: the person chooses one and its canvases when they say yes\./);
  assert.match(rules, /To change a widget there is, `get_task` gives its task's widgets with their ids and tiles: propose the task \(changed, or as it is\) with the widget's new `tile` and its id as `widget`\. It keeps its place and size\./);
  assert.match(rules, /A text widget on the canvas the person sees, such as their greeting, is changed, never proposed again: `list_text_widgets` shows its view, `change_text_widget` changes it, or makes a new one with words and local values\./);
  assert.doesNotMatch(rules, /whose description and schema give the blocks|Give a tile a short label/, "a task's lines about a tile are not a conversation's");
});

test("a cut-off message is not sent again by itself: after a restart it shows as cut off, and the person can send again", async (t) => {
  const e = await withConversations(t);
  data(await e.begin("claude code"));
  await e.send(1, "My name is Ada.");
  e.starter.script = [{ hang: true }];
  const sent = data(await e.call("conversation.send", { id: 1, text: "Plan my week." }));
  await until(() => e.starter.runs[1]?.events.some((l) => l.line.includes('"init"')), "the second message's harness");
  assert.deepEqual(data(await e.call("conversation.list")).conversations.map((c: any) => [c.id, c.running]), [[1, sent.run]]);
  await e.stop();
  await e.starter.stopAll();
  e.clock.advance(3_600_000);
  await e.start();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(e.starter.runs.length, 2, "nothing sent it again");
  const { conversation, messages } = data(await e.call("conversation.get", { id: 1 }));
  assert.deepEqual([conversation.running, messages[1].outcome, messages[1].answer], [null, { kind: "cut off by a restart", of: "engine" }, null]);

  e.starter.script = [{ turn: "answer" }];
  await e.send(1, "Plan my week, please.");
  assert.equal(e.starter.runs.length, 3);
  assert.equal(data(await e.call("conversation.get", { id: 1 })).messages[2].answer, "Heard: My name is Ada. | Plan my week. | Plan my week, please.");
});

test("a message sent while the conversation answers waits for its turn, one at a time: taken back, or started next, also after Stop; the events say which", async (t) => {
  const e = await withConversations(t);
  data(await e.begin("claude code"));
  e.starter.script = [{ hang: true }];
  const sent = data(await e.call("conversation.send", { id: 1, text: "Plan my week." }));
  await until(() => e.starter.runs.length === 1, "the agent VM");
  assert.deepEqual(data(await e.call("conversation.send", { id: 1, text: "And next week?" })), { conversation: 1, waiting: true });
  const waiting = { text: "And next week?", sentAt: e.clock.now(), widgets: [] };
  assert.deepEqual(data(await e.call("conversation.get", { id: 1 })).conversation.waiting, waiting);
  assert.deepEqual(data(await e.call("conversation.list")).conversations[0].waiting, waiting);
  assert.deepEqual(refused(await e.call("conversation.send", { id: 1, text: "And the week after?" })), { kind: "refused", code: "message waiting" }, "one waits at a time");
  assert.equal(refused(await e.call("conversation.delete", { id: 1 })).kind, "refused", "not deleted while it answers");

  assert.deepEqual(data(await e.call("conversation.take-back", { id: 1 })), { conversation: 1, text: "And next week?", widgets: [] });
  assert.deepEqual(refused(await e.call("conversation.take-back", { id: 1 })), { kind: "refused", code: "nothing waiting" });
  assert.equal(Object.hasOwn(data(await e.call("conversation.get", { id: 1 })).conversation, "waiting"), false);

  assert.deepEqual(data(await e.call("conversation.send", { id: 1, text: "And next week, then?" })), { conversation: 1, waiting: true });
  const sentAt = e.clock.now();
  e.clock.advance(60_000);
  e.starter.script = [{ turn: "answer" }];
  assert.deepEqual(data(await e.call("conversation.cancel", { id: 1 })), { run: sent.run, outcome: CANCELLED });
  assert.equal(e.starter.runs[0].exit?.stopped, true);
  await until(() => e.starter.runs.length === 2, "the waiting message's turn");
  await until(async () => data(await e.call("conversation.get", { id: 1 })).conversation.running === null, "its end");
  const stdin = e.starter.runs[1].run.stdin!;
  assert.match(stdin, /^The person wrote the message below while you were still answering their message before it, so before they saw that answer\. Their message:\n\nAnd next week, then\?/);
  assert.doesNotMatch(stdin, /not their answer/, "that answer asked no question");
  const { conversation, messages } = data(await e.call("conversation.get", { id: 1 }));
  assert.deepEqual(messages.map((m: any) => [m.text, m.outcome?.kind]), [["Plan my week.", "cancelled"], ["And next week, then?", "done"]], "the person's own words");
  assert.equal(messages[1].sentAt, sentAt, "when the person sent it, not when its turn came");
  assert.equal(Object.hasOwn(conversation, "waiting"), false);
  const told = e.stream.events.filter((ev) => ev.type === "message waiting").map((ev) => ev.data);
  assert.deepEqual(told, [
    { conversation: 1, state: "waiting", message: null, run: null },
    { conversation: 1, state: "taken back", message: null, run: null },
    { conversation: 1, state: "waiting", message: null, run: null },
    { conversation: 1, state: "started", message: messages[1].id, run: messages[1].run },
  ]);
  assert.deepEqual(refused(await e.call("conversation.cancel", { id: 1 })), { kind: "refused", code: "conversation idle" });
});

test("a message typed before the question appeared is not taken as its answer: the assistant is told so", async (t) => {
  const e = await withConversations(t);
  data(await e.begin("claude code"));
  const go = path.join(mkdtempSync(path.join(tmpdir(), "yct-ask-")), "go");
  t.after(() => rmSync(path.dirname(go), { recursive: true, force: true }));
  e.starter.script = [{ waitFor: go }, engineTool("ask_question", ASK), { hang: true }];
  data(await e.call("conversation.send", { id: 1, text: "How do I get to Amsterdam?" }));
  await until(() => e.starter.runs.length === 1, "the agent VM");
  assert.deepEqual(data(await e.call("conversation.send", { id: 1, text: "Also, book a table for two." })), { conversation: 1, waiting: true });
  e.clock.advance(1);
  writeFileSync(go, "");
  await until(async () => (await partsOf(e, 1))[0].some((p: any) => p.part.kind === "question"), "the question");
  e.starter.script = [{ turn: "answer" }];
  data(await e.call("conversation.cancel", { id: 1 }));
  await until(() => e.starter.runs.length === 2, "the waiting message's turn");
  assert.match(e.starter.runs[1].run.stdin!, /before they saw that answer\. It is not their answer to the question you asked them there: if you still need that answer, ask again\. Their message:\n\nAlso, book a table for two\.\n/);
});

test("a message typed once the question appeared, while its answer still ends, is its answer: also in the same millisecond", async (t) => {
  const e = await withConversations(t);
  data(await e.begin("claude code"));
  e.starter.script = [engineTool("ask_question", ASK), { hang: true }];
  data(await e.call("conversation.send", { id: 1, text: "How do I get to Amsterdam?" }));
  await until(async () => (await partsOf(e, 1))[0].some((p: any) => p.part.kind === "question"), "the question");
  const asked = (await partsOf(e, 1))[0].find((p: any) => p.part.kind === "question");
  assert.equal(asked.at, e.clock.now(), "the boundary: sent in the same millisecond the question appeared");
  assert.deepEqual(data(await e.call("conversation.send", { id: 1, text: "The 8:35 from Utrecht" })), { conversation: 1, waiting: true });
  e.starter.script = [{ turn: "answer" }];
  data(await e.call("conversation.cancel", { id: 1 }));
  await until(() => e.starter.runs.length === 2, "the waiting message's turn");
  const stdin = e.starter.runs[1].run.stdin!;
  assert.match(stdin, /after the question you asked them appeared, while you were still ending that answer: it is their answer to that question\. Their message:\n\nThe 8:35 from Utrecht\n/);
  assert.doesNotMatch(stdin, /not their answer/);
});

test("Claude Code's text shows while it is written: one part that grows, at most four times a second, finished whole", async (t) => {
  const e = await withConversations(t);
  data(await e.begin("claude code"));
  const go = path.join(mkdtempSync(path.join(tmpdir(), "yct-writing-")), "go");
  t.after(() => rmSync(path.dirname(go), { recursive: true, force: true }));
  e.vendor.claudeReply = () => "Your next train leaves at 8:35.";
  e.starter.script = [{ writing: ["Your next ", "train"] }, { waitFor: go }, { turn: "answer" }];
  data(await e.call("conversation.send", { id: 1, text: "When is my train?" }));
  await until(() => e.starter.runs.length === 1, "the agent VM");
  assert.match(e.starter.runs[0]!.run.command.join(" "), /--include-partial-messages/);
  await until(async () => (await partsOf(e, 1))[0].length === 1, "the text so far");
  assert.deepEqual((await partsOf(e, 1))[0].map((p: any) => p.part), [{ kind: "text", text: "Your next " }], "the second piece came within a quarter second");
  e.clock.advance(250);
  writeFileSync(go, "");
  await until(async () => data(await e.call("conversation.get", { id: 1 })).conversation.running === null, "its end");
  const [parts] = await partsOf(e, 1);
  assert.deepEqual(parts.map((p: any) => p.part), [{ kind: "text", text: "Your next train leaves at 8:35." }], "the same part, whole");
});

test("held before a restart, a message waits as one sent while the conversation answers, and starts once let go", async (t) => {
  const e = await withConversations(t);
  data(await e.begin("claude code"));
  assert.deepEqual(data(await e.call("runs.hold", { on: true })), { running: 0 });
  assert.deepEqual(data(await e.call("conversation.send", { id: 1, text: "Plan my week." })), { conversation: 1, waiting: true });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(e.starter.runs.length, 0, "no turn while held");
  data(await e.call("runs.hold", { on: false }));
  await until(() => e.starter.runs.length === 1, "the waiting message's turn once let go");
  await until(async () => data(await e.call("conversation.get", { id: 1 })).conversation.running === null, "its end");
  assert.deepEqual(data(await e.call("conversation.get", { id: 1 })).messages.map((m: any) => [m.text, m.outcome?.kind]), [["Plan my week.", "done"]]);
});

test("a message waiting when the engine stopped runs once it is up again, and is never left waiting in a conversation that answers none", async (t) => {
  const e = await withConversations(t);
  data(await e.begin("claude code"));
  e.starter.script = [{ hang: true }];
  data(await e.call("conversation.send", { id: 1, text: "Plan my week." }));
  await until(() => e.starter.runs[0]?.events.some((l) => l.line.includes('"init"')), "the first message's harness");
  data(await e.call("conversation.send", { id: 1, text: "And next week?" }));
  await e.stop();
  await e.starter.stopAll();
  e.starter.script = [{ turn: "answer" }];
  await e.start();
  await until(() => e.starter.runs.length === 2, "the waiting message's turn after the start");
  await until(async () => data(await e.call("conversation.get", { id: 1 })).conversation.running === null, "its end");
  const { conversation, messages } = data(await e.call("conversation.get", { id: 1 }));
  assert.deepEqual(messages.map((m: any) => [m.text, m.outcome.kind]), [["Plan my week.", "cut off by a restart"], ["And next week?", "done"]]);
  assert.equal(Object.hasOwn(conversation, "waiting"), false);
  await e.restart();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(e.starter.runs.length, 2, "once: a restart after it started runs it no more");
});

test("deleting a conversation removes its session files and its messages; its runs stay in the log", async (t) => {
  const e = await withConversations(t);
  data(await e.begin("codex"));
  const sent = await e.send(1, "Remember the number 42.");
  assert.ok(readdirSync(path.join(e.folder(1), "session"), { recursive: true }).some((f) => String(f).endsWith(".jsonl")), "the harness's session file is there");
  assert.deepEqual(readdirSync(e.folder(1)), ["session"], "the rest of the run's scratch is gone");
  assert.deepEqual(data(await e.call("conversation.delete", { id: 1 })), { id: 1 });
  assert.equal(existsSync(e.folder(1)), false);
  assert.deepEqual(await e.call("conversation.get", { id: 1 }), { ok: false, error: { kind: "not found", message: "There is no conversation 1." } });
  assert.deepEqual(data(await e.call("conversation.list")), { conversations: [] });
  assert.equal(data(await e.call("run.get", { id: sent.run })).run.task, "conversation 1");
});

test("two conversations do not see each other: each its own session and folder", async (t) => {
  const e = await withConversations(t);
  data(await e.begin("claude code"));
  data(await e.begin("claude code"));
  await e.send(1, "The code word is heron.");
  await e.send(2, "What is the code word?");
  const { messages } = data(await e.call("conversation.get", { id: 2 }));
  assert.equal(messages[0].answer, "Heard: What is the code word?");
  assert.doesNotMatch(JSON.stringify(e.vendor.calls.at(-1)!.body), /heron/);
  const second = e.starter.runs[1];
  assert.equal(second.run.scratch, e.folder(2));
  assert.doesNotMatch(Object.values(second.files).join("\n"), /heron/, "nothing of the first is in the second's folders");
  assert.doesNotMatch(second.run.command.join(" "), /resume/, "the second starts a session of its own");
});

test("a folder left under a new conversation's id (a store started empty beside an old home's conversations) is not its: the new one starts without it", async (t) => {
  const e = await withConversations(t, {
    before: (home) => {
      const old = path.join(home, "conversations", "1", "session", "claude", "projects");
      mkdirSync(old, { recursive: true });
      writeFileSync(path.join(old, "old.jsonl"), "The code word is heron.");
      writeFileSync(path.join(home, "conversations", "1", "left.txt"), "heron");
    },
  });
  data(await e.begin("claude code"));
  assert.equal(existsSync(e.folder(1)), false, "the old folder is gone at the start");
  await e.send(1, "What is the code word?");
  assert.doesNotMatch(Object.values(e.starter.runs[0]!.files).join("\n"), /heron/);
  assert.doesNotMatch(JSON.stringify(e.vendor.calls.at(-1)!.body), /heron/);
});

test("a task does not see a conversation's session, and a task's notes stay out of the conversation", async (t) => {
  const e = await withConversations(t);
  writeFileSync(path.join(e.home, "task.json"), JSON.stringify(AGENT_TASK));
  assert.equal((await e.command("task", "add", path.join(e.home, "task.json"))).ok, true);
  data(await e.begin("claude code"));
  await e.send(1, "The code word is heron.");
  data(await e.call("task.run", { name: "morning" }));
  const task = e.starter.runs[1];
  assert.notEqual(task.run.scratch, e.folder(1));
  assert.doesNotMatch(Object.values(task.files).join("\n"), /heron/);
  assert.ok(task.run.command.includes("--no-session-persistence"), "a task keeps no session");
});

test("a message goes ahead of the scheduled runs that wait for its harness", async (t) => {
  const e = await withConversations(t);
  for (const name of ["first", "scheduled"]) {
    const when = name === "first" ? "by hand" : { rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0", timeZone: "UTC" };
    assert.equal(data(await e.call("task.add", { task: { ...AGENT_TASK, name, accounts: [MAIL], when, limits: { seconds: 7200 } } })).name, name);
  }
  data(await e.begin("claude code"));
  e.starter.script = [{ hang: true }];
  const first = e.call("task.run", { name: "first" });
  await until(() => e.starter.runs.length === 1, "the first agent VM");
  e.clock.advance(3_600_000);
  await until(async () => data(await e.call("queue")).waiting.length === 1, "the scheduled run waiting");
  const sent = data(await e.call("conversation.send", { id: 1, text: "Quick question." }));
  await until(async () => data(await e.call("queue")).waiting.length === 2, "the message waiting");
  assert.deepEqual(data(await e.call("queue")).waiting.map((w: any) => w.task), ["conversation 1", "scheduled"]);
  data(await e.call("run.cancel", { id: 1 }));
  await first;
  await until(() => e.starter.runs.length === 2, "the next agent VM");
  assert.match(e.starter.runs[1].run.stdin!, /^Quick question\./);
  assert.equal(sent.run, 3);
});

test("how many agent VMs the home may run at once is a setting, one by default", async (t) => {
  const e = await withConversations(t, { agentVms: 2 });
  for (const _ of [1, 2, 3]) data(await e.begin("claude code"));
  e.starter.script = [{ hang: true }];
  for (const id of [1, 2, 3]) data(await e.call("conversation.send", { id, text: "Hello." }));
  await until(() => e.starter.runs.length === 2, "two agent VMs");
  const queue = data(await e.call("queue"));
  assert.deepEqual([queue.running.length, queue.waiting.length], [2, 1]);
});

test("with two agent VMs in the home, the tasks' runs use one and a message never waits behind them", async (t) => {
  const e = await withConversations(t, { agentVms: 2 });
  for (const name of ["first", "second"]) {
    assert.equal(data(await e.call("task.add", { task: { ...AGENT_TASK, name, accounts: [MAIL], when: "by hand", limits: { seconds: 7200 } } })).name, name);
  }
  data(await e.begin("claude code"));
  e.starter.script = [{ hang: true }];
  const first = e.call("task.run", { name: "first" });
  await until(() => e.starter.runs.length === 1, "the first task's agent VM");
  const second = e.call("task.run", { name: "second" });
  await until(async () => data(await e.call("queue")).waiting.length === 1, "the second task waiting, though a place is free");
  e.starter.script = [{ turn: "answer" }];
  const answered = await e.send(1, "Quick question.");
  assert.deepEqual(answered.outcome, { kind: "done" }, "the message ran beside the first task");
  assert.deepEqual(data(await e.call("queue")).waiting.map((w: any) => w.task), ["second"], "the second task still waits for the first");
  data(await e.call("run.cancel", { id: 1 }));
  await first;
  await until(() => e.starter.runs.length === 3, "the second task's agent VM once the first ended");
  data(await e.call("run.cancel", { id: 2 }));
  await second;
});

test("one budget of agent VMs for the whole home, across harnesses and sign-ins: two places hold a task's run and a message, whatever their harness, and the person goes first", async (t) => {
  const e = await withConversations(t, { agentVms: 2 });
  for (const name of ["on-claude", "on-codex"]) {
    assert.equal(data(await e.call("task.add", { task: { ...AGENT_TASK, name, accounts: [MAIL], when: "by hand", limits: { seconds: 7200 } } })).name, name);
  }
  data(await e.call("task.pin", { name: "on-claude", pin: { harness: "claude code" } }));
  data(await e.begin("codex"));
  e.starter.script = [{ hang: true }];
  const onClaude = e.call("task.run", { name: "on-claude" });
  await until(() => e.starter.runs.length === 1, "the Claude Code task's agent VM");
  const onCodex = e.call("task.run", { name: "on-codex" });
  await until(async () => data(await e.call("queue")).waiting.length === 1, "the Codex task waiting, though no Codex VM runs");
  data(await e.call("conversation.send", { id: 1, text: "Hello." }));
  await until(() => e.starter.runs.length === 2, "the message's agent VM in the second place");
  data(await e.call("sign-in.start", { harness: "claude code" }));
  const signIn = async () => data(await e.call("sign-in.list")).signIns.find((f: any) => f.harness === "claude code");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await signIn()).state, "starting");
  assert.deepEqual(data(await e.call("queue")).waiting.map((w: any) => w.task), ["on-codex"]);
  data(await e.call("run.cancel", { id: 1 }));
  await onClaude;
  await until(async () => (await signIn()).state === "waiting for you", "the sign-in's VM in the freed place");
  assert.deepEqual(data(await e.call("queue")).waiting.map((w: any) => w.task), ["on-codex"], "the Codex task still waits");
  data(await e.call("sign-in.cancel", { harness: "claude code" }));
  await until(() => e.starter.runs.length === 4, "the Codex task's agent VM once the sign-in's was gone");
  data(await e.call("run.cancel", { id: 2 }));
  await onCodex;
  assert.equal(e.starter.most, 2, "never more than the home's two agent VMs at once");
});

test("the input of the conversation commands is checked; a conversation that is not there is not found", async (t) => {
  const e = await withConversations(t);
  assert.equal((await e.call("conversation.start", { harness: "codex" }) as any).error.kind, "bad request", "a conversation names no harness: it gets the default's");
  assert.equal((await e.call("conversation.send", { id: 1, text: "" }) as any).error.kind, "bad request");
  assert.deepEqual(await e.call("conversation.send", { id: 4, text: "Hello." }), { ok: false, error: { kind: "not found", message: "There is no conversation 4." } });
  assert.equal((await e.call("task.add", { task: { ...AGENT_TASK, name: "conversation 1" } }) as any).error.kind, "invalid", "the name of a conversation's runs");
});

const gone = (harness: string) => ({ kind: "session lost", harness });

for (const [harness, kept] of [["claude code", "claude"], ["codex", "codex"]] as const) {
  test(`${harness}: a conversation whose session folder is gone says so in a sentence before its agent VM, and starts no new session`, async (t) => {
    const e = await withConversations(t);
    data(await e.begin(harness));
    await e.send(1, "My name is Ada.");
    const calls = e.vendor.calls.length;
    rmSync(path.join(e.folder(1), "session"), { recursive: true, force: true });
    assert.deepEqual((await e.send(1, "What is my name?")).outcome, gone(harness));
    assert.deepEqual((await e.send(1, "Hello?")).outcome, gone(harness), "and so for every later message");
    assert.equal(e.starter.runs.length, 1, "no agent VM after the first");
    assert.equal(e.vendor.calls.length, calls, "nothing reached the vendor");
    assert.equal(data(await e.call("conversation.get", { id: 1 })).messages[1].answer, null);
  });

  test(`${harness}: a conversation whose session ${harness} cannot resume ends in the sentence, its files go, and later messages say so before their VM`, async (t) => {
    const e = await withConversations(t);
    data(await e.begin(harness));
    await e.send(1, "My name is Ada.");
    const calls = e.vendor.calls.length;
    const session = path.join(e.folder(1), "session");
    for (const f of readdirSync(session, { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl"))) writeFileSync(path.join(session, f), "");
    assert.deepEqual((await e.send(1, "What is my name?")).outcome, gone(harness));
    assert.match(e.starter.runs[1].run.command.join(" "), /resume/, "it was asked to resume");
    assert.equal(e.vendor.calls.length, calls, "nothing reached the vendor");
    assert.equal(existsSync(path.join(session, kept)), false, "the session's files went");
    assert.deepEqual((await e.send(1, "Hello?")).outcome, gone(harness));
    assert.equal(e.starter.runs.length, 2, "no agent VM for the third");
  });

  test(`${harness}: a link a message left in its session folder is never followed by the host: the next message ends in the sentence`, async (t) => {
    const e = await withConversations(t);
    data(await e.begin(harness));
    await e.send(1, "My name is Ada.");
    const elsewhere = mkdtempSync(path.join(tmpdir(), "yae-elsewhere-"));
    t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
    const session = path.join(e.folder(1), "session");
    renameSync(path.join(session, kept), path.join(session, "moved"));
    symlinkSync(elsewhere, path.join(session, kept));
    assert.deepEqual((await e.send(1, "What is my name?")).outcome, gone(harness));
    assert.deepEqual(readdirSync(elsewhere), [], "nothing was made where the link pointed");
    assert.equal(e.starter.runs.length, 1, "no agent VM, no new session");
  });
}

for (const harness of ["claude code", "codex"] as Harness[]) {
  test(`${harness}: a fresh environment with no account can chat: no token, only this engine's tools, and the assistant can find and propose a first source`, async (t) => {
    const e = await withConversations(t);
    const ce = e.connectionEngine;
    ce.accounts.length = 0;
    ce.catalogue.push({ id: "weather", name: "Weather", kind: "open", category: "weather", added: false, operations: [{ id: "forecast.now", title: "The weather now", effect: "read" }] });
    data(await e.begin(harness));
    e.starter.script = [
      { tool: "assistant-engine", name: "find_source", arguments: { words: "weather" } },
      { tool: "assistant-engine", name: "propose_source", arguments: { source: "weather", why: "You asked for the weather, and this source reads it." } },
      { turn: "answer" },
    ];

    const sent = await e.send(1, "What could show the weather?");

    assert.deepEqual(sent.outcome, { kind: "done" });
    assert.deepEqual(ce.tokens, [], "the connection engine issues no token for no account");
    const [run] = e.starter.runs;
    const servers = harness === "codex"
      ? [...run.files["/project/codex/config.toml"].matchAll(/^\[mcp_servers\.([^\]]+)\]$/gm)].map((m) => m[1])
      : Object.keys(JSON.parse(run.files["/project/mcp.json"]).mcpServers);
    assert.deepEqual(servers, ["assistant-engine"]);
    assert.match(JSON.stringify(e.vendor.calls.at(-1)!.body), /None yet, so the tools of `connection-engine` are not there this time/);
    const parts = data(await e.call("conversation.get", { id: 1 })).messages[0].parts.map((p: any) => p.part.kind);
    assert.ok(parts.includes("source proposal"), JSON.stringify(parts));
    assert.match(data(await e.call("conversation.get", { id: 1 })).messages[0].answer, /^Heard: What could show the weather\?/);
  });
}

const ASK = { question: "Which train do you take?", choices: ["The 8:05 from Utrecht", "The 8:35 from Utrecht", "Both"], recommended: 2 };
const engineTool = (name: string, args: object) => ({ tool: "assistant-engine", name, arguments: args });
const partsOf = async (e: Awaited<ReturnType<typeof withConversations>>, id: number) =>
  data(await e.call("conversation.get", { id })).messages.map((m: any) => m.parts);

for (const harness of ["claude code", "codex"] as Harness[]) {
  test(`${harness}: ask_question puts a question in the conversation as a card, numbered choices with the recommended one first; the answer is the person's next message`, async (t) => {
    const e = await withConversations(t);
    data(await e.begin(harness));
    e.starter.script = [engineTool("ask_question", ASK), { turn: "answer" }];
    const sent = await e.send(1, "When does my train go?");
    assert.deepEqual(sent.outcome, { kind: "done" });
    const question = { kind: "question", question: "Which train do you take?", choices: ["The 8:35 from Utrecht", "The 8:05 from Utrecht", "Both"], recommended: true };
    const [parts] = await partsOf(e, 1);
    assert.deepEqual(parts.filter((p: any) => p.part.kind === "question").map((p: any) => p.part), [question]);
    assert.deepEqual(e.stream.events.filter((ev) => ev.type === "message part" && ev.data.part.kind === "question").map((ev) => ev.data), [{ conversation: 1, message: 1, run: sent.run, part: question }]);
    e.starter.script = [{ turn: "answer" }];
    assert.deepEqual((await e.send(1, "The 8:35 from Utrecht")).outcome, { kind: "done" });
    assert.match(data(await e.call("conversation.get", { id: 1 })).messages[1].answer, /\| The 8:35 from Utrecht$/);
  });
}

test("ask_question: one question per message, two to five choices, a recommended one that is there; anything else refused in words", async (t) => {
  const e = await withConversations(t);
  data(await e.begin("claude code"));
  e.starter.script = [
    engineTool("ask_question", { question: "Which one?", choices: ["Only this"] }),
    engineTool("ask_question", { ...ASK, recommended: 4 }),
    engineTool("ask_question", { question: " ", choices: ["Yes", "No"] }),
    engineTool("ask_question", { question: "Shall I?", choices: ["Yes", "No"] }),
    engineTool("ask_question", ASK),
    { turn: "answer" },
  ];
  await e.send(1, "Help me choose.");
  assert.deepEqual(toolResults(e.starter.runs[0]).map((r) => [r.isError, r.text]), [
    [true, "Give two to five choices, each a short text of its own."],
    [true, "recommended is the number of one of the choices, from 1 to 3; leave it out when you recommend none."],
    [true, "Give the question as a short text."],
    [false, JSON.stringify({ shown: "The question is shown to the person with its choices. Their answer comes as their next message: end your answer now, without guessing it." }, null, 2)],
    [true, "You asked the person a question already in this answer: end your answer, and their answer comes as their next message."],
  ]);
  const [parts] = await partsOf(e, 1);
  assert.deepEqual(parts.filter((p: any) => p.part.kind === "question").map((p: any) => p.part), [{ kind: "question", question: "Shall I?", choices: ["Yes", "No"], recommended: false }]);
  const init = JSON.parse(e.starter.runs[0].events.find((l) => l.line.includes('"init"'))!.line);
  assert.ok(init.tools.includes("mcp__assistant-engine__ask_question"));
});

test("a message carries when its run waited for its harness, had it and ended, and its parts their times: busy, live and after a reload", async (t) => {
  const e = await withConversations(t);
  data(await e.begin("claude code"));
  e.starter.script = [{ hang: true }];
  const sent = data(await e.call("conversation.send", { id: 1, text: "What is new?" }));
  await until(() => e.starter.runs.length === 1, "the agent VM");
  let [message] = data(await e.call("conversation.get", { id: 1 })).messages;
  let run = data(await e.call("run.get", { id: sent.run })).run;
  assert.deepEqual([message.queuedAt, message.harnessAt, message.endedAt, message.outcome], [run.queuedAt, run.harnessAt, null, null]);
  assert.equal(typeof message.harnessAt, "number");
  data(await e.call("conversation.cancel", { id: 1 }));

  e.starter.script = [{ tool: "connection-engine", name: "run_read", arguments: { account: MAIL, operation: "newest-mails" } }, { turn: "answer" }];
  const second = await e.send(1, "And now?");
  [, message] = data(await e.call("conversation.get", { id: 1 })).messages;
  run = data(await e.call("run.get", { id: second.run })).run;
  assert.deepEqual([message.sentAt, message.queuedAt, message.harnessAt, message.endedAt], [run.startedAt, run.queuedAt, run.harnessAt, run.endedAt]);
  assert.deepEqual(message.parts.map((p: any) => [typeof p.at, p.part.kind]), [["number", "tool call"], ["number", "text"]]);
});

const SEND = { account: MAIL, operation: "send-mail", input: { to: "anna@example.org", text: "See you at eight." } };
const AFTERWARDS: Record<string, { state: string }> = {
  done: { state: "done" },
  failed: { state: "did not work" },
  uncertain: { state: "not sure" },
  denied: { state: "stopped or declined" },
  expired: { state: "stopped or declined" },
};

for (const status of Object.keys(AFTERWARDS)) {
  test(`an action a message asked for is in the conversation where it was asked, by its id, waiting; then ${status}, in one sentence from the engine's facts`, async (t) => {
    const e = await withConversations(t);
    e.connectionEngine.operations.push({ ...read("webmail", "send-mail", []), effect: "action" });
    data(await e.begin("claude code"));
    e.starter.script = [{ tool: "connection-engine", name: "ask_action", arguments: SEND }, { turn: "It waits for your approval." }];
    const sent = await e.send(1, "Tell Anna I'll be there at eight.");
    const [action] = e.connectionEngine.actions;
    let [parts] = await partsOf(e, 1);
    assert.deepEqual(parts.map((p: any) => p.part.kind), ["tool call", "action", "text"], "at the place it was asked");
    assert.deepEqual(parts[1].part, { kind: "action", action: action.id }, "by reference: the approval is the connection engine's");
    assert.deepEqual(parts[1].now, { status: "pending", outcome: null });
    assert.ok(e.stream.events.some((ev) => ev.type === "message part" && ev.data.run === sent.run && ev.data.part.action === action.id));

    if (status === "denied" || status === "expired") {
      if (status === "denied") action.status = "denied";
      e.clock.advance(15 * 60_000);
    } else {
      action.status = status;
      e.connectionEngine.emit("run finished", { kind: "action", action: action.id, account: action.account, operation: action.operation, outcome: status });
    }
    await until(async () => (await partsOf(e, 1))[0][1].now.status === status, `the action ${status}`);
    [parts] = await partsOf(e, 1);
    assert.deepEqual(parts[1].now, { status, outcome: AFTERWARDS[status] });
  });
}

test("an action the person put on Without asking runs at once: in the conversation it is running, never waiting, and once it is done no turn follows (V17)", async (t) => {
  const e = await withConversations(t);
  const ce = e.connectionEngine;
  ce.operations.push({ ...read("webmail", "send-mail", []), effect: "action", free: [SEND.account] });
  data(await e.begin("claude code"));
  e.starter.script = [{ tool: "connection-engine", name: "ask_action", arguments: SEND }, { turn: "It is being sent." }];
  await e.send(1, "Tell Anna I'll be there at eight.");
  const [action] = ce.actions;
  assert.deepEqual([action.status, action.standing], ["running", true]);
  const [parts] = await partsOf(e, 1);
  assert.deepEqual(parts[1].now, { status: "running", outcome: null });
  action.status = "done";
  ce.emit("run finished", { kind: "action", action: action.id, account: action.account, operation: action.operation, outcome: "done" });
  await until(async () => (await partsOf(e, 1))[0][1].now.status === "done", "the action done");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(e.starter.runs.length, 1, "no turn after it: it had no approval to go on after");
});

test("once the person approved an action a conversation asked for and it settled, the conversation goes on in a turn the engine starts, once; a declined one starts none (M1a)", async (t) => {
  const e = await withConversations(t);
  const ce = e.connectionEngine;
  ce.operations.push({ ...read("webmail", "send-mail", []), effect: "action" });
  data(await e.begin("claude code"));
  e.starter.script = [{ tool: "connection-engine", name: "ask_action", arguments: SEND }, { turn: "It waits for your approval." }];
  await e.send(1, "Tell Anna I'll be there at eight.");
  assert.deepEqual(ce.tokens.map((tk) => tk.scope), ["conversation 1"], "the conversation's token names its scope");
  const [action] = ce.actions;
  e.starter.script = [{ tool: "connection-engine", name: "get_action", arguments: { id: action.id } }, { turn: "Sent: Anna knows." }];
  Object.assign(action, { status: "done", approvedBy: "the person's device", receipt: { id: "sent-1" } });
  ce.emit("run finished", { kind: "action", action: action.id, account: action.account, operation: action.operation, outcome: "done" });
  await until(() => e.starter.runs.length === 2, "the turn after the approval");
  await until(async () => data(await e.call("conversation.list")).conversations[0].running === null, "its end");
  const after = e.starter.runs[1]!;
  assert.match(after.run.stdin!, new RegExp(`^The person approved the action you asked for \\(action ${action.id}\\); it is done\\. Call \`get_action\` with its id`));
  const messages = data(await e.call("conversation.get", { id: 1 })).messages;
  assert.deepEqual(messages.map((m: any) => [m.continues, m.suggests]), [[null, null], [action.id, null]], "a message that continues the action, not the person's");
  assert.deepEqual(ce.tokens.map((tk) => tk.scope), ["conversation 1", "conversation 1"]);

  ce.emit("run finished", { kind: "action", action: action.id, account: action.account, operation: action.operation, outcome: "done" });
  await e.restart();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(e.starter.runs.length, 2);

  e.starter.script = [{ tool: "connection-engine", name: "ask_action", arguments: { ...SEND, input: { ...SEND.input, text: "Make it nine." } } }, { turn: "It waits." }];
  await e.send(1, "Actually, nine.");
  const declined = ce.actions.at(-1)!;
  Object.assign(declined, { status: "failed", deniedBy: null, approvedBy: null, reason: "removed" });
  ce.emit("run finished", { kind: "action", action: declined.id, account: declined.account, operation: declined.operation, outcome: "failed" });
  await until(async () => (await partsOf(e, 1))[2][1].now.status === "failed", "the action failed");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(e.starter.runs.length, 3, "an action that failed before anyone approved it starts no turn");
});

test("an action that settles while its conversation answers has it go on once that turn ends (M1a)", async (t) => {
  const e = await withConversations(t);
  const ce = e.connectionEngine;
  ce.operations.push({ ...read("webmail", "send-mail", []), effect: "action" });
  data(await e.begin("claude code"));
  e.starter.script = [{ tool: "connection-engine", name: "ask_action", arguments: SEND }, { turn: "It waits for your approval." }];
  await e.send(1, "Tell Anna I'll be there at eight.");
  const [action] = ce.actions;
  let release!: () => void;
  ce.askGate = new Promise<void>((resolve) => (release = resolve));
  e.starter.script = [{ tool: "connection-engine", name: "ask_action", arguments: { ...SEND, input: { ...SEND.input, text: "And bring cake." } } }, { turn: "That one waits too." }];
  const sent = data(await e.call("conversation.send", { id: 1, text: "And tell her I'll bring cake." }));
  await until(() => ce.mcpCalls.filter((c) => c.tool === "ask_action").length === 2, "the second ask");
  Object.assign(action, { status: "done", approvedBy: "the person's device", receipt: { id: "sent-1" } });
  ce.emit("run finished", { kind: "action", action: action.id, account: action.account, operation: action.operation, outcome: "done" });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(e.starter.runs.length, 2, "not while it answers");
  e.starter.script = [{ turn: "Sent." }];
  release();
  ce.askGate = undefined;
  await until(async () => data(await e.call("run.get", { id: sent.run })).run.outcome !== null, "the second turn's end");
  await until(() => e.starter.runs.length === 3, "the turn after it");
  assert.match(e.starter.runs[2]!.run.stdin!, new RegExp(`^The person approved the action you asked for \\(action ${action.id}\\)`));
});

test("the person's waiting message goes before the turn the engine starts after an action settled (M1a)", async (t) => {
  const e = await withConversations(t);
  const ce = e.connectionEngine;
  ce.operations.push({ ...read("webmail", "send-mail", []), effect: "action" });
  data(await e.begin("claude code"));
  e.starter.script = [{ tool: "connection-engine", name: "ask_action", arguments: SEND }, { turn: "It waits for your approval." }];
  await e.send(1, "Tell Anna I'll be there at eight.");
  const [action] = ce.actions;
  e.starter.script = [{ hang: true }];
  data(await e.call("conversation.send", { id: 1, text: "Plan my week." }));
  await until(() => e.starter.runs.length === 2, "the second message's agent VM");
  data(await e.call("conversation.send", { id: 1, text: "And next week?" }));
  Object.assign(action, { status: "done", approvedBy: "the person's device", receipt: { id: "sent-1" } });
  ce.emit("run finished", { kind: "action", action: action.id, account: action.account, operation: action.operation, outcome: "done" });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(e.starter.runs.length, 2, "not while it answers");
  e.starter.script = [{ turn: "answer" }];
  data(await e.call("conversation.cancel", { id: 1 }));
  await until(() => e.starter.runs.length === 4, "the waiting message's turn, then the action's");
  assert.match(e.starter.runs[2]!.run.stdin!, /^The person wrote the message below/);
  assert.match(e.starter.runs[3]!.run.stdin!, new RegExp(`^The person approved the action you asked for \\(action ${action.id}\\)`));
});

test("an uncertain action of a message the person asked for again shows as the new one in the conversation, after the next message", async (t) => {
  const e = await withConversations(t);
  const ce = e.connectionEngine;
  ce.operations.push({ ...read("webmail", "send-mail", []), effect: "action" });
  data(await e.begin("claude code"));
  e.starter.script = [{ tool: "connection-engine", name: "ask_action", arguments: SEND }, { turn: "It waits for your approval." }];
  await e.send(1, "Tell Anna I'll be there at eight.");
  const [first] = ce.actions;
  first.status = "uncertain";
  ce.emit("run finished", { kind: "action", action: first.id, account: first.account, operation: first.operation, outcome: "uncertain" });
  await until(async () => (await partsOf(e, 1))[0][1].now.status === "uncertain", "the action uncertain");
  const renewed = { ...first, id: "6f4c1a2b-3c4d-4e5f-8a9b-0c1d2e3f4a5b", status: "pending", askedBy: "the person's device" };
  Object.assign(first, { settledBy: "the person's device", askedAgain: renewed.id });
  ce.actions.push(renewed);

  e.starter.script = [{ turn: "answer" }];
  await e.send(1, "Did it go?");

  const [parts] = await partsOf(e, 1);
  assert.deepEqual([parts[1].part, parts[1].now], [{ kind: "action", action: renewed.id }, { status: "pending", outcome: null }]);
});

const EVENING = {
  name: "evening", kind: "fixed run", accounts: [MAIL], when: "by hand",
  what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails", input: { count: 3 } }] },
};
const TILE = { view: { type: "col", gap: "sm", children: [{ type: "text", role: "title", value: { $from: "mail", path: "said", as: "text" }, key: "text" }, { type: "text", role: "meta", value: "nieuwste mail", key: "small" }] } };

test("one open proposal per widget or task in a conversation: a new one replaces the open ones, whose cards show them handled; another task's stays", async (t) => {
  const e = await withConversations(t);
  data(await e.begin("claude code"));
  data(await e.begin("claude code"));
  const two = (why: string) => [{ tile: TILE, why }, { tile: { view: TILE.view.children[0] }, why: "Its words only." }, { tile: { view: TILE.view.children[1] }, why: "Quiet." }];
  e.starter.script = [engineTool("propose_task", { change: "new", task: EVENING, options: two("First.") }), engineTool("propose_task", { change: "new", task: { ...EVENING, name: "night" } }), { turn: "answer" }];
  await e.send(1, "Show my newest mail.");
  e.starter.script = [engineTool("propose_task", { change: "new", task: EVENING, options: two("Elsewhere.") }), { turn: "answer" }];
  await e.send(2, "Show my newest mail too.");
  e.starter.script = [engineTool("propose_task", { change: "new", task: EVENING, options: two("Second.") }), { turn: "answer" }];
  await e.send(1, "Smaller, please.");
  assert.deepEqual(data(await e.call("proposal.list")).proposals.map((p: any) => [p.id, p.name, p.from.task]), [
    [2, "night", "conversation 1"], [3, "evening", "conversation 2"], [4, "evening", "conversation 1"],
  ], "the first evening is replaced; night and the other conversation's stay");
  const [first, second] = await partsOf(e, 1);
  assert.deepEqual(first.filter((p: any) => p.part.kind === "proposal").map((p: any) => [p.part.proposal, p.now.waiting]), [[1, false], [2, true]]);
  assert.deepEqual(second.filter((p: any) => p.part.kind === "proposal").map((p: any) => [p.part.proposal, p.now.waiting]), [[4, true]]);
});

test("a widget the assistant proposes is in the conversation by its task proposal: drawn as an example with the canvases it may go on, until it is settled", async (t) => {
  const e = await withConversations(t);
  const ochtend = (await bareCanvas(e.call, "Ochtend"));
  const weekend = (await bareCanvas(e.call, "Weekend"));
  data(await e.begin("claude code"));
  const three = [{ tile: TILE, why: "The newest mail." }, { tile: { view: TILE.view.children[0] }, why: "Its words only." }, { tile: { view: TILE.view.children[1] }, why: "Quiet." }];
  e.starter.script = [
    engineTool("propose_task", { change: "new", task: EVENING, tile: TILE }), engineTool("propose_task", { change: "new", task: EVENING, options: three.slice(0, 2) }),
    engineTool("propose_task", { change: "new", task: EVENING, widget: 999, tile: TILE }),
    engineTool("propose_task", { change: "new", task: EVENING, options: three }), engineTool("propose_task", { change: "off", name: "nothing" }), { turn: "answer" },
  ];
  await e.send(1, "Show my newest mail.");
  const refused = toolResults(e.starter.runs[0]!).slice(0, 3);
  assert.deepEqual(refused.map((r) => [r.isError, r.text]), [
    ...Array(2).fill([true, 'A new widget comes as 3 options to choose from ("options"), also for a clear ask: each its own main block and the size its data fills, each with one line why. The person chooses.']),
    [true, "There is no widget 999: get_task gives a task's tiles with their ids."],
  ]);
  let [parts] = await partsOf(e, 1);
  const proposal = parts.find((p: any) => p.part.kind === "proposal");
  assert.deepEqual(proposal.part, { kind: "proposal", proposal: 1 });
  const { options, ...rest } = proposal.now;
  assert.deepEqual(rest, { waiting: true, change: "new", name: "evening", tile: null, suggestion: null, canvases: [ochtend.id, weekend.id] });
  assert.deepEqual(options.map((o: any) => [o.why, o.size]), [["The newest mail.", "square"], ["Its words only.", "square"], ["Quiet.", "square"]]);
  const [{ tile }] = options;
  assert.deepEqual([tile.task, tile.view.children.map((b: any) => b.parts), tile.hasDetail, tile.at, tile.source], [
    "evening", [[{ value: null }], [{ text: "nieuwste mail" }]], false, null, [{ account: MAIL, source: "webmail", name: "test mailbox" }],
  ], "an example before any run: its value from the result not there yet");
  assert.equal(parts.filter((p: any) => p.part.kind === "proposal").length, 1, "a refused proposal is none");

  data(await e.call("proposal.no", { id: 1 }));
  [parts] = await partsOf(e, 1);
  assert.deepEqual(parts.find((p: any) => p.part.kind === "proposal").now, { waiting: false });
});
