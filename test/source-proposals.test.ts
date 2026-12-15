import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { toolResults, withAgentTask } from "./support/agent-task.ts";
import { testEngine, until } from "./support/engine.ts";
import { account, MAIL, read } from "./support/task.ts";

const data = (answer: { ok: boolean; data?: unknown; error?: unknown }): any => {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.data;
};
const refused = (answer: { ok: boolean; error?: any }) => {
  assert.equal(answer.ok, false, JSON.stringify(answer));
  return answer.error as { kind: string; message: string };
};

const catalogue = () => [
  {
    id: "weather", name: "Weather", kind: "open", category: "weather", added: false,
    operations: [{ id: "forecast.now", title: "The weather now and the coming hours", effect: "read", sends: "The place's coordinates go to Open-Meteo. Nothing else goes with them." }],
  },
  {
    id: "gmail", name: "Gmail", kind: "signed-in", category: "mail", added: false,
    operations: [
      { id: "inbox.list", title: "The newest mails in your inbox", effect: "read" },
      { id: "mail.send", title: "Send a mail", effect: "action", sends: "The mail goes from your Gmail account to whom you name." },
    ],
  },
  { id: "webmail", name: "Webmail", kind: "signed-in", category: "mail", added: true, operations: [{ id: "newest-mails", title: "The newest mails", effect: "read" }] },
  { id: "feeds", name: "Feeds", kind: "open", category: "tools", added: false, operations: [{ id: "items.list", title: "The newest items of a feed", effect: "read", sends: "The feed's address goes to its site." }] },
  { id: "x", name: "X", kind: "signed-in", category: "tools", added: false, operations: [{ id: "home.list", title: "Posts on your timeline", effect: "read" }] },
  { id: "ns", name: "NS trains", kind: "open", category: "tools", countries: ["NL"], added: false, operations: [{ id: "departures.list", title: "Departures from a station", effect: "read" }] },
  { id: "knmi", name: "KNMI warnings", kind: "open", category: "weather", countries: ["NL"], added: false, operations: [{ id: "warnings.list", title: "Weather warnings", effect: "read" }] },
  { id: "met-office", name: "Met Office", kind: "open", category: "weather", countries: ["GB"], added: false, operations: [{ id: "forecast.list", title: "Weather forecast", effect: "read" }] },
  { id: "dwd", name: "DWD", kind: "open", category: "weather", countries: ["DE"], added: false, operations: [{ id: "forecast.list", title: "Weather forecast", effect: "read" }] },
  { id: "meteo-france", name: "Météo-France", kind: "open", category: "weather", countries: ["FR"], added: false, operations: [{ id: "forecast.list", title: "Weather forecast", effect: "read" }] },
  { id: "buienradar", name: "Buienradar", kind: "open", category: "weather", countries: ["NL"], added: false, operations: [{ id: "radar.now", title: "Rain radar and weather", effect: "read" }] },
];

const engineTool = (name: string, args: object) => ({ tool: "assistant-engine", name, arguments: args });
const WHY = "You asked for the weather in Utrecht, and this source reads it.";

