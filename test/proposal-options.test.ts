import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { Ajv } from "ajv";
import { PROPOSE_TASK, PROPOSE_TASK_IN_A_RUN } from "../src/engine-tools.ts";
import { SIZES } from "@yourcanvas/protocol/widget/grid";
import { BLOCKS, GAPS, KINDS, LOCALS, PHOTOS, ROLES, SYMBOLS, TONES, UNITS } from "@yourcanvas/protocol/widget/blocks";
import { RECIPES } from "@yourcanvas/protocol/widget/recipes";
import { bareCanvas, data, refused } from "./support/canvas.ts";
import { toolResults, withAgentTask } from "./support/agent-task.ts";
import { MAIL } from "./support/task.ts";
import { until } from "./support/engine.ts";

const EVENING = {
  name: "evening", kind: "fixed run", accounts: [MAIL], when: "by hand",
  what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails", input: { count: 3 } }] },
};
const SAID = { $from: "mail", path: "said", as: "text" };
const LINE = { view: { type: "text", role: "title", value: SAID }, label: "Mail" };
const BIG = { view: { type: "text", role: "display", value: SAID }, size: "wide" };
const tool = (name: string, args: object) => ({ tool: "assistant-engine", name, arguments: args });
const answers = (run: Parameters<typeof toolResults>[0]) => toolResults(run).map((r) => (r.isError ? { refused: r.text } : JSON.parse(r.text)));
const waits = (id: number) => ({ proposal: id, waits: `Task proposal ${id} waits for the person's yes; until then no task changes.` });

test("a new task with options: each checked as a tile, the try draws each, the yes takes the one named at its size", async (t) => {
  const e = await withAgentTask(t);
  const c = await bareCanvas(e.call, "Ochtend");
  const options = [{ tile: LINE, why: "The newest mail at a glance." }, { tile: BIG, why: "Big, for across the room." }];
  e.starter.script = [
    tool("propose_task", { change: "new", task: EVENING, options: [options[0]] }),
    tool("propose_task", { change: "new", task: EVENING, tile: LINE, options }),
    tool("propose_task", { change: "new", task: EVENING, options: [options[0], { ...options[1], why: "x".repeat(121) }] }),
    tool("propose_task", { change: "new", task: EVENING, options: [options[0], { ...options[0], why: "Again." }] }),
    tool("propose_task", { change: "new", task: EVENING, options: [options[0], { tile: { view: { type: "text", value: { $from: "inbox", path: "said" } } }, why: "Other." }] }),
    tool("propose_task", { change: "new", task: EVENING, options: [{ ...options[0], tile: { ...LINE, recipe: "figure" } }, options[1]] }),
  ];
  data(await e.call("task.run", { name: "morning" }));
  assert.deepEqual(answers(e.starter.runs[0]), [
    { refused: '"options" is 2 or 3 tiles to choose from, each { "tile", "why" }: different ideas on the same task.' },
    { refused: "Give one tile, or options to choose from: not both." },
    { refused: "options[1].why is one line on what this one is good for, at most 120 characters." },
    { refused: "Each option is a different widget: two have the same view." },
    { refused: 'This tile cannot be saved. view.value takes the step "inbox", which the task "evening" has not.' },
    waits(1),
  ]);
  const [listed] = data(await e.call("proposal.list")).proposals;
  assert.deepEqual([listed.tile, listed.options], [null, options], "the recipe named is for the record only");

  const tried = data(await e.call("proposal.run", { id: 1 }));
  assert.equal(tried.tile, null);
  assert.deepEqual(tried.options.map((o: any) => [o.task, o.view.role, o.view.parts, o.label ?? null]), [
    ["evening", "title", [{ value: { as: "text", value: "CONTENT-newest-mails" } }], "Mail"],
    ["evening", "display", [{ value: { as: "text", value: "CONTENT-newest-mails" } }], null],
  ]);
  assert.match((await e.command("proposal")).output, /It offers 2 tiles to choose from: 0, The newest mail at a glance\.; 1, Big, for across the room\./);

  assert.equal((await e.call("proposal.yes", { id: 1, canvases: [c.id] }) as any).error.message, 'Task proposal 1 offers 2 options: say which one the person chose ("option", from 0 to 1).');
  assert.equal((await e.call("proposal.yes", { id: 1, canvases: [c.id], option: 2 }) as any).error.message, 'Task proposal 1 offers 2 options: say which one the person chose ("option", from 0 to 1).');
  const yes = data(await e.call("proposal.yes", { id: 1, canvases: [c.id], option: 1 }));
  assert.deepEqual(yes.placements[0].places, { wide: { x: 0, y: 0, w: 4, h: 2 }, medium: { x: 0, y: 0, w: 6, h: 3 }, narrow: { x: 0, y: 0, w: 8, h: 4 } }, "at the option's size");
  assert.deepEqual(data(await e.call("tile.list")).tiles.map(({ id, canvases, ...tile }: any) => tile), [{ task: "evening", view: BIG.view, origin: { from: "assistant" } }]);
  assert.deepEqual(data(await e.call("proposal.list")).proposals, []);
});

