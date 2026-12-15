import assert from "node:assert/strict";
import { test } from "node:test";
import { dataChecks, NOTHING_TO_FIX, pixelsOf } from "../src/preview.ts";
import { toolResults, withAgentTask } from "./support/agent-task.ts";
import { bareCanvas, data } from "./support/canvas.ts";
import { until } from "./support/engine.ts";
import { account, MAIL, OTHER, read, REDDIT } from "./support/task.ts";

const tool = (name: string, args: object = {}) => ({ tool: "assistant-engine", name, arguments: args });
const answers = (run: Parameters<typeof toolResults>[0]) => toolResults(run).map((r) => (r.isError ? { refused: r.text } : { ...JSON.parse(r.text), ...(r.pictures ? { pictures: r.pictures } : {}) }));

const INBOX = {
  name: "inbox", kind: "fixed run", accounts: [MAIL], when: "by hand",
  what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails", input: { count: 3 } }] },
};
const MAILS = { items: [{ subject: "Your invoice for December is ready to download", from: "", unread: 0 }, { subject: "Lunch on Friday?", from: "", unread: 0 }] };
const LIST = {
  label: "Inbox",
  view: {
    type: "col", children: [
      { type: "repeat", items: { $from: "mail", path: "items" }, fill: true, empty: "No mail", item: { type: "col", children: [
        { type: "text", role: "title", lines: 1, value: { $item: "subject" } }, { type: "text", role: "meta", value: { $item: "from" } }] } },
      { type: "spark", items: { $from: "mail", path: "items" }, value: { $item: "unread", as: "number" } },
    ],
  },
};
const FIGURE = { label: "Unread", size: "small", view: { type: "text", role: "figure", value: { count: { $from: "mail", path: "items", where: { field: "unread" } } } } };

test("a fixed run's tile drawn on the reads it runs now, at its size on a computer and a phone: the data's check and the drawing's, with pictures when asked", async (t) => {
  const e = await withAgentTask(t);
  const ce = e.connectionEngine;
  ce.answerRead = () => ({ outcome: "verified", output: MAILS });
  ce.findings = (d) => (d.width > 400 ? ["A title text is cut to fit, the first after 3 words: \"Your invoice for…\" of \"Your invoice for December is ready to download\"."]
    : d.width === 200 ? ['A text is cut through a line: "3 unread".'] : []);
  e.starter.script = [
    tool("preview_widget", { change: "new", task: INBOX, tile: LIST, picture: true }),
    tool("preview_widget", { change: "new", task: INBOX, options: [{ tile: LIST, why: "Every mail." }, { tile: FIGURE, why: "One number." }] }),
    tool("preview_widget", { change: "new", task: INBOX, tile: LIST, result: { markdown: "x" } }),
    tool("preview_widget", { change: "new", task: { ...INBOX, what: { steps: [{ id: "mail", account: MAIL, operation: "no-such-read", input: {} }] } }, tile: LIST }),
    tool("preview_widget", { change: "off", name: "morning" }),
  ];
  data(await e.call("task.run", { name: "morning" }));
  const [list, options, given, unknown, off] = answers(e.starter.runs[0]!);
  const data_ = [
    'view.children[1] is all zeros or empty in this result: check {"$item":"unread"}.',
    'view.children[0].item.children[1].value {"$item":"from"} is empty in every item of this result: the read may give it under another name, or not at all.',
  ];
  assert.deepEqual(list, {
    ran: "The reads ran now: mail.",
    tiles: [{
      size: "square", data: data_,
      computer: { width: 416, height: 388, findings: ["A title text is cut to fit, the first after 3 words: \"Your invoice for…\" of \"Your invoice for December is ready to download\"."] },
      phone: { width: 358, height: 352, findings: [] },
    }],
    pictures: 2,
  });
  assert.deepEqual(options.tiles.map((o: any) => [o.option, o.size, o.computer.width, o.phone.width]), [[0, "square", 416, 358], [1, "small", 200, 173]]);
  assert.deepEqual(options.tiles[1].data, [NOTHING_TO_FIX], "nothing to fix, said in words: an empty list read as no data");
  assert.equal(options.fix, "A text is cut in options[1] on a computer: fix the tree first (fewer lines, a side part of low priority, another block, a bigger size) and look again. Never propose a text cut.");
  assert.equal("fix" in list, false);
  assert.deepEqual(given, { refused: "A fixed run is drawn with what its reads give now: leave result out." });
  assert.match(unknown.refused, /no-such-read/);
  assert.deepEqual(off, { refused: "A preview draws a widget: give the task with its tile or its options, as propose_task takes them." });

  assert.equal(ce.renders.length, 2);
  assert.deepEqual([ce.renders[0].look, ce.renders[0].picture, ce.renders[0].drawings.length, ce.renders[1].drawings.length], ["glass", true, 2, 4]);
  assert.deepEqual(ce.renders[0].drawings[0].view.children[0].items[0].block.children[0].parts, [{ value: { as: "text", value: "Your invoice for December is ready to download" } }]);
  assert.equal(ce.renders[0].drawings[0].label, "Inbox");
  assert.ok(ce.mcpCalls.some((c: any) => c.tool === "run_read" && c.arguments?.operation === "newest-mails"), JSON.stringify(ce.mcpCalls.map((c: any) => c.tool)));
  assert.deepEqual(data(await e.call("proposal.list")).proposals, []);
  assert.equal(data(await e.call("task.list")).tasks.length, 1);
});

