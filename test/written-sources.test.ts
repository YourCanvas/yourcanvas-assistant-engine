import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { toolResults } from "./support/agent-task.ts";
import { inZone, testEngine, until } from "./support/engine.ts";
import { account, MAIL, read } from "./support/task.ts";

const data = (answer: { ok: boolean; data?: unknown; error?: unknown }): any => {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.data;
};
const refused = (answer: { ok: boolean; error?: any }) => {
  assert.equal(answer.ok, false, JSON.stringify(answer));
  return answer.error as { kind: string; message: string };
};
const engineTool = (name: string, args: object) => ({ tool: "assistant-engine", name, arguments: args });

const SOURCE = { id: "lobsters", name: "Lobsters", category: "news", site: "https://lobste.rs", kind: "open", operationOrigins: ["https://lobste.rs"], contact: "https://lobste.rs/about", pacing: { minIntervalMs: 1000 } };
const HOTTEST = {
  id: "hottest.list", title: "The hottest stories", description: "The stories on Lobsters's front page now: title, link and score.", effect: "read",
  sends: "Nothing of yours goes out. The engine asks Lobsters (lobste.rs) for its front page.",
  input: { type: "object", properties: {}, additionalProperties: false },
  output: {
    type: "object", required: ["items"], additionalProperties: false,
    properties: { items: { type: "array", items: { type: "object", required: ["title", "link"], additionalProperties: false, properties: { title: { type: "string" }, link: { type: ["string", "null"] } } } } },
  },
  steps: [{ fetch: "/hottest.json", body: "json" }, { extract: { items: { path: "stories", each: { title: { path: "title", type: "text" }, link: { path: "url", type: "url", default: null } } } }, as: "hottest" }],
  returns: "hottest",
};
const FILES = { "source.json": SOURCE, "operations/hottest.list.json": HOTTEST };
const WHY = "You asked for Lobsters, and no source in the list reads it.";