test("a change gives a widget there is a new tile, with its task as it is or changed: the yes changes it where it stands, its places kept", async (t) => {
  const e = await withAgentTask(t);
  const c = await bareCanvas(e.call, "Ochtend");
  e.starter.script = [tool("propose_task", { change: "new", task: EVENING, tile: LINE })];
  data(await e.call("task.run", { name: "morning" }));
  const made = data(await e.call("proposal.yes", { id: 1, canvases: [c.id] }));
  const placed = made.placements[0];

  const second = data(await e.call("tile.add", { tile: { task: null, view: { type: "text", value: "Hallo" } } })).tile;
  const six = { ...EVENING, what: { steps: [{ ...EVENING.what.steps[0], input: { count: 6 } }] } };
  e.starter.script = [
    tool("get_task", { name: "evening" }),
    tool("propose_task", { change: "change", task: six, options: [{ tile: LINE, why: "A line." }, { tile: { view: BIG.view }, why: "Big." }] }),
    tool("propose_task", { change: "change", task: EVENING, widget: 999, tile: LINE }),
    tool("propose_task", { change: "change", task: EVENING }),
    tool("propose_task", { change: "change", task: EVENING, tile: { view: BIG.view } }),
    tool("propose_task", { change: "change", task: six, tile: { view: BIG.view }, widget: made.tile }),
  ];
  data(await e.call("task.run", { name: "morning" }));
  const [got, ...rest] = answers(e.starter.runs[1]);
  assert.deepEqual(got.tiles, [{ widget: made.tile, tile: LINE }]);
  assert.deepEqual(rest, [
    { refused: "Options are for a new task's widget: a change gives one new tile for a widget there is." },
    { refused: "There is no widget 999: get_task gives a task's tiles with their ids." },
    { refused: 'This is the task "evening" as it is.' },
    waits(2),
    waits(3),
  ]);
  const proposals = data(await e.call("proposal.list")).proposals;
  assert.deepEqual(proposals.map((p: any) => [p.change, p.widget, p.changedFields, p.tile]), [["change", made.tile, [], { view: BIG.view }], ["change", made.tile, ["what"], { view: BIG.view }]]);
  assert.equal((await e.call("proposal.yes", { id: 2, canvases: [c.id] }) as any).error.message, "Task proposal 2 changes a widget there is: it names no canvases.");

  const yes = data(await e.call("proposal.yes", { id: 2 }));
  assert.deepEqual([yes.change, yes.tile, yes.placements], ["change", made.tile, []]);
  const [now] = data(await e.call("canvas.get", { id: c.id })).placements;
  assert.deepEqual([now.id, now.places, now.tile.view.role], [placed.id, placed.places, "display"], "the same placement, where it stood");
  data(await e.call("proposal.yes", { id: 3 }));
  assert.deepEqual(data(await e.call("task.get", { name: "evening" })).task.what, six.what);

  data(await e.call("tile.edit", { id: second.id, tile: { task: "evening", view: { type: "text", value: "Hallo" } } }));
  e.starter.script = [tool("propose_task", { change: "change", task: six, tile: LINE }), tool("propose_task", { change: "change", task: six, tile: LINE, widget: second.id })];
  data(await e.call("task.run", { name: "morning" }));
  assert.deepEqual(answers(e.starter.runs[2]), [{ refused: '2 widgets show the task "evening": say which one changes with "widget", its id from get_task.' }, waits(4)]);
});