test("one question or an agent run is drawn on the result the assistant gives, else on the task's last one; a widget there is at its own size; a drawing that cannot be made leaves the data's check", async (t) => {
  const e = await withAgentTask(t);
  const ce = e.connectionEngine;
  const c = await bareCanvas(e.call, "Ochtend");
  const ASKED = { name: "digest", kind: "one question", accounts: [MAIL], when: "by hand", what: { prompt: "Pick the three mails that matter, as JSON { items: [{ who, line }] }.", steps: [{ id: "mail", account: MAIL, operation: "newest-mails", input: { count: 9 } }] } };
  const LINES = { label: "Digest", view: { type: "repeat", items: { $result: "json.items" }, item: { type: "text", role: "body", parts: [{ $item: "who" }, ": ", { $item: "line" }] } } };
  e.starter.script = [tool("set_result", { markdown: "Three mails.", json: { items: [{ who: "Eva", line: "Rollout plan" }] } })];
  data(await e.call("task.run", { name: "morning" }));
  const morning = data(await e.call("task.get", { name: "morning" })).task;
  const widget = data(await e.call("tile.add", { tile: { task: "morning", view: { type: "text", role: "title", value: { $result: "markdown" } } } })).tile.id;
  data(await e.call("placement.add", { tile: widget, canvases: [c.id] }));
  ce.answerRead = () => ({ outcome: "verified", output: MAILS });
  ce.findings = () => {
    throw new Error("down");
  };
  e.starter.script = [
    tool("preview_widget", { change: "new", task: ASKED, tile: LINES, result: { markdown: "", json: { items: [{ who: "Eva", line: "" }, { who: "Daan", line: "" }] } } }),
    tool("preview_widget", { change: "new", task: ASKED, tile: LINES }),
    tool("preview_widget", { change: "change", task: morning, widget, tile: LINES }),
  ];
  data(await e.call("task.run", { name: "morning" }));
  const [given, none, last] = answers(e.starter.runs[1]!);
  assert.equal(given.ran, "Drawn with the result you gave, as its run would set it.");
  assert.deepEqual(given.tiles[0].data, ['view.item.parts[2] {"$item":"line"} is empty in every item of this result: the read may give it under another name, or not at all.']);
  assert.match(given.drawn, /^The drawing could not be made \(.*\): only the data was checked\.$/);
  assert.deepEqual([given.tiles[0].computer, given.tiles[0].phone], [null, null]);
  assert.deepEqual(none, { refused: 'A one question\'s result comes from AI: give result, what its run would set ({ "markdown", "json" }), to draw it with.' });
  assert.equal(last.ran, "Drawn with the task's last result.");
  assert.deepEqual(last.tiles[0].data, [NOTHING_TO_FIX]);
  assert.deepEqual(last.tiles[0].size, { w: 2, h: 2 }, "the widget's own size, from its place");
});

