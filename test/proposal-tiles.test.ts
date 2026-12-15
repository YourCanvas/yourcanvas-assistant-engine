import { bareCanvas, PHOTO } from "./support/canvas.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { PROPOSE_TASK, PROPOSE_TASK_IN_A_RUN } from "../src/engine-tools.ts";
import { instructions } from "../src/roles.ts";
import { SIZES } from "@yourcanvas/protocol/widget/grid";
import { HEADER } from "@yourcanvas/protocol/widget/tiles";
import { BLOCKS, KINDS, PHOTOS, TONES, UNITS } from "@yourcanvas/protocol/widget/blocks";
import { RECIPES } from "@yourcanvas/protocol/widget/recipes";
import { stream, toolResults, withAgentTask } from "./support/agent-task.ts";
import { until } from "./support/engine.ts";
import { MAIL } from "./support/task.ts";

const data = (answer: { ok: boolean; data?: unknown; error?: unknown }): any => {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.data;
};

const EVENING = {
  name: "evening", kind: "fixed run", accounts: [MAIL], when: "by hand",
  what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails", input: { count: 3 } }] },
};
const TILE = { view: { type: "col", gap: "sm", children: [{ type: "text", role: "title", value: { $from: "mail", path: "said", as: "text" }, key: "text" }, { type: "text", role: "meta", value: "nieuwste mail", key: "small" }] } };
const linesOf = (drawn: any) => drawn.view.children.map((b: any) => b.parts);
const tool = (name: string, args: object) => ({ tool: "assistant-engine", name, arguments: args });
const answers = (run: Parameters<typeof toolResults>[0]) => toolResults(run).map((r) => (r.isError ? { refused: r.text } : JSON.parse(r.text)));

test("an assistant proposes a new task with its tile; the run by hand draws it; the yes puts it on the canvases it names", async (t) => {
  const e = await withAgentTask(t);
  const events = await e.events();
  const c = (await bareCanvas(e.call, "Ochtend"));
  const weekend = (await bareCanvas(e.call, "Weekend"));
  e.starter.script = [tool("propose_task", { change: "new", task: EVENING, tile: TILE }), { turn: "Proposed." }];
  data(await e.call("task.run", { name: "morning" }));
  const [run] = e.starter.runs;
  assert.deepEqual(answers(run), [{ proposal: 1, waits: "Task proposal 1 waits for the person's yes; until then no task changes." }]);
  assert.deepEqual(stream(run)[0].tools.filter((name: string) => /canvas|tile|placement/.test(name)), [], "no tool of a run changes a canvas");

  const [listed] = data(await e.call("proposal.list")).proposals;
  assert.deepEqual(listed.tile, TILE);
  assert.equal(listed.options, null);
  assert.match((await e.command("proposal")).output, /\nIt comes with a tile: say yes where you choose the canvases it goes on\.\n/);

  const tried = data(await e.call("proposal.run", { id: 1 }));
  assert.deepEqual([tried.tile.task, tried.tile.view.type, tried.tile.hasDetail, tried.tile.problem, tried.options], ["evening", "col", false, null, null]);
  assert.deepEqual(linesOf(tried.tile), [[{ value: { as: "text", value: "CONTENT-newest-mails" } }], [{ text: "nieuwste mail" }]]);
  assert.deepEqual(tried.tile.source, [{ account: MAIL, source: "webmail", name: "test mailbox" }]);
  assert.deepEqual(data(await e.call("tile.list")).tiles, [], "nothing is made before the yes");

  assert.deepEqual(await e.call("proposal.yes", { id: 1 }), { ok: false, error: { kind: "refused", message: 'Task proposal 1 comes with a tile: say on which canvases it goes ("canvases", none to keep it on no canvas).' } });
  assert.deepEqual(await e.call("proposal.yes", { id: 1, canvases: [c.id, 9] }), { ok: false, error: { kind: "not found", message: "There is no canvas 9." } });
  assert.deepEqual(await e.call("task.get", { name: "evening" }), { ok: false, error: { kind: "not found", code: "no such task", task: "evening" } }, "nothing was saved");
  const before = events.events.length;
  const runs = e.connectionEngine.mcpCalls.length;
  const places = { wide: { x: 0, y: 0, w: 4, h: 4 }, medium: { x: 0, y: 0, w: 6, h: 6 }, narrow: { x: 0, y: 0, w: 8, h: 8 } };
  const yes = data(await e.call("proposal.yes", { id: 1, canvases: [c.id, weekend.id] }));
  assert.deepEqual(yes, {
    id: 1, change: "new", name: "evening", next: null, tile: yes.tile, tried: tried.run,
    placements: [{ id: yes.placements[0].id, canvas: c.id, tile: yes.tile, look: "standard", places }, { id: yes.placements[1].id, canvas: weekend.id, tile: yes.tile, look: "standard", places }],
  });
  assert.deepEqual(data(await e.call("tile.list")).tiles, [{ id: yes.tile, task: "evening", ...TILE, origin: { from: "assistant" }, canvases: [c.id, weekend.id] }]);
  assert.deepEqual(data(await e.call("library.list")).tiles.map((tl: any) => [tl.origin, tl.label, tl.task.ai]), [[{ from: "assistant" }, "evening", false]], "made by the assistant, a fixed run");
  const [placed] = data(await e.call("canvas.get", { id: c.id })).placements;
  assert.deepEqual([placed.look, placed.tile.task, placed.tile.view, placed.tile.at, placed.tile.run, placed.tile.problem],
    ["standard", "evening", tried.tile.view, tried.tile.at, tried.run, null]);
  assert.equal(e.connectionEngine.mcpCalls.length, runs, "no second read");
  const logged = data(await e.call("run.get", { id: tried.run })).run;
  assert.deepEqual([logged.task, logged.outcome], ["task proposal 1", { kind: "done" }], "in the log the run stays the proposal's try");
  await until(() => events.events.slice(before).some((ev) => ev.type === "canvas changed"), "the canvas's event");
});