test("a widget's change that went before the yes is refused, and a widget of another task stays that task's", async (t) => {
  const e = await withAgentTask(t);
  const c = await bareCanvas(e.call, "Ochtend");
  e.starter.script = [tool("propose_task", { change: "new", task: EVENING, tile: LINE }), tool("propose_task", { change: "new", task: { ...EVENING, name: "night" }, tile: LINE })];
  data(await e.call("task.run", { name: "morning" }));
  const evening = data(await e.call("proposal.yes", { id: 1, canvases: [c.id] })).tile;
  data(await e.call("proposal.yes", { id: 2, canvases: [c.id] }));
  e.starter.script = [
    tool("propose_task", { change: "change", task: { ...EVENING, name: "night" }, tile: { view: BIG.view }, widget: evening }),
    tool("propose_task", { change: "change", task: EVENING, tile: { view: BIG.view }, widget: evening }),
  ];
  data(await e.call("task.run", { name: "morning" }));
  assert.deepEqual(answers(e.starter.runs[1]), [{ refused: `There is already a task named "night": give widget ${evening} a new task, or the one it shows.` }, waits(3)]);
  data(await e.call("tile.edit", { id: evening, tile: { task: "night", ...LINE } }));
  assert.equal((await e.call("proposal.yes", { id: 3 }) as any).error.message, `Widget ${evening} shows the task "night" now: say no to task proposal 3.`);
  data(await e.call("tile.edit", { id: evening, tile: { task: "evening", ...LINE } }));
  await until(async () => data(await e.call("run.list", {})).runs.every((r: any) => r.outcome !== null), "the runs to end");
  data(await e.call("tile.remove", { id: evening }));
  assert.equal((await e.call("proposal.yes", { id: 3 }) as any).error.message, "The widget task proposal 3 changes is gone: say no to it.");
  assert.deepEqual(data(await e.call("proposal.no", { id: 3 })), { id: 3 });
});

test("a yes to a task change is refused when another widget of the task would no longer fit, as task.edit is (with its widget and without)", async (t) => {
  const e = await withAgentTask(t);
  const c = await bareCanvas(e.call, "Ochtend");
  e.starter.script = [tool("propose_task", { change: "new", task: EVENING, tile: LINE })];
  data(await e.call("task.run", { name: "morning" }));
  const first = data(await e.call("proposal.yes", { id: 1, canvases: [c.id] })).tile;
  const other = data(await e.call("tile.add", { tile: { task: "evening", label: "Post", view: { type: "text", value: SAID } } })).tile.id;
  const renamed = { ...EVENING, what: { steps: [{ ...EVENING.what.steps[0], id: "post" }] } };
  e.starter.script = [
    tool("propose_task", { change: "change", task: renamed, tile: { ...LINE, view: { ...LINE.view, value: { ...SAID, $from: "post" } } }, widget: first }),
    tool("propose_task", { change: "change", task: renamed }),
  ];
  data(await e.call("task.run", { name: "morning" }));
  await until(async () => data(await e.call("run.list", {})).runs.every((r: any) => r.outcome !== null), "the runs to end");
  assert.deepEqual(answers(e.starter.runs[1]), [waits(2), waits(3)]);
  assert.deepEqual(refused(await e.call("proposal.yes", { id: 2 })), { kind: "invalid", code: "widget would not fit", tile: other, widget: "Post" });
  assert.deepEqual(refused(await e.call("proposal.yes", { id: 3 })), { kind: "invalid", code: "widget would not fit", tile: first, widget: "Mail" });
  assert.deepEqual(data(await e.call("task.get", { name: "evening" })).task.what, EVENING.what, "the task is as it was");
  assert.equal(data(await e.call("tile.list")).tiles.find((tl: any) => tl.id === first).view.value.$from, "mail", "and its widget");
});