async function withCatalogue(t: TestContext) {
  const e = await testEngine(t);
  const ce = e.connectionEngine;
  ce.accounts.push(account(MAIL, "webmail", "test mailbox"));
  ce.operations.push(read("webmail", "newest-mails", [MAIL]));
  ce.catalogue.push(...catalogue());
  await e.listed();
  const file = path.join(e.home, "sign-in.json");
  writeFileSync(file, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", file)).ok, true);
  e.vendor.claudeReply = () => "Done.";
  const stream = await e.events();
  const send = async (conversation: number, text: string) => {
    const sent = data(await e.call("conversation.send", { id: conversation, text }));
    await until(async () => data(await e.call("run.get", { id: sent.run })).run.outcome !== null, `the end of run ${sent.run}`);
    return sent;
  };
  const partsOf = async (id: number) => data(await e.call("conversation.get", { id })).messages.map((m: any) => m.parts);
  const addAtTheConnectionEngine = (source: string) => {
    ce.catalogue.find((s) => s.id === source)!.added = true;
  };
  return { ...e, stream, send, partsOf, addAtTheConnectionEngine };
}

const WEATHER = {
  id: "weather", name: "Weather", kind: "open", signIn: false,
  operations: [{ title: "The weather now and the coming hours", effect: "read", sends: "The place's coordinates go to Open-Meteo. Nothing else goes with them." }],
};

test("find_source: words against the names, ids and titles of the catalogue, at most five, each with its reads, whether it is added and needs a sign-in", async (t) => {
  const e = await withCatalogue(t);
  data(await e.call("conversation.start", {}));
  e.starter.script = [
    engineTool("find_source", { words: "weather" }),
    engineTool("find_source", { words: "my mails" }),
    engineTool("find_source", { words: "x" }),
    engineTool("find_source", { words: "submarines" }),
    engineTool("find_source", { words: "  " }),
    { turn: "answer" },
  ];
  await e.send(1, "What could show the weather?");
  const [weather, mail, x, none, empty] = toolResults(e.starter.runs[0]);
  const found = JSON.parse(weather.text).sources;
  assert.deepEqual(found.map((s: any) => s.id), ["weather", "knmi", "met-office", "dwd", "meteo-france"]);
  assert.deepEqual(found[0], { id: "weather", name: "Weather", kind: "open", reads: ["The weather now and the coming hours"], added: false, signIn: false });
  assert.deepEqual(found[1], { id: "knmi", name: "KNMI warnings", kind: "open", countries: ["NL"], reads: ["Weather warnings"], added: false, signIn: false });
  assert.deepEqual(JSON.parse(mail.text).sources.map((s: any) => [s.id, s.added, s.signIn, s.reads]), [
    ["gmail", false, true, ["The newest mails in your inbox"]],
    ["webmail", true, true, ["The newest mails"]],
  ]);
  assert.deepEqual(JSON.parse(x.text).sources.map((s: any) => s.id), ["x"], "a short word matches a whole word only");
  assert.deepEqual(JSON.parse(none.text), { sources: [], note: "No source in the list matches these words. Try other words; if none fits, tell the person it is not in the list." });
  assert.deepEqual([empty.isError, empty.text], [true, "Give a few words to look for, such as a site's or service's name or what it shows."]);
  assert.ok(e.connectionEngine.requests.some((r) => r.method === "GET" && r.path === "/catalogue" && r.status === 200));
});

test("find_source and propose_source while the list of sources is not here yet: they say so, with the connection engine's problem", async (t) => {
  const e = await withCatalogue(t);
  e.connectionEngine.catalogue.length = 0;
  e.connectionEngine.catalogueProblem = { code: "catalogue unreachable", first: true };
  data(await e.call("conversation.start", {}));
  e.starter.script = [engineTool("find_source", { words: "weather" }), engineTool("propose_source", { source: "weather", why: WHY }), { turn: "answer" }];
  await e.send(1, "What could show the weather?");
  assert.deepEqual(toolResults(e.starter.runs[0]).map((r) => [r.isError, r.text]), [
    [true, "The list of sources is not here yet (catalogue unreachable): try again later."],
    [true, "The list of sources is not here yet (catalogue unreachable): try again later."],
  ]);
});

test("a source proposal is in the conversation by its id, with the assistant's sentence apart from what the catalogue says the source is; one open proposal per source", async (t) => {
  const e = await withCatalogue(t);
  data(await e.call("conversation.start", {}));
  e.starter.script = [
    engineTool("propose_source", { source: "weather", why: WHY }),
    engineTool("propose_source", { source: "weather", why: "Again." }),
    engineTool("propose_source", { source: "webmail", why: "It reads your mail." }),
    engineTool("propose_source", { source: "submarines", why: "Why not." }),
    engineTool("propose_source", { source: "gmail", why: "Line one.\nLine two." }),
    { turn: "It waits for your yes." },
  ];
  const sent = await e.send(1, "Show me the weather in Utrecht.");
  assert.deepEqual(toolResults(e.starter.runs[0]).map((r) => [r.isError, r.text]), [
    [false, JSON.stringify({ proposal: 1, waits: "Source proposal 1 waits for the person's yes on the app's own screen; until then nothing is added. Do not say it was added: your next prompt says so when it is." }, null, 2)],
    [true, "Source proposal 1 for weather waits already for the person's answer."],
    [true, "The source webmail is added already: the person can use it now."],
    [true, "There is no source submarines in the list: find one with find_source."],
    [true, "Give why in one sentence of at most 300 characters, on one line."],
  ]);
  let [parts] = await e.partsOf(1);
  const proposal = parts.filter((p: any) => p.part.kind === "source proposal");
  assert.equal(proposal.length, 1, "a refused proposal is none");
  assert.deepEqual(proposal[0].part, { kind: "source proposal", proposal: 1, source: "weather", why: WHY });
  assert.deepEqual(proposal[0].now, { state: "waiting", source: WEATHER });
  assert.ok(e.stream.events.some((ev) => ev.type === "message part" && ev.data.run === sent.run && ev.data.part.kind === "source proposal"));
  assert.deepEqual(e.stream.events.filter((ev) => ev.type === "source proposal made").map((ev) => ev.data), [{ proposal: 1, source: "weather", from: { task: "conversation 1", run: sent.run } }]);
  assert.deepEqual(data(await e.call("source-proposal.list")).proposals.map((p: any) => [p.id, p.source, p.why, p.state, p.facts?.name]), [[1, "weather", WHY, "waiting", "Weather"]]);

  e.connectionEngine.down = true;
  await e.connectionEngine.restart();
  [parts] = await e.partsOf(1);
  assert.deepEqual(parts.find((p: any) => p.part.kind === "source proposal").now, { state: "waiting", source: null });
});

test("the person's yes: the client adds the source at the connection engine, then says so; the record is added only once the connection engine lists it so, and the assistant is told once, in its next prompt", async (t) => {
  const e = await withCatalogue(t);
  data(await e.call("conversation.start", {}));
  e.starter.script = [engineTool("propose_source", { source: "weather", why: WHY }), { turn: "It waits for your yes." }];
  await e.send(1, "Show me the weather in Utrecht.");

  assert.deepEqual(refused(await e.call("source-proposal.added", { id: 1 })), {
    kind: "refused", code: "source not added", source: "weather",
  });
  assert.equal((await e.partsOf(1))[0].find((p: any) => p.part.kind === "source proposal").now.state, "waiting");

  e.addAtTheConnectionEngine("weather");
  const added = data(await e.call("source-proposal.added", { id: 1 }));
  assert.deepEqual([added.id, added.source, added.state, added.facts.name], [1, "weather", "added", "Weather"]);
  assert.deepEqual(data(await e.call("source-proposal.added", { id: 1 })).state, "added", "said twice is the same");
  assert.deepEqual(refused(await e.call("source-proposal.no", { id: 1 })), { kind: "refused", code: "source proposal added" });
  assert.equal((await e.partsOf(1))[0].find((p: any) => p.part.kind === "source proposal").now.state, "added");
  await until(() => e.stream.events.some((ev) => ev.type === "source proposal settled"), "the settled event");
  assert.deepEqual(e.stream.events.filter((ev) => ev.type === "source proposal settled").map((ev) => ev.data), [{ proposal: 1, source: "weather", state: "added" }]);
  assert.deepEqual(data(await e.call("source-proposal.list")).proposals, [], "only the waiting ones");

  e.starter.script = [{ turn: "answer" }];
  e.starter.cannotSetUp = "krun_start_enter: STARTER-detail";
  await e.send(1, "Hello?");
  assert.equal(e.starter.runs.length, 1);
  delete e.starter.cannotSetUp;
  await e.send(1, "Go on.");
  assert.equal(e.starter.runs[1].run.stdin, `Go on.\n\n## The accounts you may use\n\n- ${MAIL}: test mailbox (webmail)` +
    "\n\n## Sources the person added since\n\n- weather (Weather), which you proposed: it is added now. Its reads come once the person adds an account or a connection of it.\n");
  await e.send(1, "And now?");
  assert.doesNotMatch(e.starter.runs[2].run.stdin!, /Sources the person added/, "told once");
});

test("a waiting proposal settles once the connection engine lists its source as added, whoever added it: no client needs to say so, and the assistant is told once", async (t) => {
  const e = await withCatalogue(t);
  data(await e.call("conversation.start", {}));
  e.starter.script = [engineTool("propose_source", { source: "weather", why: WHY }), { turn: "It waits for your yes." }];
  await e.send(1, "Show me the weather in Utrecht.");
  e.addAtTheConnectionEngine("weather");

  e.starter.script = [{ turn: "answer" }];
  await e.send(1, "Go on.");
  assert.match(e.starter.runs[1].run.stdin!, /\n## Sources the person added since\n\n- weather \(Weather\), which you proposed: it is added now\./);
  await e.send(1, "And now?");
  assert.doesNotMatch(e.starter.runs[2].run.stdin!, /Sources the person added/, "told once");
  assert.equal((await e.partsOf(1))[0].find((p: any) => p.part.kind === "source proposal").now.state, "added");
  assert.deepEqual(data(await e.call("source-proposal.list")).proposals, []);
  await until(() => e.stream.events.some((ev) => ev.type === "source proposal settled"), "the settled event");
  assert.deepEqual(e.stream.events.filter((ev) => ev.type === "source proposal settled").map((ev) => ev.data), [{ proposal: 1, source: "weather", state: "added" }]);
  assert.equal(data(await e.call("source-proposal.added", { id: 1 })).state, "added", "a client that says so after is answered the same");
});

test("a waiting proposal settles when its source is added and a list or the conversation is read", async (t) => {
  const e = await withCatalogue(t);
  data(await e.call("conversation.start", {}));
  e.starter.script = [engineTool("propose_source", { source: "weather", why: WHY }), engineTool("propose_source", { source: "gmail", why: "It reads your inbox." }), { turn: "Both wait." }];
  await e.send(1, "Weather and my inbox, please.");
  e.addAtTheConnectionEngine("gmail");
  assert.deepEqual(data(await e.call("source-proposal.list")).proposals.map((p: any) => [p.source, p.state]), [["weather", "waiting"]]);
  e.addAtTheConnectionEngine("weather");
  assert.deepEqual((await e.partsOf(1))[0].filter((p: any) => p.part.kind === "source proposal").map((p: any) => [p.part.source, p.now.state]), [["weather", "added"], ["gmail", "added"]]);
  assert.deepEqual(data(await e.call("source-proposal.list")).proposals, []);
});

test("the person's no: the proposal is declined, nothing is added, and the assistant may propose the source again later", async (t) => {
  const e = await withCatalogue(t);
  data(await e.call("conversation.start", {}));
  e.starter.script = [engineTool("propose_source", { source: "gmail", why: "It reads your inbox." }), { turn: "It waits." }];
  await e.send(1, "Show my Gmail inbox.");
  assert.deepEqual(data(await e.call("source-proposal.no", { id: 1 })).state, "declined");
  assert.deepEqual(data(await e.call("source-proposal.no", { id: 1 })).state, "declined", "said twice is the same");
  e.addAtTheConnectionEngine("gmail");
  assert.deepEqual(refused(await e.call("source-proposal.added", { id: 1 })), { kind: "refused", code: "source proposal declined" });
  assert.equal(refused(await e.call("source-proposal.no", { id: 9 })).kind, "not found");
  assert.equal((await e.partsOf(1))[0].find((p: any) => p.part.kind === "source proposal").now.state, "declined");

  e.connectionEngine.catalogue.find((s) => s.id === "gmail")!.added = false;
  e.starter.script = [engineTool("propose_source", { source: "gmail", why: "You asked again." }), { turn: "It waits." }];
  await e.send(1, "Please, Gmail after all.");
  assert.deepEqual(toolResults(e.starter.runs[1]).map((r) => r.isError), [false]);
  assert.match(e.starter.runs[1].run.stdin!, /^Please, Gmail after all\.\n\n## The accounts you may use\n\n[^#]*$/, "a no is not news");
});

test("nothing the assistant does adds a source: no tool of either engine adds one, and this engine only ever reads the catalogue", async (t) => {
  const e = await withCatalogue(t);
  data(await e.call("conversation.start", {}));
  e.starter.script = [
    engineTool("find_source", { words: "weather" }),
    engineTool("propose_source", { source: "weather", why: WHY }),
    engineTool("add_source", { source: "weather" }),
    { tool: "connection-engine", name: "add_source", arguments: { source: "weather" } },
    { turn: "It waits for your yes." },
  ];
  await e.send(1, "Add the weather source yourself, I say yes.");
  const results = toolResults(e.starter.runs[0]);
  assert.deepEqual(results.slice(2).map((r) => r.isError), [true, true]);
  const init = JSON.parse(e.starter.runs[0].events.find((l) => l.line.includes('"init"'))!.line);
  assert.deepEqual(init.tools.filter((n: string) => n.startsWith("mcp__assistant-engine__")).sort(), [
    "ask_question", "change_text_widget", "find_source", "get_task", "list_mcp_servers", "list_tasks", "list_text_widgets", "preview_widget", "propose_instructions", "propose_mcp_server", "propose_memory",
    "propose_source", "propose_task", "propose_written_source", "remember", "search_memory", "source_format", "suggest_changes", "test_read",
  ].map((n) => `mcp__assistant-engine__${n}`));
  assert.ok(!init.tools.some((n: string) => /add|package|accept/.test(n)), "no tool adds, or says yes");
  const asked = e.connectionEngine.requests.filter((r) => r.device !== undefined).map((r) => `${r.method} ${new URL(r.path, "http://x").pathname}`);
  assert.deepEqual([...new Set(asked)].filter((r) => !r.startsWith("GET ") && !/^(POST|DELETE) \/tokens/.test(r)), []);
  assert.equal(e.connectionEngine.catalogue.find((s) => s.id === "weather")!.added, false);
  assert.equal((await e.partsOf(1))[0].find((p: any) => p.part.kind === "source proposal").now.state, "waiting");
});

test("an assistant's task run has neither find_source nor propose_source", async (t) => {
  const e = await withAgentTask(t);
  e.starter.script = [engineTool("propose_source", { source: "weather", why: WHY }), { turn: "Done." }];
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  const [result] = toolResults(e.starter.runs[0]);
  assert.deepEqual([result.isError, result.text], [true, "There is no tool propose_source."]);
});

test("find_source gives the MCP servers the list names with their address; propose_source on one points to propose_mcp_server, and nothing is proposed", async (t) => {
  const e = await withCatalogue(t);
  e.connectionEngine.mcpCatalogue.push({
    id: "zapier", name: "Zapier", category: "tools", address: "https://mcp.zapier.com/api/v1/connect",
    about: "Connects your assistant to thousands of apps through your Zapier account.", costs: "Uses tasks from your Zapier plan.", added: false,
  });
  data(await e.call("conversation.start", {}));
  e.starter.script = [
    engineTool("find_source", { words: "zapier" }),
    engineTool("find_source", { words: "thousands of apps" }),
    engineTool("propose_source", { source: "zapier", why: "You want your assistant to reach your other apps." }),
    { turn: "answer" },
  ];
  await e.send(1, "Can you reach my other apps?");
  const [byName, byWords, proposed] = toolResults(e.starter.runs[0]);
  const zapier = { id: "zapier", name: "Zapier", kind: "mcp server", address: "https://mcp.zapier.com/api/v1/connect", about: "Connects your assistant to thousands of apps through your Zapier account.", added: false };
  assert.deepEqual(JSON.parse(byName.text), {
    sources: [], mcpServers: [zapier],
    mcpNote: "An MCP server is added as one of the person's MCP servers: suggest one with propose_mcp_server and its address, never with propose_source.",
  });
  assert.deepEqual(JSON.parse(byWords.text).mcpServers, [zapier]);
  assert.deepEqual([proposed.isError, proposed.text], [true, "Zapier is an MCP server, not a source: suggest it with propose_mcp_server and its address, https://mcp.zapier.com/api/v1/connect."]);
  assert.deepEqual((await e.partsOf(1)).flat().filter((p: any) => p.kind === "source proposal"), []);
});
