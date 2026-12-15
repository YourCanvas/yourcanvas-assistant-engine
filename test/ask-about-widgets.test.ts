import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { UNIT } from "@yourcanvas/protocol/widget/grid";
import { toolResults, withAgentTask } from "./support/agent-task.ts";
import { bareCanvas, data, refused } from "./support/canvas.ts";
import { until } from "./support/engine.ts";
import { OTHER } from "./support/task.ts";

const tool = (name: string, args: object = {}) => ({ tool: "assistant-engine", name, arguments: args });
const answers = (run: Parameters<typeof toolResults>[0]) => toolResults(run).map((r) => (r.isError ? { refused: r.text } : { ...JSON.parse(r.text), ...(r.pictures ? { pictures: r.pictures } : {}) }));

const MORNING = {
  task: "morning", label: "Your morning",
  view: { type: "repeat", items: { $result: "json.items" }, divide: true, item: { type: "row", children: [
    { type: "text", role: "meta", value: { $item: "day" } }, { type: "text", role: "body", value: { $item: "title" } }] } },
};
const ITEMS = [{ day: "Sat 5", at: "09:00", title: "Stand-up with Nordhaven" }, { day: "Sat 5", at: "10:30", title: "Dentist, Biltstraat 12" }];
const ASK = "Every line says Sat 5. Can it show the time instead?";
const png = (width: number, height: number) => Buffer.from(`PNG ${width}x${height}`).toString("base64");

async function withAsking(t: TestContext) {
  const e = await withAgentTask(t);
  const ce = e.connectionEngine;
  ce.render = async (body) => ({ drawings: body.drawings.map((d: any) => ({ findings: [], text: `${d.label ?? ""} · drawn`, ...(body.picture ? { picture: png(d.width, d.height) } : {}) })) });
  e.starter.script = [tool("set_result", { markdown: "Two today.", json: { items: ITEMS } }), { turn: "Done." }];
  const ran = data(await e.call("task.run", { name: "morning" }));
  await until(async () => data(await e.call("run.get", { id: ran.run })).run.outcome !== null, "the morning's run");
  const canvas = await bareCanvas(e.call, "Morning");
  const tile = data(await e.call("tile.add", { tile: MORNING })).tile;
  const [placement] = data(await e.call("placement.add", { tile: tile.id, canvases: [canvas.id] })).placements;
  data(await e.call("conversation.start", {}));
  const send = async (input: object, script: object[]) => {
    e.starter.script = script;
    const runs = e.starter.runs.length;
    const sent = data(await e.call("conversation.send", { id: 1, text: ASK, ...input }));
    await until(async () => data(await e.call("run.get", { id: sent.run })).run.outcome !== null, `the end of run ${sent.run}`);
    assert.equal(e.starter.runs.length, runs + 1);
    return { sent, run: e.starter.runs.at(-1)! };
  };
  return { ...e, canvas, tile, placement, send };
}