test("propose_task's schema lists every choice as an enum (blocks, roles, tones, kinds, units, gaps, symbols, photos, sizes, recipes), takes every recipe and example tile, and names no field a vendor refuses", () => {
  const enums = new Set<string>();
  const names: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== "object") return;
    const o = node as Record<string, any>;
    if (Array.isArray(o.enum)) enums.add(JSON.stringify(o.enum));
    if (o.properties) names.push(...Object.keys(o.properties));
    Object.values(o).forEach(walk);
  };
  for (const tool of [PROPOSE_TASK, PROPOSE_TASK_IN_A_RUN]) {
    enums.clear();
    names.length = 0;
    walk(tool.inputSchema);
    for (const list of [Object.keys(BLOCKS), ROLES, TONES, KINDS, UNITS, GAPS, PHOTOS, SIZES, Object.keys(RECIPES), LOCALS]) assert.ok(enums.has(JSON.stringify(list)), JSON.stringify(list));
    assert.ok([...enums].some((e) => SYMBOLS.every((s) => e.includes(`"${s}"`))), "the symbols");
    assert.deepEqual(names.filter((n) => !/^[a-zA-Z0-9_.-]{1,64}$/.test(n)), [], "Claude's API takes no other field names");
    assert.ok(JSON.stringify(tool.inputSchema).length < 35_000, "small enough to send with every message");
  }
  const ajv = new Ajv({ strict: false });
  const tileOk = ajv.compile((PROPOSE_TASK.inputSchema.properties as any).tile);
  const folder = new URL(import.meta.resolve("@yourcanvas/protocol/contracts/interface.json")).pathname.replace(/contracts\/interface\.json$/, "examples/");
  for (const kind of ["recipes", "tiles"]) {
    for (const file of readdirSync(folder + kind)) {
      const { sample: _s, task: _t, ...tile } = JSON.parse(readFileSync(folder + kind + "/" + file, "utf8"));
      assert.ok(tileOk(tile), `${kind}/${file}: ${ajv.errorsText(tileOk.errors)}`);
    }
  }
  for (const mine of [{ $item: "fromMe" }, { on: { $item: "sender" }, is: { equals: "me" } }]) {
    const chat = {
      view: { type: "repeat", items: { $from: "chats", path: "items" }, item: { type: "text", value: { $item: "name" }, tap: "open" } },
      detail: {
        open: {
          read: { account: "acc-chat", operation: "messages.list", input: { chat: { $item: "id" } } },
          view: { type: "thread", items: { $open: "messages" }, text: { $item: "text" }, media: { $item: "media" }, at: { $item: "at" }, sender: { $item: "sender" }, mine },
        },
      },
    };
    assert.ok(tileOk(chat), `thread with mine=${JSON.stringify(mine)}: ${ajv.errorsText(tileOk.errors)}`);
  }
});

test("a change to a widget there is keeps the parts the person turned off that its new tree has at the yes, unless it gives its own hidden (P44)", async (t) => {
  const e = await withAgentTask(t);
  const c = await bareCanvas(e.call, "Ochtend");
  const named = (label: string) => ({ label, view: { type: "col", children: [{ type: "text", role: "title", value: SAID, slot: "Line" }, { type: "text", role: "meta", value: "nieuwste mail", slot: "Note" }] } });
  e.starter.script = [tool("propose_task", { change: "new", task: EVENING, tile: named("Mail") })];
  data(await e.call("task.run", { name: "morning" }));
  const made = data(await e.call("proposal.yes", { id: 1, canvases: [c.id] }));
  const edit = (hidden?: string[]) => e.call("tile.edit", { id: made.tile, tile: { task: "evening", ...named("Mail"), ...(hidden ? { hidden } : {}) } });
  const hiddenNow = async () => data(await e.call("tile.list")).tiles.find((x: any) => x.id === made.tile).hidden;
  data(await edit(["Note"]));
  e.starter.script = [
    tool("propose_task", { change: "change", task: EVENING, tile: named("Post") }),
    tool("propose_task", { change: "change", task: EVENING, tile: { ...named("Alles"), hidden: [] } }),
    tool("propose_task", { change: "change", task: EVENING, tile: { label: "Kort", view: { type: "text", role: "title", value: SAID } } }),
    tool("propose_task", { change: "change", task: EVENING, tile: named("Later") }),
    tool("propose_task", { change: "change", task: EVENING, tile: { label: "Kapot", view: { type: "col", children: [null] } } }),
  ];
  data(await e.call("task.run", { name: "morning" }));
  assert.match(answers(e.starter.runs[1]).at(-1).refused, /^This tile cannot be saved\. view\.children\[0\]/, "a tree that does not parse is refused in words");
  const proposed = data(await e.call("proposal.list")).proposals.map((p: any) => [p.tile.label, p.tile.hidden]);
  assert.deepEqual(proposed.slice(0, 4), [["Post", undefined], ["Alles", []], ["Kort", undefined], ["Later", undefined]], "its own hidden kept as given; left out, the yes decides");
  const tried = data(await e.call("proposal.run", { id: 2 }));
  assert.ok(!JSON.stringify(tried.tile.view).includes("nieuwste mail"), JSON.stringify(tried.tile.view));
  data(await e.call("proposal.yes", { id: 2 }));
  assert.deepEqual(await hiddenNow(), ["Note"], "kept");
  data(await edit());
  data(await e.call("proposal.yes", { id: 5 }));
  assert.equal(await hiddenNow(), undefined, "as the widget is at the yes");
  data(await edit(["Note"]));
  data(await e.call("proposal.yes", { id: 3 }));
  assert.equal(await hiddenNow(), undefined, "[] turns every part on");
  data(await edit(["Note"]));
  data(await e.call("proposal.yes", { id: 4 }));
  assert.equal(await hiddenNow(), undefined, "a tree without the part has none");
});