test("the look of the canvas the person sees, as the message gives it", async (t) => {
  const e = await withAgentTask(t);
  e.connectionEngine.answerRead = () => ({ outcome: "verified", output: MAILS });
  data(await e.call("conversation.start", {}));
  e.starter.script = [tool("preview_widget", { change: "new", task: INBOX, tile: FIGURE }), { turn: "Looked." }];
  const sent = data(await e.call("conversation.send", { id: 1, text: "Show my unread mail.", look: "paper" }));
  await until(async () => data(await e.call("run.get", { id: sent.run })).run.outcome !== null, "the answer");
  assert.equal(e.connectionEngine.renders[0].look, "paper");
  assert.deepEqual(e.connectionEngine.renders[0].drawings.map((d: any) => [d.width, d.height]), [[200, 186], [173, 170]]);
});

test("the data's check by itself: a list the result does not have, an empty list with and without its words, a chart of one point, a value outside the lists", () => {
  const result = { task: "t", run: 1, at: 0, markdown: "", json: { steps: { a: { items: [], one: [{ v: 3 }], name: null } } } };
  assert.deepEqual(dataChecks({ view: { type: "col", children: [
    { type: "repeat", items: { $from: "b", path: "items" }, item: { type: "text" } },
    { type: "repeat", items: { $from: "a", path: "items" }, empty: "Nothing new", item: { type: "text" } },
    { type: "timeline", items: { $from: "a", path: "items" }, time: { $item: "at" }, item: { type: "text" } },
    { type: "bars", items: { $from: "a", path: "one" }, value: { $item: "v" } },
    { type: "text", value: { $from: "a", path: "name" } },
  ] } as any }, result), [
    'view.children[0].items finds no list at {"$from":"b","path":"items"} in this result: check the step\'s id and the path.',
    'view.children[1] is empty in this result: it shows its empty words "Nothing new".',
    "view.children[2] is empty in this result: it shows the app's own words: give it empty words of yours.",
    "view.children[3] has one point in this result: a chart says little with one; a figure may say it better.",
    'view.children[4].value {"$from":"a","path":"name"} is empty in this result.',
  ]);
  assert.deepEqual(pixelsOf({ w: 4, h: 1 }), { computer: { width: 848, height: 186 }, phone: { width: 358, height: 170 } }, "a phone shows two units across at most");
});

test("a task's run looks only through its own accounts; a widget of a free size is drawn in whole pixels at its places; a fixed run's result as its run sets it", async (t) => {
  const e = await withAgentTask(t);
  const ce = e.connectionEngine;
  ce.answerRead = () => ({ outcome: "verified", output: MAILS });
  const c = await bareCanvas(e.call, "Ochtend");
  const widget = data(await e.call("tile.add", { tile: { task: "morning", view: { type: "text", role: "title", value: { $result: "markdown" } } } })).tile.id;
  const [placed] = data(await e.call("placement.add", { tile: widget, canvases: [c.id] })).placements;
  data(await e.call("placement.place", { id: placed.id, form: "wide", x: 0, y: 0, w: 3, h: 2 }));
  data(await e.call("placement.place", { id: placed.id, form: "narrow", x: 0, y: 0, w: 4, h: 4 }));
  const morning = data(await e.call("task.get", { name: "morning" })).task;
  const ELSEWHERE = { ...INBOX, accounts: [OTHER], what: { steps: [{ id: "mail", account: OTHER, operation: "timeline", input: {} }] } };
  const MARKDOWN = { view: { type: "text", role: "body", value: { $result: "markdown" } } };
  e.starter.script = [
    tool("preview_widget", { change: "new", task: ELSEWHERE, tile: LIST }),
    tool("preview_widget", { change: "change", task: morning, widget, tile: { view: { type: "text", role: "title", value: "Morning" } }, result: { markdown: "Three mails." } }),
    tool("preview_widget", { change: "new", task: INBOX, tile: MARKDOWN }),
  ];
  data(await e.call("task.run", { name: "morning" }));
  const [elsewhere, sized, markdown] = answers(e.starter.runs[0]!);
  assert.match(elsewhere.refused, /^This run may read only [^:]*: a preview reads none other\.$/);
  assert.ok(!elsewhere.refused.includes(OTHER), "the run's own accounts, the token's");
  assert.deepEqual([sized.tiles[0].size, sized.tiles[0].computer.width, sized.tiles[0].computer.height, sized.tiles[0].phone.width], [{ w: 1.5, h: 1 }, 308, 186, 173]);
  assert.deepEqual(markdown.tiles[0].data, [NOTHING_TO_FIX]);
  assert.match(e.connectionEngine.renders.at(-1).drawings[0].view.parts[0].value.value, /^A fixed run of 1 step:\n- /, "the result's markdown as a fixed run writes it");
});