async function talking(t: TestContext) {
  const e = await testEngine(t);
  const ce = e.connectionEngine;
  ce.accounts.push(account(MAIL, "webmail", "test mailbox"));
  ce.operations.push(read("webmail", "newest-mails", [MAIL]));
  await e.listed();
  const file = path.join(e.home, "sign-in.json");
  writeFileSync(file, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", file)).ok, true);
  e.vendor.claudeReply = () => "Done.";
  data(await e.call("conversation.start", {}));
  const send = async (text: string) => {
    const sent = data(await e.call("conversation.send", { id: 1, text }));
    await until(async () => data(await e.call("run.get", { id: sent.run })).run.outcome !== null, `the end of run ${sent.run}`);
    return sent;
  };
  const parts = async () => data(await e.call("conversation.get", { id: 1 })).messages.flatMap((m: any) => m.parts);
  return { ...e, send, parts };
}

test("the assistant writes a source: checked first, what fails comes back to fix; a passing one waits in the conversation, marked written, with its own facts and its file", async (t) => {
  const e = await talking(t);
  e.starter.script = [
    engineTool("source_format", {}),
    engineTool("propose_written_source", { files: { ...FILES, "operations/hottest.list.json": { ...HOTTEST, steps: [HOTTEST.steps[0], { ...HOTTEST.steps[1], extract: { items: { path: "", each: {} } } }] } }, why: WHY }),
    engineTool("propose_written_source", { files: { ...FILES, "source.json": { ...SOURCE, id: "imported.lobsters" } }, why: WHY }),
    engineTool("propose_written_source", { files: { ...FILES, "notes.md": {} }, why: WHY }),
    engineTool("propose_written_source", { files: FILES, why: WHY }),
    engineTool("propose_written_source", { files: FILES, why: WHY }),
    { turn: "I wrote a source for Lobsters. It waits for you to add it." },
  ];
  await e.send("Make me a source for Lobsters.");
  const results = toolResults(e.starter.runs[0]);
  assert.match(JSON.parse(results[0]!.text).format, /^# The package format/);
  assert.equal(results[1]!.isError, true);
  assert.match(results[1]!.text, /^The source does not pass the check: .*path must match pattern/);
  assert.match(results[2]!.text, /without imported\./);
  assert.match(results[3]!.text, /notes\.md is no file of a source/);
  assert.ok(!results[4]!.isError, results[4]!.text);
  assert.deepEqual(JSON.parse(results[4]!.text).source, "imported.lobsters");
  assert.match(results[5]!.text, /waits already for the person/, "one waits per source");

  const [part] = (await e.parts()).filter((p: any) => p.part.kind === "source proposal");
  assert.deepEqual(part.part, { kind: "source proposal", proposal: 1, source: "imported.lobsters", why: WHY, written: true });
  assert.deepEqual(part.now.state, "waiting");
  assert.deepEqual(part.now.source, {
    id: "imported.lobsters", name: "Lobsters", kind: "open", signIn: false,
    operations: [{ title: "The hottest stories", effect: "read", sends: HOTTEST.sends }],
  });
  const [listed] = data(await e.call("source-proposal.list", {})).proposals;
  assert.equal(listed.written, true);
  assert.equal(listed.facts.name, "Lobsters");
  const { file } = data(await e.call("source-proposal.file", { id: 1 }));
  assert.equal(JSON.parse(file).id, "lobsters", "the shared file, as a person would import one");
  assert.equal(e.connectionEngine.requests.some((r) => r.path.startsWith("/packages/import") || r.path === "/packages"), false, "this engine imports nothing");
});

test("a written source is added only once the connection engine has that very copy imported, and the assistant is told once", async (t) => {
  const e = await talking(t);
  e.starter.script = [engineTool("propose_written_source", { files: FILES, why: WHY }), { turn: "It waits for you." }];
  await e.send("Make me a source for Lobsters.");
  const { file } = data(await e.call("source-proposal.file", { id: 1 }));
  const notThere = { kind: "refused", code: "source not added", source: "imported.lobsters" };
  assert.deepEqual(refused(await e.call("source-proposal.added", { id: 1 })), notThere);
  e.connectionEngine.imported.set("imported.lobsters", `${file} `);
  assert.deepEqual(refused(await e.call("source-proposal.added", { id: 1 })), notThere, "another copy is not this one");
  e.connectionEngine.imported.set("imported.lobsters", file);
  assert.equal(data(await e.call("source-proposal.added", { id: 1 })).state, "added");
  assert.equal(data(await e.call("source-proposal.added", { id: 1 })).state, "added", "said again, the same");

  e.starter.script = [{ turn: "Lobsters is there." }];
  await e.send("Done.");
  assert.match(e.starter.runs[1]!.run.stdin!, /- imported\.lobsters \(Lobsters\), which you proposed: it is added now/);
});

test("test_read: only on an account in the prompt, through the connection engine's test read, which gives the shape and never the content", async (t) => {
  inZone(t, "America/Halifax");
  const e = await talking(t);
  e.starter.script = [
    engineTool("test_read", { account: "nobody", operation: "newest-mails" }),
    engineTool("test_read", { account: MAIL, draft: { id: "newest-mails" }, input: {} }),
    { turn: "The list has two items." },
  ];
  await e.send("Does my mailbox source read the list?");
  const [outside, shaped] = toolResults(e.starter.runs[0]);
  assert.equal(outside!.isError, true);
  assert.match(outside!.text, /an account id from your prompt/);
  assert.deepEqual(e.connectionEngine.testReads, [{ account: MAIL, draft: { id: "newest-mails" }, input: {}, timeZone: "America/Halifax" }]);
  assert.equal(JSON.parse(shaped!.text).output.items.list, 2);
});

test("list_mcp_servers gives each server's address, status and its tools' states, never a key; propose_mcp_server shows the person's Add screen and reaches nothing", async (t) => {
  const e = await talking(t);
  e.connectionEngine.mcpServers.push({
    account: "a-1", url: "https://mcp.linear.app/mcp", name: "Linear", addedAt: "2026-12-08T10:00:00Z", listedAt: "2026-12-08T10:00:01Z", problem: null, keyed: true,
    tools: [
      { name: "list_issues", title: "List issues", description: "", input: { type: "object" }, state: "active", on: true, mode: "free", hints: {} },
      { name: "create_issue", title: "Create issue", description: "", input: { type: "object" }, state: "active", on: true, mode: "ask", hints: {} },
      { name: "delete_issue", title: "Delete issue", description: "", input: { type: "object" }, state: "new", on: false, mode: "ask", hints: {} },
    ],
  }, {
    account: "a-2", url: "https://mcp.notion.com/mcp", name: "Notion", addedAt: "2026-12-08T10:00:00Z", listedAt: null, problem: { code: "mcp needs sign-in" }, keyed: false, tools: [],
  });
  const WHY_SERVER = "GitHub's own server lets me read your issues and pull requests.";
  e.starter.script = [
    engineTool("list_mcp_servers", {}),
    engineTool("propose_mcp_server", { address: "https://api.githubcopilot.com/mcp/?api_key=abc", why: WHY_SERVER }),
    engineTool("propose_mcp_server", { address: "https://user:pw@api.githubcopilot.com/mcp/", why: WHY_SERVER }),
    engineTool("propose_mcp_server", { address: "https://mcp.linear.app/mcp/", why: WHY_SERVER }),
    engineTool("propose_mcp_server", { address: "https://api.githubcopilot.com/mcp/", why: WHY_SERVER }),
    { turn: "Add GitHub's server on the screen the app shows." },
  ];
  await e.send("What servers do I have? And add GitHub.");
  const [list, keyed, user, there, made] = toolResults(e.starter.runs[0]);
  assert.deepEqual(JSON.parse(list!.text).servers, [
    { name: "Linear", address: "https://mcp.linear.app/mcp", status: "works", tools: [
      { name: "list_issues", state: "without asking" }, { name: "create_issue", state: "ask first" }, { name: "delete_issue", state: "off", waits: "new: off until the person looks at it" },
    ] },
    { name: "Notion", address: "https://mcp.notion.com/mcp", status: "needs sign-in", tools: [] },
  ]);
  for (const r of [keyed, user]) assert.match(r!.text, /without a key, a password or anything secret/);
  assert.match(there!.text, /added this server already, as "Linear"/);
  assert.ok(!made!.isError, made!.text);
  const shown = (await e.parts()).filter((p: any) => p.part.kind === "mcp proposal");
  assert.deepEqual(shown.map((p: any) => p.part), [{ kind: "mcp proposal", address: "https://api.githubcopilot.com/mcp/", why: WHY_SERVER }]);
  const asked = e.connectionEngine.requests.filter((r) => r.device !== undefined).map((r) => `${r.method} ${new URL(r.path, "http://x").pathname}`);
  assert.ok(!asked.some((r) => /^(POST|PUT|DELETE) \/mcp-servers/.test(r)), "nothing is added, probed or switched");
});

test("a conversation has the tools that write a source, test a read and list or suggest MCP servers; none adds anything", async (t) => {
  const e = await talking(t);
  e.starter.script = [{ turn: "Hi." }];
  await e.send("Hi");
  const init = JSON.parse(e.starter.runs[0]!.events.find((l) => l.line.includes('"init"'))!.line);
  const tools = init.tools.filter((n: string) => n.startsWith("mcp__assistant-engine__")).map((n: string) => n.replace("mcp__assistant-engine__", ""));
  for (const name of ["source_format", "propose_written_source", "test_read", "list_mcp_servers", "propose_mcp_server"]) assert.ok(tools.includes(name), `a conversation has ${name}`);
});