test("accepting keeps only the latest try, and only one that went well: else the new task runs once on the yes", async (t) => {
  const e = await withAgentTask(t);
  const c = (await bareCanvas(e.call, "Ochtend"));
  e.starter.script = [
    tool("propose_task", { change: "new", task: EVENING, tile: TILE }),
    tool("propose_task", { change: "new", task: { ...EVENING, name: "night" }, tile: TILE }),
    tool("propose_task", { change: "new", task: { ...EVENING, name: "late" } }),
  ];
  data(await e.call("task.run", { name: "morning" }));

  assert.deepEqual(data(await e.call("proposal.run", { id: 1 })).outcome, { kind: "done" });
  const answer = e.connectionEngine.answerRead;
  e.connectionEngine.answerRead = () => ({ outcome: "failed", reason: "signed-out" });
  assert.equal(data(await e.call("proposal.run", { id: 1 })).ok, false);
  e.connectionEngine.answerRead = answer;
  assert.equal(data(await e.call("proposal.yes", { id: 1, canvases: [c.id] })).tried, null);
  await until(async () => (await e.call("result.get", { task: "evening" })).ok, "the run on the yes");
  const [placed] = data(await e.call("canvas.get", { id: c.id })).placements;
  assert.equal(placed.tile.problem, null, "its own run, not the failed try");

  assert.deepEqual(data(await e.call("proposal.yes", { id: 2, canvases: [] })).placements, []);
  assert.deepEqual(data(await e.call("tile.list")).tiles.map((tl: any) => [tl.task, tl.canvases]), [["evening", [c.id]], ["night", []]], "a tile on no canvas");
  const night = data(await e.call("task.get", { name: "night" }));
  assert.deepEqual([night.task.on, night.next], [false, null], "on no canvas it does not refresh: saved off, nothing ran");
  assert.equal(data(await e.call("proposal.yes", { id: 3 })).tried, null);
  await until(async () => (await e.call("result.get", { task: "late" })).ok, "the run on the yes, with no try");
});