test("a chart's check counts the points it draws, and a fixed value is no binding to check", () => {
  const result = { task: "t", run: 1, at: 0, markdown: "", json: { steps: { a: { items: [{ v: 0 }, { v: 0 }, { v: 3 }] } } } };
  assert.deepEqual(dataChecks({ view: { type: "col", children: [
    { type: "bars", items: { $from: "a", path: "items" }, value: { $item: "v" }, limit: 1 },
    { type: "spark", items: { $from: "a", path: "items" }, value: 5 },
    { type: "spark", items: { $from: "a", path: "items" }, value: { $item: "v" }, limit: 2 },
    { type: "bars", items: { $from: "b", path: "items" }, value: { $item: "v" } },
    { type: "spark", items: { $from: "c", path: "items" }, value: { $item: "v" } },
  ] } as any }, { ...result, json: { steps: { ...result.json.steps, b: { items: [...Array(24).fill({ v: 0 }), { v: 9 }] }, c: { items: [{ v: 9 }, { v: null }] } } } }), [
    "view.children[0] has one point in this result: a chart says little with one; a figure may say it better.",
    'view.children[2] is all zeros or empty in this result: check {"$item":"v"}.',
    'view.children[3] is all zeros or empty in this result: check {"$item":"v"}.',
    "view.children[4] draws no line in this result: fewer than two of its points have a number.",
  ], "bars draw their first 24, all zeros here; a line needs two numbers");
});

test("a preview calls no tool of an MCP server, also one on Without asking the server says only reads: the reads before it run, it and what follows do not (V1)", async (t) => {
  const e = await withAgentTask(t);
  const ce = e.connectionEngine;
  const notes = ce.accounts.findIndex((a: any) => a.id === REDDIT);
  ce.accounts[notes] = { ...account(REDDIT, `mcp:${REDDIT}`, "Notes"), kind: "mcp" };
  ce.operations.push(read(`mcp:${REDDIT}`, "search", [REDDIT]));
  ce.answerRead = () => ({ outcome: "verified", output: MAILS });
  const STEPS = {
    ...INBOX, accounts: [MAIL, REDDIT],
    what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails", input: { count: 3 } }, { id: "notes", account: REDDIT, operation: "search", input: { q: "invoice" } }] },
  };
  const FIRST = { ...STEPS, what: { steps: [STEPS.what.steps[1]!, STEPS.what.steps[0]!] } };
  e.starter.script = [tool("preview_widget", { change: "new", task: STEPS, tile: LIST }), tool("preview_widget", { change: "new", task: FIRST, tile: LIST })];
  data(await e.call("task.run", { name: "morning" }));
  const [after, first] = answers(e.starter.runs[0]!);
  assert.equal(after.ran, 'The reads ran now: mail; from "notes" on, its tool of an MCP server, whose answer you did not give in answers, and what follows did not run.');
  assert.equal(first.ran, 'The reads ran now: ; from "notes" on, its tool of an MCP server, whose answer you did not give in answers, and what follows did not run.');
  assert.deepEqual(ce.mcpCalls.filter((c: any) => c.arguments?.account === REDDIT), [], "zero calls to the MCP server during the previews");
  assert.ok(ce.mcpCalls.some((c: any) => c.tool === "run_read" && c.arguments?.operation === "newest-mails"), "the read before it ran");
});

