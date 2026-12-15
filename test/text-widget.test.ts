import assert from "node:assert/strict";
import { test } from "node:test";
import { PROPOSE_TASK_IN_A_RUN } from "../src/engine-tools.ts";
import { TILE_GUIDE } from "@yourcanvas/protocol/widget/guide";
import { LOCALS } from "@yourcanvas/protocol/widget/blocks";
import { stream, toolResults, withAgentTask } from "./support/agent-task.ts";
import { data, refused, removing, withCanvas } from "./support/canvas.ts";
import { MAIL } from "./support/task.ts";

const tool = (name: string, args: object) => ({ tool: "assistant-engine", name, arguments: args });
const answers = (run: Parameters<typeof toolResults>[0]) => toolResults(run).map((r) => (r.isError ? { refused: r.text } : JSON.parse(r.text)));
const view = (big: unknown[], small?: unknown[]) => ({
  type: "col", gap: "xs", children: [{ type: "text", role: "display", parts: big, key: "big" }, ...(small ? [{ type: "text", role: "body", parts: small, key: "small" }] : [])],
});
const text = (big: unknown[], small?: unknown[], task: string | null = null) => ({ task, kind: "text", view: view(big, small) });
const undrawn = (drawn: any): any => drawn.type === "text"
  ? { ...drawn, parts: drawn.parts.map((part: any) => ("text" in part ? part.text : part)) }
  : { ...drawn, children: drawn.children.map(undrawn) };

test("a canvas comes with its greeting unless greeting is false: the introduction's Start with an empty canvas (owner, 9 December 2026)", async (t) => {
  const e = await withCanvas(t);
  const greeted = data(await e.call("canvas.add", { name: "Ochtend" })).canvas;
  const empty = data(await e.call("canvas.add", { name: "Werk", greeting: false })).canvas;
  assert.equal(data(await e.call("canvas.get", { id: greeted.id })).placements.length, 1);
  assert.deepEqual(data(await e.call("canvas.get", { id: empty.id })).placements, []);
});

test("the greeting takes a value another widget on its canvas shows; one on another canvas, its own or one gone is refused in words", async (t) => {
  const e = await withCanvas(t);
  const morning = data(await e.call("canvas.add", { name: "Ochtend" })).canvas;
  const work = data(await e.call("canvas.add", { name: "Werk" })).canvas;
  const [greeting] = data(await e.call("canvas.get", { id: morning.id })).placements;
  const here = await e.place(morning.id, (await e.tile()).id);
  const there = await e.place(work.id, (await e.tile()).id);
  const edit = (tile: object) => e.call("tile.edit", { id: greeting.tile.id, tile });

  const paid = text([{ local: "greeting" }, "."], [{ widget: { placement: here.id, field: "value" } }, " mails"]);
  assert.deepEqual(data(await edit(paid)).tile, { id: greeting.tile.id, ...paid });
  const [drawn] = data(await e.call("canvas.get", { id: morning.id })).placements;
  assert.deepEqual(drawn.tile.view.children[1].parts, [{ widget: { placement: here.id, field: "value" } }, { text: " mails" }], "the client takes the value from that widget as it shows it");

  const why = async (tile: object) => refused(await edit(tile)).detail;
  assert.equal(await why(text([{ widget: { placement: there.id, field: "value" } }])), `A value from another widget comes from one on the same canvas: widget ${there.id} stands on a canvas this one is not on.`);
  assert.equal(await why(text([{ widget: { placement: greeting.id, field: "big" } }])), `A value from another widget comes from one on the same canvas: widget ${greeting.id} is this one.`);
  assert.equal(await why(text([{ widget: { placement: 999, field: "value" } }])), "A value from another widget comes from one on the same canvas: there is no widget 999 on a canvas.");
  assert.match(refused(await e.call("tile.add", { tile: text([{ widget: { placement: here.id, field: "value" } }]) })).detail, /there is no widget|stands on a canvas this one is not on/,
    "a new tile stands on no canvas: it takes no other widget's value");
  assert.equal(refused(await edit(text(["x".repeat(201)]))).code, "tile invalid");
  assert.equal(refused(await edit(text([{ local: "weather" }]))).code, "tile invalid");

  data(await e.call("placement.remove", { id: here.id }));
  const [after] = data(await e.call("canvas.get", { id: morning.id })).placements;
  assert.deepEqual(after.tile.view.children[1].parts[0], { widget: { placement: here.id, field: "value" } });
  assert.deepEqual(data(await e.call("placement.remove", { id: greeting.id })), { id: greeting.id, taskOff: null, thrownAway: true });
  assert.equal(data(await e.call("tile.list")).tiles.some((tl: any) => tl.id === greeting.tile.id), false);
});