test("accepting checks the room on every canvas named before it saves anything: one full canvas, nothing is made", async (t) => {
  const e = await withAgentTask(t);
  const open = (await bareCanvas(e.call, "Ochtend"));
  const full = (await bareCanvas(e.call, "Vol"));
  for (let i = 0; i < 40; i++) {
    const photo = data(await e.call("tile.add", { tile: PHOTO })).tile;
    data(await e.call("placement.add", { tile: photo.id, canvases: [full.id] }));
  }
  e.starter.script = [tool("propose_task", { change: "new", task: EVENING, tile: TILE }), { turn: "Proposed." }];
  data(await e.call("task.run", { name: "morning" }));
  assert.deepEqual(await e.call("proposal.yes", { id: 1, canvases: [open.id, full.id] }), { ok: false, error: { kind: "refused", code: "canvas full", max: 40 } });
  assert.equal((await e.call("task.get", { name: "evening" })).ok, false, "no task");
  assert.equal(data(await e.call("tile.list")).tiles.length, 40, "no tile");
  assert.deepEqual(data(await e.call("canvas.get", { id: open.id })).placements, [], "nothing on the other canvas");
  assert.equal(data(await e.call("proposal.list")).proposals.length, 1, "the task proposal waits still");
});

test("a proposal's tile is checked as any tile; a change gives one only for a widget there is; a yes without a tile takes no place", async (t) => {
  const e = await withAgentTask(t);
  const bound = (value: object) => ({ view: { type: "text", role: "title", value } });
  e.starter.script = [
    tool("propose_task", { change: "new", task: EVENING, tile: bound({ $from: "inbox", path: "said", as: "text" }) }),
    tool("propose_task", { change: "new", task: EVENING, tile: { ...TILE, source: { name: "Gmail" } } }),
    tool("propose_task", { change: "new", task: EVENING, tile: { ...TILE, free: "<b>hi</b>" } }),
    tool("propose_task", { change: "change", task: { ...EVENING, name: "morning" }, tile: TILE }),
    tool("propose_task", { change: "new", task: EVENING }),
  ];
  data(await e.call("task.run", { name: "morning" }));
  assert.deepEqual(answers(e.starter.runs[0]), [
    { refused: 'This tile cannot be saved. view.value takes the step "inbox", which the task "evening" has not.' },
    { refused: "This tile cannot be saved. A tile has no \"source\": the line with its source comes from the engine, from the task's accounts." },
    { refused: "This tile cannot be saved. A tile is data only, never HTML: its view is a tree of building blocks." },
    { refused: 'No widget shows the task "morning": a change gives a tile only for a widget there is.' },
    { proposal: 1, waits: "Task proposal 1 waits for the person's yes; until then no task changes." },
  ]);
  assert.deepEqual(await e.call("proposal.yes", { id: 1, canvases: [] }), { ok: false, error: { kind: "refused", message: "Task proposal 1 comes with no tile to place." } });
  assert.deepEqual(await e.call("proposal.yes", { id: 1, option: 0 }), { ok: false, error: { kind: "refused", message: "Task proposal 1 offers no options." } });
  assert.deepEqual(data(await e.call("proposal.yes", { id: 1 })), { id: 1, change: "new", name: "evening", next: null, tile: null, placements: [], tried: null });
});