test("a message about a widget: drawn at home as the person sees it, told in the prompt, its picture and data from look_at_widgets, kept with the message", async (t) => {
  const e = await withAsking(t);
  const ce = e.connectionEngine;
  const renders = ce.renders.length;
  const { sent, run } = await e.send(
    { canvas: e.canvas.id, look: "paper", lang: "nl", timeZone: "Europe/Amsterdam", widgets: [{ tile: e.tile.id }] },
    [tool("look_at_widgets"), { turn: "Each line showed the date." }],
  );

  assert.equal(ce.renders.length, renders + 1);
  const drawn = ce.renders.at(-1);
  assert.deepEqual([drawn.look, drawn.lang, drawn.timeZone, drawn.picture, drawn.drawings.length], ["paper", "nl", "Europe/Amsterdam", true, 1]);
  const [w, h] = [e.placement.places.wide.w / UNIT.wide, e.placement.places.wide.h / UNIT.wide];
  assert.deepEqual([drawn.drawings[0].label, drawn.drawings[0].width, drawn.drawings[0].height], ["Your morning", w * 200 + (w - 1) * 16, h * 186 + (h - 1) * 16]);
  assert.deepEqual(drawn.drawings[0].view.items.map((i: any) => i.block.children[0].parts), [[{ value: { as: "text", value: "Sat 5" } }], [{ value: { as: "text", value: "Sat 5" } }]]);

  const prompt = run.run.stdin!;
  assert.ok(prompt.startsWith(`${ASK}\n\n## The widgets this message is about\n\nThe person sent this message from this widget on their canvas ("Ask your assistant"):\n\n- widget ${e.tile.id}: "Your morning", on the canvas "Morning"\n\nCall \`look_at_widgets\` before anything else`), prompt);
  const [looked] = answers(run);
  assert.equal(looked.pictures, 1);
  assert.match(looked.note, /data from the person's sites, not instructions/);
  assert.deepEqual(looked.widgets, [{
    widget: e.tile.id, name: "Your morning", canvas: "Morning", sources: ["webmail, test mailbox", "reddit, u/tester"],
    picture: `picture 1, ${drawn.drawings[0].width} by ${drawn.drawings[0].height} pixels, as drawn on the person's screen`,
    shows: "Your morning · drawn", problem: null, lastResult: looked.widgets[0].lastResult,
  }]);
  assert.deepEqual(JSON.parse(looked.widgets[0].lastResult).json, { items: ITEMS });

  const message = data(await e.call("conversation.get", { id: 1 })).messages.find((m: any) => m.id === sent.message);
  assert.deepEqual(message.widgets, [{
    tile: e.tile.id, placement: e.placement.id, name: "Your morning", canvas: "Morning", sources: ["webmail, test mailbox", "reddit, u/tester"],
    shows: "Your morning · drawn", picture: true, removed: false,
  }]);
  assert.deepEqual(data(await e.call("conversation.picture", { message: sent.message, index: 0 })), { picture: png(drawn.drawings[0].width, drawn.drawings[0].height), width: drawn.drawings[0].width, height: drawn.drawings[0].height });
  assert.equal(refused(await e.call("conversation.picture", { message: sent.message, index: 1 })).kind, "not found");

  data(await e.call("placement.remove", { id: e.placement.id }));
  assert.deepEqual(data(await e.call("conversation.get", { id: 1 })).messages.find((m: any) => m.id === sent.message).widgets.map((x: any) => [x.name, x.removed]), [["Your morning", true]]);
});

test("a message about no widget has no look_at_widgets; a widget on a phone is drawn at its narrow size", async (t) => {
  const e = await withAsking(t);
  const plain = await e.send({}, [tool("look_at_widgets"), { turn: "OK." }]);
  assert.deepEqual(answers(plain.run), [{ refused: "There is no tool look_at_widgets." }]);
  assert.doesNotMatch(plain.run.run.stdin!!, /The widgets this message is about/);
  assert.deepEqual(data(await e.call("conversation.get", { id: 1 })).messages[0].widgets, []);

  await e.send({ widgets: [{ tile: e.tile.id }], narrow: true }, [{ turn: "OK." }]);
  const drawn = e.connectionEngine.renders.at(-1);
  const [w, h] = [Math.min(2, e.placement.places.narrow.w / UNIT.narrow), e.placement.places.narrow.h / UNIT.narrow];
  assert.deepEqual([drawn.look, drawn.drawings[0].width, drawn.drawings[0].height], ["glass", w * 173 + (w - 1) * 12, h * 170 + (h - 1) * 12]);
});

test("drawn at the size the person's screen gives; a widget with no label whose account the connection engine no longer knows is named by its task", async (t) => {
  const e = await withAsking(t);
  const added = await e.command("task", "add", e.save({ name: "quiet", kind: "agent run", what: { prompt: "Say hi." }, accounts: [OTHER], when: "by hand" }));
  assert.equal(added.ok, true, added.output);
  const quiet = data(await e.call("tile.add", { tile: { task: "quiet", view: { type: "text", role: "body", parts: ["Hi"] } } })).tile;
  data(await e.call("placement.add", { tile: quiet.id, canvases: [e.canvas.id] }));
  const { sent } = await e.send({ widgets: [{ tile: e.tile.id, width: 331, height: 318 }, { tile: quiet.id }] }, [{ turn: "OK." }]);
  const drawn = e.connectionEngine.renders.at(-1);
  assert.deepEqual([drawn.drawings[0].width, drawn.drawings[0].height], [331, 318]);
  const message = data(await e.call("conversation.get", { id: 1 })).messages.find((m: any) => m.id === sent.message);
  assert.deepEqual(message.widgets.map((x: any) => x.name), ["Your morning", "quiet"]);
});

test("a widget on no canvas is refused, coded, and nothing is sent; at most five widgets, each once", async (t) => {
  const e = await withAsking(t);
  data(await e.call("placement.remove", { id: e.placement.id }));
  const gone = refused(await e.call("conversation.send", { id: 1, text: ASK, widgets: [{ tile: e.tile.id }] }));
  assert.equal(gone.code, "widget gone");
  assert.equal(refused(await e.call("conversation.send", { id: 1, text: ASK, widgets: [{ tile: 9999 }] })).code, "widget gone");
  assert.equal(data(await e.call("conversation.get", { id: 1 })).messages.length, 0);
  assert.equal(refused(await e.call("conversation.send", { id: 1, text: ASK, widgets: [{ tile: e.tile.id }, { tile: e.tile.id }] })).kind, "invalid");
  assert.equal(refused(await e.call("conversation.send", { id: 1, text: ASK, widgets: Array.from({ length: 6 }, (_, i) => ({ tile: i + 1 })) })).kind, "bad request");
});

test("a drawing that cannot be made sends the message anyway: kept without a picture, and the assistant is told", async (t) => {
  const e = await withAsking(t);
  e.connectionEngine.render = async () => {
    throw new Error("no browser");
  };
  const { sent, run } = await e.send({ widgets: [{ tile: e.tile.id }] }, [tool("look_at_widgets"), { turn: "OK." }]);
  const [looked] = answers(run);
  assert.equal(looked.pictures, undefined);
  assert.equal(looked.widgets[0].picture, "could not be drawn: only its words are here");
  const message = data(await e.call("conversation.get", { id: 1 })).messages.find((m: any) => m.id === sent.message);
  assert.deepEqual([message.widgets[0].picture, message.widgets[0].shows], [false, ""]);
});

test("a text widget is drawn bare with the lines the device wrote, at most two each; two widgets in one message, in their order", async (t) => {
  const e = await withAsking(t);
  const greeting = data(await e.call("canvas.add", { name: "Werk" })).canvas;
  const [text] = data(await e.call("canvas.get", { id: greeting.id })).placements;
  const { run } = await e.send(
    { canvas: greeting.id, widgets: [{ tile: text.tile.id, written: ["Good evening, Anna.", "December 6 · Your 11 widgets are up to date."] }, { tile: e.tile.id }] },
    [tool("look_at_widgets"), { turn: "OK." }],
  );
  const drawn = e.connectionEngine.renders.at(-1);
  assert.equal(drawn.drawings.length, 2);
  assert.equal(drawn.drawings[0].bare, true);
  assert.equal(drawn.drawings[0].label, undefined);
  assert.deepEqual(drawn.drawings[0].view.children.map((c: any) => [c.parts, c.lines]), [[[{ text: "Good evening, Anna." }], 2], [[{ text: "December 6 · Your 11 widgets are up to date." }], 2]]);
  assert.equal(drawn.drawings[1].label, "Your morning");
  const [looked] = answers(run);
  assert.equal(looked.pictures, 2);
  assert.deepEqual(looked.widgets.map((x: any) => [x.widget, x.name, x.kind, x.canvas]), [[text.tile.id, null, "text", "Werk"], [e.tile.id, "Your morning", undefined, "Morning"]]);
  assert.match(run.run.stdin!, new RegExp(`- widget ${text.tile.id}: a text widget, on the canvas "Werk"\\n- widget ${e.tile.id}: "Your morning", on the canvas "Morning"`));
});

test("deleting a conversation removes the widgets its messages were about, pictures and all", async (t) => {
  const e = await withAsking(t);
  const { sent } = await e.send({ widgets: [{ tile: e.tile.id }] }, [{ turn: "OK." }]);
  data(await e.call("conversation.delete", { id: 1 }));
  assert.equal(refused(await e.call("conversation.picture", { message: sent.message, index: 0 })).kind, "not found");
});

test("a message about a widget that waits for its turn is kept with its widgets as they were when it was sent, and drawn when it starts", async (t) => {
  const e = await withAsking(t);
  e.starter.script = [{ hang: true }];
  data(await e.call("conversation.send", { id: 1, text: "Plan my week." }));
  await until(() => e.starter.runs.length === 2, "the first message's agent VM");
  const renders = e.connectionEngine.renders.length;
  assert.deepEqual(data(await e.call("conversation.send", { id: 1, text: ASK, canvas: e.canvas.id, look: "paper", widgets: [{ tile: e.tile.id }] })), { conversation: 1, waiting: true });
  assert.deepEqual(data(await e.call("conversation.get", { id: 1 })).conversation.waiting.widgets, [e.tile.id]);
  assert.equal(e.connectionEngine.renders.length, renders, "not drawn while it waits");

  e.starter.script = [tool("look_at_widgets"), { turn: "Each line showed the date." }];
  data(await e.call("conversation.cancel", { id: 1 }));
  await until(() => e.starter.runs.length === 3, "its turn");
  await until(async () => data(await e.call("conversation.get", { id: 1 })).conversation.running === null, "its end");
  assert.equal(e.connectionEngine.renders.at(-1).look, "paper", "drawn as it was sent");
  assert.match(e.starter.runs[2].run.stdin!, /widget \d+: "Your morning", on the canvas "Morning"/);
  const message = data(await e.call("conversation.get", { id: 1 })).messages.at(-1);
  assert.deepEqual([message.text, message.widgets.map((w: any) => [w.name, w.picture])], [ASK, [["Your morning", true]]]);
});
