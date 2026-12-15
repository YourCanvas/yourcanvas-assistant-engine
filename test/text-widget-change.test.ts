import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { toolResults, withAgentTask } from "./support/agent-task.ts";
import { data, PHOTO, refused } from "./support/canvas.ts";
import { until } from "./support/engine.ts";
import { MAIL } from "./support/task.ts";

const tool = (name: string, args: object = {}) => ({ tool: "assistant-engine", name, arguments: args });
const answers = (run: Parameters<typeof toolResults>[0]) => toolResults(run).map((r) => (r.isError ? { refused: r.text } : JSON.parse(r.text)));
const view = (big: unknown[], small?: unknown[]) => ({
  type: "col", gap: "xs", children: [{ type: "text", role: "display", parts: big, key: "big" }, ...(small ? [{ type: "text", role: "body", parts: small, key: "small" }] : [])],
});
const GREETING = view([{ local: "greeting" }, ", ", { local: "name" }, "."], [{ local: "date" }, " · ", { local: "widgets" }]);
const linesOf = (drawn: any) => drawn.view.children.map((line: any) => line.parts);
const words = (parts: unknown[]) => parts.map((part) => (typeof part === "string" ? { text: part } : part));
const MAIL_LINE = { name: "mail line", kind: "fixed run", accounts: [MAIL], when: "by hand", what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails", input: { count: 3 } }] } };
const SAID = { $from: "mail", path: "said", as: "text" };

async function withGreetings(t: TestContext) {
  const e = await withAgentTask(t);
  const home = data(await e.call("canvas.add", { name: "Ochtend" })).canvas;
  const work = data(await e.call("canvas.add", { name: "Werk" })).canvas;
  const photo = data(await e.call("tile.add", { tile: PHOTO })).tile;
  const [pictured] = data(await e.call("placement.add", { tile: photo.id, canvases: [home.id] })).placements;
  const placements = async (c: number) => data(await e.call("canvas.get", { id: c })).placements;
  const [greeting] = await placements(home.id);
  const [other] = await placements(work.id);
  data(await e.call("conversation.start", {}));
  const send = async (text: string, canvas?: number) => {
    const sent = data(await e.call("conversation.send", { id: 1, text, ...(canvas === undefined ? {} : { canvas }) }));
    await until(async () => data(await e.call("run.get", { id: sent.run })).run.outcome !== null, `the end of run ${sent.run}`);
    return e.starter.runs.at(-1)!;
  };
  return { ...e, home, work, greeting, other, pictured, placements, send };
}

test("the assistant sees the text widgets of the canvas the person sees and changes one's words and local values at once; another canvas, another kind and a new value are refused", async (t) => {
  const e = await withGreetings(t);
  const stream = await e.events();
  const big = [{ local: "greeting" }, ", ", { local: "name" }, ". Fijne vrijdag!"];
  const small = [{ local: "day" }, " ", { local: "date" }];
  const friday = view(big, small);
  e.starter.script = [
    tool("list_text_widgets"),
    tool("change_text_widget", { widget: e.other.id, view: friday }),
    tool("change_text_widget", { widget: e.pictured.id, view: friday }),
    tool("change_text_widget", { widget: e.greeting.id, view: view([{ widget: { placement: e.pictured.id, field: "caption" } }]) }),
    tool("change_text_widget", { widget: e.greeting.id, view: view([SAID]) }),
    tool("change_text_widget", { widget: e.greeting.id, view: view(["x".repeat(201)]) }),
    tool("change_text_widget", { widget: e.greeting.id, view: friday }),
    { turn: "Changed." },
  ];
  const run = await e.send("Wish me a good Friday in my greeting.", e.home.id);
  assert.deepEqual(answers(run), [
    { canvas: "Ochtend", widgets: [{ widget: e.greeting.id, task: null, view: GREETING, place: { x: 0, y: 0, w: 8, h: 3 } }] },
    { refused: `There is no widget ${e.other.id} on the canvas the person sees: list_text_widgets gives its text widgets.` },
    { refused: `Widget ${e.pictured.id} is not a text widget: only a text widget is changed this way. For any other, propose_task gives it a new tile by its id (widget).` },
    { refused: "A value from another widget is the person's to put in, with Edit text: keep those the widget has, and add none." },
    { refused: "A value, a count or cases the widget does not have yet comes with the task that reads it, for the person's yes: give task, the whole task, a new one or the one the widget shows." },
    { refused: "This tile cannot be saved. view.children[0].parts holds 201 characters of fixed words: at most 200." },
    { changed: e.greeting.id, shown: `Text widget ${e.greeting.id} is changed on the person's canvas.` },
  ]);
  const [after] = await e.placements(e.home.id);
  assert.deepEqual([after.tile.id, after.tile.task, linesOf(after.tile)], [e.greeting.tile.id, null, [words(big), words(small)]]);
  assert.deepEqual(linesOf((await e.placements(e.work.id))[0].tile), GREETING.children.map((line) => words(line.parts)), "the other canvas's greeting stays");
  assert.ok(stream.events.some((ev) => ev.type === "canvas changed" && ev.data.canvas === e.home.id), "the client reads the canvas again");
  assert.equal(data(await e.call("proposal.list")).proposals.length, 0, "no task proposal for words");

  const caption = { widget: { placement: e.pictured.id, field: "caption" } };
  data(await e.call("tile.edit", { id: e.greeting.tile.id, tile: { task: null, kind: "text", view: view([caption]) } }));
  e.starter.script = [tool("change_text_widget", { widget: e.greeting.id, view: view(["Vandaag: ", caption]) }), { turn: "Changed." }];
  assert.equal(answers(await e.send("Put a word before it.", e.home.id))[0].changed, e.greeting.id);

  e.starter.script = [
    tool("change_text_widget", { view: view(["Week ", { local: "week" }]) }),
    tool("change_text_widget", { view: view([SAID]), task: MAIL_LINE }),
    { turn: "Made." },
  ];
  const [made, withValue] = answers(await e.send("Show the week number.", e.home.id));
  assert.deepEqual(withValue, { refused: "A new text widget made this way has only your own words and local values. One with a value from a source is a new task with its tile: propose_task." });
  const placed = (await e.placements(e.home.id)).find((p: any) => p.id === made.made);
  assert.deepEqual([placed.look, placed.tile.task, linesOf(placed.tile)], ["clear", null, [[{ text: "Week " }, { local: "week" }]]]);

  data(await e.call("placement.add", { tile: placed.tile.id, canvases: [e.work.id] }));
  e.starter.script = [tool("change_text_widget", { widget: placed.id, view: view(["Hallo"]) }), { turn: "No." }];
  assert.deepEqual(answers(await e.send("Change it.", e.home.id)), [{ refused: `Text widget ${placed.id} stands on another canvas too: the person changes it there with Edit text.` }]);

  e.starter.script = [tool("list_text_widgets"), tool("change_text_widget", { widget: e.greeting.id, view: GREETING }), { turn: "No canvas." }];
  assert.deepEqual(answers(await e.send("And now?")), [
    { refused: "The person sent this message with no canvas open: there is no text widget to see or change. Ask them to open the canvas." },
    { refused: "The person sent this message with no canvas open: there is no text widget to see or change. Ask them to open the canvas." },
  ]);
  assert.equal(refused(await e.call("conversation.send", { id: 1, text: "Hi.", canvas: 99 })).kind, "not found");
});

test("a value from a source in the greeting comes with its task as a task proposal: nothing changes before the person's yes; at the yes the task is saved and the greeting shows it", async (t) => {
  const e = await withGreetings(t);
  const small = [{ cases: { on: { $from: "mail", path: "said" }, when: [{ is: { contains: "content" }, value: "Mail waits." }], otherwise: "No mail." } }, " · ", SAID];
  const lines = view(GREETING.children[0]!.parts, small);
  e.starter.script = [tool("change_text_widget", { widget: e.greeting.id, view: lines, task: MAIL_LINE }), { turn: "Proposed." }];
  const run = await e.send("Show my mail in my greeting.", e.home.id);
  assert.deepEqual(answers(run), [
    { proposal: 1, waits: "Task proposal 1 waits for the person's yes; until then the text widget and the tasks stay as they are." },
  ]);
  const [p] = data(await e.call("proposal.list")).proposals;
  assert.deepEqual([p.change, p.name, p.widget, p.tile, p.from.task], ["new", "mail line", e.greeting.tile.id, { kind: "text", view: lines }, "conversation 1"]);
  assert.deepEqual(linesOf((await e.placements(e.home.id))[0].tile), GREETING.children.map((line) => words(line.parts)), "the greeting as it was");
  assert.equal(data(await e.call("task.list")).tasks.some((tk: any) => tk.name === "mail line"), false);
  const part = data(await e.call("conversation.get", { id: 1 })).messages[0].parts.find((x: any) => x.part.kind === "proposal");
  assert.deepEqual([part.now.waiting, part.now.change, part.now.tile.kind, part.now.options, part.now.canvases], [true, "new", "text", null, []]);

  assert.deepEqual(linesOf(data(await e.call("proposal.run", { id: 1 })).tile)[1][0], { text: "Mail waits." }, "the case chosen by the result");
  assert.equal(refused(await e.call("proposal.yes", { id: 1, canvases: [e.home.id] })).message, "Task proposal 1 changes a widget there is: it names no canvases.");
  assert.equal(refused(await e.call("proposal.yes", { id: 1, option: 0 })).message, "Task proposal 1 offers no options.");
  const yes = data(await e.call("proposal.yes", { id: 1 }));
  assert.deepEqual([yes.change, yes.name, yes.tile, yes.placements, typeof yes.tried], ["new", "mail line", e.greeting.tile.id, [], "number"]);
  const [after] = await e.placements(e.home.id);
  assert.deepEqual([after.id, after.tile.task, linesOf(after.tile)[1][2]], [e.greeting.id, "mail line", { value: { as: "text", value: "CONTENT-newest-mails" } }]);
  assert.equal(data(await e.call("task.get", { name: "mail line" })).task.on, true, "shown on a canvas, so it refreshes");
  assert.deepEqual(data(await e.call("proposal.list")).proposals, []);

  e.starter.script = [tool("change_text_widget", { widget: e.greeting.id, view: view(["Hallo."], small) }), { turn: "Changed." }];
  assert.deepEqual(answers(await e.send("Just say hello.", e.home.id))[0].changed, e.greeting.id);
  assert.deepEqual((await e.placements(e.home.id))[0].tile.task, "mail line");
});

test("a text widget's task is a new one or the one it shows: another task of the person's is refused, and no task proposal is kept", async (t) => {
  const e = await withGreetings(t);
  const lines = view(GREETING.children[0]!.parts, [SAID]);
  e.starter.script = [tool("change_text_widget", { widget: e.greeting.id, view: lines, task: { ...MAIL_LINE, name: "morning" } }), { turn: "Refused." }];
  const [answer] = answers(await e.send("Show my mail in my greeting.", e.home.id));
  assert.match(answer.refused ?? "", /"morning"/, "the greeting shows no task: \"morning\" is another task of the person's");
  assert.deepEqual(data(await e.call("proposal.list")).proposals, []);
});

test("a task proposal for a text widget that went before the yes is refused, and its no drops it", async (t) => {
  const e = await withGreetings(t);
  e.starter.script = [tool("change_text_widget", { widget: e.greeting.id, view: view([SAID]), task: MAIL_LINE }), { turn: "Proposed." }];
  await e.send("Show my mail in my greeting.", e.home.id);
  data(await e.call("tile.remove", { id: e.greeting.tile.id }));
  assert.equal(refused(await e.call("proposal.yes", { id: 1 })).message, "The widget task proposal 1 changes is gone: say no to it.");
  assert.equal(data(await e.call("task.list")).tasks.some((tk: any) => tk.name === "mail line"), false, "no task saved");
  data(await e.call("proposal.no", { id: 1 }));
  assert.deepEqual(data(await e.call("proposal.list")).proposals, []);
});