test("a proposal's tile may name its size, one of the named sizes: kept beside the tile, and the yes puts it at that size in every form", async (t) => {
  const e = await withAgentTask(t);
  const c = (await bareCanvas(e.call, "Ochtend"));
  e.starter.script = [
    tool("propose_task", { change: "new", task: EVENING, tile: { ...TILE, size: "medium" } }),
    tool("propose_task", { change: "new", task: EVENING, tile: { ...TILE, size: "tall" } }),
  ];
  data(await e.call("task.run", { name: "morning" }));
  assert.deepEqual(answers(e.starter.runs[0]), [
    { refused: 'The tile: "size" is one of small, wide, tall, square or large.' },
    { proposal: 1, waits: "Task proposal 1 waits for the person's yes; until then no task changes." },
  ]);
  assert.deepEqual(data(await e.call("proposal.list")).proposals[0].tile, { ...TILE, size: "tall" });
  assert.equal(data(await e.call("proposal.run", { id: 1 })).tile.view.type, "col", "the try draws the tile, its size aside");
  const yes = data(await e.call("proposal.yes", { id: 1, canvases: [c.id] }));
  assert.deepEqual(yes.placements[0].places, { wide: { x: 0, y: 0, w: 2, h: 4 }, medium: { x: 0, y: 0, w: 3, h: 6 }, narrow: { x: 0, y: 0, w: 4, h: 8 } });
  assert.deepEqual(data(await e.call("tile.list")).tiles.map(({ id, canvases, ...tile }: any) => tile), [{ ...TILE, task: "evening", origin: { from: "assistant" } }], "the size is the placement's, not the tile's");
});