test("a preview draws a step on a tool of an MCP server with the answer the assistant gives for it, on Ask first too, and still calls the server never", async (t) => {
  const e = await withAgentTask(t);
  const ce = e.connectionEngine;
  const notes = ce.accounts.findIndex((a: any) => a.id === REDDIT);
  ce.accounts[notes] = { ...account(REDDIT, `mcp:${REDDIT}`, "Notes"), kind: "mcp" };
  ce.operations.push({ ...read(`mcp:${REDDIT}`, "search", [REDDIT]), effect: "action" });
  ce.answerRead = () => ({ outcome: "verified", output: MAILS });
  const STEPS = {
    ...INBOX, accounts: [MAIL, REDDIT],
    what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails", input: { count: 3 } }, { id: "notes", account: REDDIT, operation: "search", input: { q: "invoice" } }] },
  };
  const NOTES = { label: "Notes", view: { type: "repeat", items: { $from: "notes", path: "json.items" }, empty: "No notes", item: { type: "text", role: "title", value: { $item: "title" } } } };
  const answer = { content: [{ type: "text", text: '{"items":[{"title":"Pay the plumber"}]}' }], json: { items: [{ title: "Pay the plumber" }] } };
  e.starter.script = [
    tool("preview_widget", { change: "new", task: STEPS, tile: NOTES, answers: { notes: answer } }),
    tool("preview_widget", { change: "new", task: STEPS, tile: NOTES, answers: { mail: answer } }),
    tool("preview_widget", { change: "new", task: STEPS, tile: NOTES, answers: [] }),
    tool("preview_widget", { change: "new", task: { ...STEPS, kind: "one question", what: { ...STEPS.what, prompt: "Sum it up." } }, tile: { label: "Notes", view: { type: "text", role: "body", value: { $result: "markdown" } } }, answers: { notes: answer } }),
  ];
  data(await e.call("task.run", { name: "morning" }));
  const [drawn, notMcp, notObject, notFixed] = answers(e.starter.runs[0]!);
  assert.equal(drawn.ran, "The reads ran now: mail, notes, with your answers for notes.");
  assert.ok(JSON.stringify(ce.renders.at(-1)).includes("Pay the plumber"), "drawn with the answer given");
  assert.match(notMcp.refused, /answers\.mail is not a step of this task on a tool of an MCP server/);
  assert.match(notObject.refused, /answers is an object/);
  assert.match(notFixed.refused, /answers is for a fixed run's steps on a tool of an MCP server/);
  assert.deepEqual(ce.mcpCalls.filter((c: any) => c.arguments?.account === REDDIT), [], "zero calls to the MCP server");
});

test("a preview runs a typed read of a gallery entry on its MCP server's account, and still calls none of that server's own tools", async (t) => {
  const e = await withAgentTask(t);
  const ce = e.connectionEngine;
  const board = ce.accounts.findIndex((a: any) => a.id === REDDIT);
  ce.accounts[board] = { ...account(REDDIT, `mcp:${REDDIT}`, "Trello"), kind: "mcp", entry: "trello" };
  ce.operations.push(read("trello", "cards.board", [REDDIT]), read(`mcp:${REDDIT}`, "trelloSearch", [REDDIT]));
  ce.answerRead = () => ({ outcome: "verified", output: MAILS });
  const step = (operation: string) => ({ ...INBOX, accounts: [REDDIT], what: { steps: [{ id: "mail", account: REDDIT, operation, input: {} }] } });
  e.starter.script = [tool("preview_widget", { change: "new", task: step("cards.board"), tile: LIST }), tool("preview_widget", { change: "new", task: step("trelloSearch"), tile: LIST })];
  data(await e.call("task.run", { name: "morning" }));
  const [typed, raw] = answers(e.starter.runs[0]!);
  assert.equal(typed.ran, "The reads ran now: mail.");
  assert.equal(raw.ran, 'The reads ran now: ; from "mail" on, its tool of an MCP server, whose answer you did not give in answers, and what follows did not run.');
  assert.deepEqual(ce.mcpCalls.filter((c: any) => c.arguments?.account === REDDIT).map((c: any) => c.arguments.operation), ["cards.board"], "only the typed read reached the server's account");
});