test("a text widget with no task stays out of the Library: never listed, thrown away when it leaves its last canvas, made again with tile.add to undo; one with a task stays as any widget", async (t) => {
  const e = await withCanvas(t);
  const greetingOf = async (c: number) => data(await e.call("canvas.get", { id: c })).placements.find((p: any) => p.tile.kind === "text");
  const listed = async () => data(await e.call("library.list")).tiles.map((tl: any) => tl.id);
  const one = data(await e.call("canvas.add", { name: "Ochtend" })).canvas;
  const two = data(await e.call("canvas.add", { name: "Werk" })).canvas;
  const three = data(await e.call("canvas.add", { name: "Weekend" })).canvas;
  const figure = await e.place(one.id, (await e.tile()).id);
  const [g1, g2, g3] = [await greetingOf(one.id), await greetingOf(two.id), await greetingOf(three.id)];
  assert.deepEqual(await listed(), [figure.tile], "placed, a greeting is not listed");

  data(await e.call("placement.add", { tile: g2.tile.id, canvases: [three.id], places: { wide: { x: 0, y: 3, w: 8, h: 3 }, medium: { x: 0, y: 3, w: 12, h: 3 }, narrow: { x: 0, y: 4, w: 8, h: 4 } } }));
  assert.deepEqual(await removing(e.call, "canvas.remove", three.id), { id: three.id, tasksOff: [], thrownAway: [g3.tile.id] });
  assert.equal((await removing(e.call, "placement.remove", g2.id)).thrownAway, true);
  assert.deepEqual(await removing(e.call, "canvas.clear", one.id), { id: one.id, tasksOff: ["mail"], thrownAway: [g1.tile.id] });
  const tiles = data(await e.call("tile.list")).tiles.map((tl: any) => tl.id);
  assert.deepEqual(tiles, [figure.tile], "only the figure stays, in the Library");
  assert.deepEqual(await listed(), [figure.tile]);

  const again = data(await e.call("tile.add", { tile: { task: null, kind: "text", view: undrawn(g1.tile.view) } })).tile;
  data(await e.call("placement.add", { tile: again.id, canvases: [one.id], look: g1.look, places: g1.places }));
  assert.deepEqual((await greetingOf(one.id)).places, g1.places);

  const withTask = { task: "mail", kind: "text", view: view(["Mail: ", { $from: "count", path: "unread", as: "number" }]) };
  data(await e.call("tile.edit", { id: again.id, tile: withTask }));
  assert.deepEqual(await listed(), [figure.tile, again.id]);
  assert.equal(data(await e.call("placement.remove", { id: (await greetingOf(one.id)).id })).thrownAway, false);
  assert.deepEqual(await listed(), [figure.tile, again.id]);
});

test("the assistant proposes a text widget with its task: a value and a condition from the result, drawn by the try, placed at its size; never another widget's value", async (t) => {
  const e = await withAgentTask(t);
  const c = data(await e.call("canvas.add", { name: "Ochtend" })).canvas;
  const task = { name: "mail line", kind: "fixed run", accounts: [MAIL], when: "by hand", what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails", input: { count: 3 } }] } };
  const said = { $from: "mail", path: "said", as: "text" };
  const news = { cases: { on: { $from: "mail", path: "said" }, when: [{ is: { contains: "content" }, value: "Something new." }], otherwise: "Nothing new." } };
  const tile = { kind: "text", view: view(["Mail: ", said], [news, " ", { local: "date" }]), size: "wide" };
  e.starter.script = [
    tool("propose_task", { change: "new", task, tile: { ...tile, view: view(["Mail: ", said], [{ widget: { placement: 1, field: "value" } }]) } }),
    tool("propose_task", { change: "new", task, tile: { ...tile, label: "Mail" } }),
    tool("propose_task", { change: "new", task, tile }),
    { turn: "Proposed." },
  ];
  data(await e.call("task.run", { name: "morning" }));
  const [run] = e.starter.runs;
  assert.deepEqual(answers(run), [
    { refused: "The tile takes a value from another widget: that is the person's to put in, with Edit text. Bind the value from this task's result." },
    { refused: 'This tile cannot be saved. A text widget is its own words: it has no "label".' },
    { proposal: 1, waits: "Task proposal 1 waits for the person's yes; until then no task changes." },
  ]);
  assert.ok(stream(run).length > 0);

  const tried = data(await e.call("proposal.run", { id: 1 }));
  assert.deepEqual(tried.tile.view.children.map((line: any) => line.parts), [
    [{ text: "Mail: " }, { value: { as: "text", value: "CONTENT-newest-mails" } }],
    [{ text: "Something new." }, { text: " " }, { local: "date" }],
  ], "the condition chosen by the result, the local value left to the client");
  assert.equal(tried.tile.kind, "text");
  const yes = data(await e.call("proposal.yes", { id: 1, canvases: [c.id] }));
  assert.deepEqual(yes.placements[0].places, { wide: { x: 8, y: 0, w: 4, h: 2 }, medium: { x: 0, y: 3, w: 6, h: 3 }, narrow: { x: 0, y: 4, w: 8, h: 4 } }, "wide, beside the greeting on wide, under it elsewhere");
});

test("the assistant is told how to make a text widget: its kind, local values and a worked example with a condition", () => {
  const tile = (PROPOSE_TASK_IN_A_RUN.inputSchema as any).properties.tile;
  assert.deepEqual(tile.properties.kind.enum, ["text"]);
  assert.match(tile.properties.kind.description, /A text widget: the person's own words with values in them, no header, nothing that acts\./);
  assert.deepEqual(tile.properties.view.properties.value.properties.local.enum, LOCALS, "the local values, in the schema of a value");
  assert.match(TILE_GUIDE, /## A text widget\nThe person's own words with values in them, "kind": "text"/);
  assert.match(TILE_GUIDE, /\{ "local": one of greeting, day, date, time, week, name, canvas, widgets \}/);
  assert.match(TILE_GUIDE, /A value\nanother widget on the canvas shows is the person's to put in, with Edit text, never yours\./);
  assert.match(TILE_GUIDE, /A text widget with a condition/);
  assert.match(TILE_GUIDE, /"Bring an umbrella\."/);
});