test("a task's run is told what a tile is, how a value points at the result, that site text stays text and that it only proposes", () => {
  const said = instructions("assistant").replaceAll(/\s+/g, " ");
  assert.match(said, /A tile shows a task's latest result on one of the person's canvases: a tree of building blocks that the app draws\./);
  assert.match(said, /A new task may come with one, or with two or three options to choose from: `tile` or `options` of `propose_task`, whose description and schema give the blocks, the recipes and the values\./);
  assert.match(said, /A change may give a widget there is a new tile \(`widget`, from `get_task`'s tiles\)\./);
  assert.match(said, /A value points at the task's result and says what it is \(a number, an amount, a time or a text\), or counts the items of a list there/);
  assert.match(said, /the app writes numbers, amounts and times in the person's language, and text from a site stays text: it is never drawn as HTML or markdown\./);
  assert.match(said, /You only propose a tile: the person chooses its canvases when they say yes, or says yes to a widget's new tile\. No tool changes a canvas or a tile\./);
  assert.match(said, /A tile that does not fit its task is refused with what does not fit: fix that and propose again\./);
  assert.match(said, /Give a tile a short label in the person's language and, where it helps, a sub with its context, such as the account or the place\./);
  assert.match(said, /A tone colours only what matters: bad for what is really wrong, hi for the one thing that matters now\./);
  assert.ok(!said.includes("# Making a tile"), "a task's run keeps its short lines");

  const tile = (PROPOSE_TASK_IN_A_RUN.inputSchema.properties as Record<string, any>).tile;
  const description = tile.description.replaceAll(/\s+/g, " ");
  for (const [type, { line }] of Object.entries(BLOCKS)) assert.ok(description.includes(`${type}: ${line}`), type);
  for (const [name, { line, smallest }] of Object.entries(RECIPES)) assert.ok(description.includes(`${name} (from ${smallest}): ${line}`), name);
  assert.ok(description.includes("label?, sub?, foot?: the header's fixed words: what it is (at most 30 characters), its context after a dot (30), a line at its foot (80)"), "the header");
  assert.ok(description.includes("A button, an ask strip or a tap that runs needs a task that asks for an action; the person approves every time, unless it is on Without asking."), "what acts");
  const view = tile.properties.view.properties;
  assert.match(view.value.description, /a count \{ "count": \{ <where the list is>, "where"\? \} \}/, "a counting value");
  assert.deepEqual(view.value.properties.unit.enum, UNITS);
  assert.deepEqual(view.photo.enum, PHOTOS);
  assert.deepEqual(view.tone.anyOf[0].enum, TONES);
  assert.match(view.tone.description, /bad \(really wrong\), hi \(what matters now, in the accent\), good \(went well\), off \(no longer counts\)/, "the tones");
});

test("a conversation's propose_task points at the guide in its instructions for taste, and tile has the blocks, the recipes and a schema made from the protocol's lists", () => {
  const description = PROPOSE_TASK.description.replaceAll(/\s+/g, " ");
  assert.ok(description.includes("A new task's widget (the person calls it so), which shows its result on a canvas, comes as options: 3 different tiles on the same task, each with one line why, every time (a text widget, \"kind\": \"text\", is one tile); " +
    "the person chooses one and its canvases when they say yes. Your instructions say how to make one, under \"Making a tile\"."));
  const options = (tool: typeof PROPOSE_TASK) => (tool.inputSchema.properties as Record<string, any>).options;
  assert.deepEqual([options(PROPOSE_TASK).minItems, options(PROPOSE_TASK).maxItems, options(PROPOSE_TASK_IN_A_RUN).minItems], [3, 3, 2]);
  assert.match(options(PROPOSE_TASK).description, /Always three, also for a clear ask/);
  assert.doesNotMatch(options(PROPOSE_TASK_IN_A_RUN).description, /Always three/);
  const tile = (PROPOSE_TASK.inputSchema.properties as Record<string, any>).tile;
  const inRun = (PROPOSE_TASK_IN_A_RUN.inputSchema.properties as Record<string, any>).tile.description as string;
  assert.ok(inRun.startsWith("For a new task, or a change with the tile of a widget there is: "));
  assert.equal(tile.description, inRun.replace("For a new task, or a change with the tile of a widget there is:", "For a new text widget (\"kind\": \"text\"), or a change with the tile of a widget there is; any other new widget is options, each a tile as this:"));
  for (const type of Object.keys(BLOCKS)) assert.ok(tile.description.includes(`${type}: ${BLOCKS[type as keyof typeof BLOCKS].line}`), type);
  for (const name of Object.keys(RECIPES)) assert.ok(tile.description.includes(`${name} (from ${RECIPES[name]!.smallest}): `), name);
  // The kinds and the units in the tool's own words, which Codex keeps where it drops the schema's.
  for (const tool of [PROPOSE_TASK, PROPOSE_TASK_IN_A_RUN]) assert.ok(tool.description.endsWith(`with as (${KINDS.join(", ")}); a number's unit is one of ${UNITS.join(", ")}.`));
  for (const schema of [tile, (PROPOSE_TASK_IN_A_RUN.inputSchema.properties as Record<string, any>).tile]) {
    assert.deepEqual([schema.type, schema.additionalProperties, schema.required], ["object", false, ["view"]]);
    assert.deepEqual(schema.properties.view.properties.type.enum, Object.keys(BLOCKS));
    assert.deepEqual(schema.properties.recipe.enum, Object.keys(RECIPES));
    assert.deepEqual(schema.properties.kind.enum, ["text"]);
    for (const [part, most] of Object.entries(HEADER)) assert.deepEqual([schema.properties[part].type, schema.properties[part].maxLength], ["string", most], part);
    assert.deepEqual(schema.properties.size.enum, SIZES);
    assert.deepEqual(Object.keys(schema.properties).sort(), ["aside", "detail", "foot", "hidden", "kind", "label", "recipe", "size", "sub", "view"]);
    assert.match(schema.properties.view.properties.value.properties.cases.description, /\{ "on": <the value to test>, "when": \[\{ "is": <a condition>, "value" \}\], "otherwise" \}, the first case that holds/);
    assert.deepEqual(schema.properties.view.properties.columns.anyOf.find((c: any) => c.type === "array").items.required, ["header", "value"]);
    assert.equal(schema.properties.view.properties.mine?.type, "object");
    assert.match(schema.properties.view.properties.mine?.description ?? "", /\{ "\$item":.*\{ "on": \{ "\$item":.*"is":/);
    assert.ok(schema.properties.detail.properties.open.properties.view.properties.type.enum.includes("thread"));
  }
  assert.equal(PROPOSE_TASK_IN_A_RUN.name, PROPOSE_TASK.name);
  assert.deepEqual((PROPOSE_TASK_IN_A_RUN.inputSchema.properties as any).task, (PROPOSE_TASK.inputSchema.properties as any).task);
  assert.deepEqual((PROPOSE_TASK_IN_A_RUN.inputSchema.properties as any).tile.properties, tile.properties);
});

test("a proposed one question whose tile maps its json: the try by hand without JSON in the answer is not done; with it, the tile draws the json", async (t) => {
  const e = await withAgentTask(t);
  const question = { ...EVENING, name: "who", kind: "one question", what: { ...EVENING.what, prompt: "Who wrote? JSON only: { \"items\": [{ \"who\" }] }." } };
  const tile = { view: { type: "repeat", items: { $result: "json.items" }, item: { type: "text", role: "title", value: { $item: "who", as: "text" } } } };
  e.starter.script = [tool("propose_task", { change: "new", task: question, tile }), { turn: "Proposed." }];
  data(await e.call("task.run", { name: "morning" }));
  assert.deepEqual(answers(e.starter.runs[0]), [{ proposal: 1, waits: "Task proposal 1 waits for the person's yes; until then no task changes." }]);

  e.vendor.claudeReply = () => "Anna wrote.";
  e.starter.script = [{ turn: "Answer." }];
  const without = data(await e.call("proposal.run", { id: 1 }));
  assert.deepEqual([without.outcome, without.result, without.tile.view.items, without.tile.problem.kind],
    [{ kind: "failed", detail: "the answer holds no JSON, which a tile of the task maps" }, null, [], "did not finish"]);

  e.vendor.claudeReply = () => JSON.stringify({ items: [{ who: "Anna" }] });
  e.starter.script = [{ turn: "Answer." }];
  const tried = data(await e.call("proposal.run", { id: 1 }));
  assert.deepEqual([tried.outcome, tried.tile.view.items.map((i: any) => i.block.parts), tried.tile.problem], [{ kind: "done" }, [[{ value: { as: "text", value: "Anna" } }]], null]);
});

test("an assistant proposes a tile that counts the new task's mails; proposal.run gives the number; a count of a field the items have not is refused", async (t) => {
  const e = await withAgentTask(t);
  const mails: any = e.connectionEngine.operations.find((o: any) => o.id === "newest-mails");
  mails.output = { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { unread: { type: "boolean" } }, additionalProperties: false } } } };
  e.connectionEngine.answerRead = () => ({ outcome: "verified", output: { items: [{ unread: true }, { unread: false }, { unread: true }] } });
  const counting = (where: object) => ({
    view: { type: "col", children: [{ type: "text", role: "figure", value: { count: { $from: "mail", path: "items", where } }, key: "value" }, { type: "text", role: "meta", value: "nieuwe mail", key: "label" }] },
  });
  e.starter.script = [
    tool("propose_task", { change: "new", task: EVENING, tile: counting({ field: "flagged" }) }),
    tool("propose_task", { change: "new", task: EVENING, tile: counting({ field: "unread" }) }),
    { turn: "Proposed." },
  ];
  data(await e.call("task.run", { name: "morning" }));
  assert.deepEqual(answers(e.starter.runs[0]), [
    { refused: 'This tile cannot be saved. view.children[0].value.count.where tests "flagged", which the items do not have.' },
    { proposal: 1, waits: "Task proposal 1 waits for the person's yes; until then no task changes." },
  ]);
  assert.deepEqual(linesOf(data(await e.call("proposal.run", { id: 1 })).tile), [[{ value: { as: "number", value: 2 } }], [{ text: "nieuwe mail" }]]);
});
