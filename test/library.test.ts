import assert from "node:assert/strict";
import { test } from "node:test";
import { data, FIGURE, MAIL_TASK, PHOTO, refused, ROWS, withCanvas } from "./support/canvas.ts";
import { until } from "./support/engine.ts";
import { MAIL } from "./support/task.ts";

const HOURLY = { rrule: "FREQ=HOURLY", timeZone: "Europe/Amsterdam" };
const NEWS = { name: "news", kind: "agent run", what: { prompt: "Summarise my newest mails." }, accounts: [MAIL], when: HOURLY };
const NEWS_TILE = { task: "news", view: { type: "text", role: "head", value: { $result: "markdown", as: "text" }, lines: 3 } };

test("undo by placing the same tile again: its task is switched on, and a fixed run is read once at once so the tile is fresh", async (t) => {
  const e = await withCanvas(t);
  data(await e.call("task.edit", { task: { ...MAIL_TASK, when: HOURLY } }));
  const c = await e.canvas();
  const figure = await e.tile();
  const p = await e.place(c.id, figure.id);
  assert.equal(data(await e.call("run.list", {})).runs.length, 1, "read at its first placing");
  assert.deepEqual(data(await e.call("placement.remove", { id: p.id })), { id: p.id, taskOff: "mail", thrownAway: false });

  const back = data(await e.call("placement.add", { tile: figure.id, canvases: [c.id], places: p.places, look: p.look }));
  assert.deepEqual([back.placements[0].places, back.taskOn], [p.places, "mail"], "where it stood, its task on");
  const mail = data(await e.call("task.get", { name: "mail" }));
  assert.equal(mail.task.on, true);
  assert.equal(typeof mail.next, "number", "on its schedule again");
  await until(async () => (await e.drawn(c.id))[0].run === 2, "the read at once");
  const runs = data(await e.call("run.list", {})).runs;
  assert.deepEqual(runs.map((r: any) => [r.id, r.task, r.trigger, r.outcome]), [[2, "mail", "person", { kind: "done" }], [1, "mail", "person", { kind: "done" }]], "one run more");
  assert.deepEqual((await e.drawn(c.id))[0].view.children[0].parts, [{ value: { as: "number", value: 3 } }], "the tile is fresh");

  const other = await e.canvas("Werk");
  assert.equal(data(await e.call("placement.add", { tile: figure.id, canvases: [other.id] })).taskOn, null, "on already");
  assert.equal(data(await e.call("run.list", {})).runs.length, 2, "no read more");
});

test("a task that may spend AI is only scheduled again when its tile is placed, never run because it was placed", async (t) => {
  const e = await withCanvas(t);
  const saved = await e.save(NEWS);
  assert.equal(saved.ok, true, saved.output);
  const c = await e.canvas();
  const tile = await e.tile(NEWS_TILE);
  const p = await e.place(c.id, tile.id);
  assert.equal(data(await e.call("placement.remove", { id: p.id })).taskOff, "news");
  assert.equal(data(await e.call("task.get", { name: "news" })).next, null);
  assert.equal(data(await e.call("placement.add", { tile: tile.id, canvases: [c.id] })).taskOn, "news");
  const news = data(await e.call("task.get", { name: "news" }));
  assert.deepEqual([news.task.on, typeof news.next], [true, "number"]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(data(await e.call("run.list", {})).runs.length, 0, "nothing ran");
});

test("a task another placed tile shows is on already: placing a second tile switches nothing and reads nothing", async (t) => {
  const e = await withCanvas(t);
  const c = await e.canvas();
  await e.place(c.id, (await e.tile()).id);
  assert.equal(data(await e.call("run.list", {})).runs.length, 1, "read at its first placing");
  const second = await e.tile(FIGURE);
  assert.equal(data(await e.call("placement.add", { tile: second.id, canvases: [c.id] })).taskOn, null);
  assert.equal(data(await e.call("run.list", {})).runs.length, 1);
});

test("on no canvas means off: a tile made for a task no tile on a canvas shows switches it off, and nothing runs until one is placed", async (t) => {
  const e = await withCanvas(t);
  data(await e.call("task.edit", { task: { ...MAIL_TASK, when: HOURLY } }));
  const loose = await e.tile();
  const mail = data(await e.call("task.get", { name: "mail" }));
  assert.deepEqual([mail.task.on, mail.next], [false, null], "saved, and off");
  assert.deepEqual(refused(await e.call("task.on", { name: "mail" })), {
    kind: "refused", code: "task only in library", task: "mail",
  });
  data(await e.call("task.edit", { task: { ...MAIL_TASK, when: HOURLY, on: true } }));
  assert.equal(data(await e.call("task.get", { name: "mail" })).task.on, false, "an edit does not switch it on either");
  e.clock.advance(3 * 3600_000);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(data(await e.call("run.list", {})).runs.length, 0, "nothing ran");

  const c = await e.canvas();
  await e.place(c.id, loose.id);
  assert.equal(data(await e.call("task.get", { name: "mail" })).task.on, true);
  assert.equal(data(await e.call("run.list", {})).runs.length, 1, "read once at placing");
  await e.tile(FIGURE);
  assert.equal(data(await e.call("task.get", { name: "mail" })).task.on, true, "a tile on a canvas shows it: a second on no canvas changes nothing");
  assert.equal(data(await e.call("task.run", { name: "mail" })).ok, true, "by hand it runs, as any task does");
});

test("a task with no tile at all is left as it is: on, on its schedule", async (t) => {
  const e = await withCanvas(t);
  data(await e.call("task.edit", { task: { ...MAIL_TASK, when: HOURLY } }));
  assert.equal(data(await e.call("task.off", { name: "mail" })).name, "mail");
  assert.equal(data(await e.call("task.on", { name: "mail" })).already, false);
  assert.equal(typeof data(await e.call("task.get", { name: "mail" })).next, "number");
});

test("the Library lists every tile with what it knows of it, the canvases it stands on, what it draws as canvas.get draws it, its label and its task", async (t) => {
  const e = await withCanvas(t);
  data(await e.call("task.edit", { task: { ...MAIL_TASK, when: HOURLY } }));
  const morning = await e.canvas();
  const work = await e.canvas("Werk");
  const made = e.clock.now();
  const figure = await e.tile();
  await e.tile({ ...PHOTO, label: "Alaska" });
  await e.tile(PHOTO);
  await e.place(morning.id, figure.id);
  await e.place(work.id, figure.id);
  const list = async () => data(await e.call("library.list")).tiles;

  const [f, p, bare] = await list();
  const drawn = data(await e.call("canvas.get", { id: morning.id })).placements[0].tile;
  assert.deepEqual(f, {
    id: figure.id, origin: null, madeAt: made, leftAt: null, canvases: [morning.id, work.id], tile: drawn, label: "mail",
    task: { name: "mail", kind: "fixed run", when: HOURLY, on: true, ai: false },
  });
  assert.deepEqual([p.canvases, p.label, p.task, p.tile.problem], [[], "Alaska", null, { kind: "never ran", outcome: null }], "on no canvas, drawn all the same; with no task, labelled by its header");
  assert.equal(bare.label, "text", "with no task and no header, the word the client says in the person's language");

  e.clock.advance(60_000);
  data(await e.call("placement.remove", { id: data(await e.call("canvas.get", { id: work.id })).placements[0].id }));
  assert.deepEqual([(await list())[0].canvases, (await list())[0].leftAt, (await list())[0].task.on], [[morning.id], null, true]);
  e.clock.advance(60_000);
  const left = e.clock.now();
  data(await e.call("placement.remove", { id: data(await e.call("canvas.get", { id: morning.id })).placements[0].id }));
  assert.deepEqual([(await list())[0].canvases, (await list())[0].leftAt, (await list())[0].task.on], [[], left, false]);
  await e.place(work.id, figure.id);
  assert.deepEqual([(await list())[0].canvases, (await list())[0].leftAt], [[work.id], null], "placed again");
});

test("a canvas removed with its tiles: all of them in the Library, each with when it left", async (t) => {
  const e = await withCanvas(t);
  const work = await e.canvas("Werk");
  const tiles = [await e.tile(), await e.tile(ROWS), await e.tile(PHOTO)];
  for (const tl of tiles) await e.place(work.id, tl.id);
  e.clock.advance(1000);
  data(await e.call("canvas.remove", { id: work.id }));
  assert.deepEqual(data(await e.call("library.list")).tiles.map((tl: any) => [tl.id, tl.canvases, tl.leftAt]), tiles.map((tl) => [tl.id, [], e.clock.now()]));
});

test("the Library tells on the stream when a tile is made, changed, thrown away, or put on or taken from a canvas; a replay gives its latest change", async (t) => {
  const e = await withCanvas(t);
  const c = await e.canvas();
  const events = await e.events();
  const seen = () => events.events.filter((ev) => ev.type === "library changed");
  let id = 0;
  const steps: Array<[string, () => Promise<unknown>]> = [
    ["made", async () => (id = (await e.tile(PHOTO)).id)],
    ["changed", () => e.call("tile.edit", { id, tile: { task: null, view: { type: "image", photo: "sea-of-cloud", fit: "fill" } } })],
    ["put on a canvas", () => e.place(c.id, id)],
    ["taken from it", async () => e.call("placement.remove", { id: data(await e.call("canvas.get", { id: c.id })).placements[0].id })],
    ["thrown away", () => e.call("tile.remove", { id })],
  ];
  for (const [what, change] of steps) {
    const before = seen().length;
    e.clock.advance(1000);
    await change();
    await until(() => seen().length === before + 1, `the event of a tile ${what}`);
    assert.deepEqual(seen().at(-1).data, {});
  }
  data(await e.call("canvas.rename", { id: c.id, name: "Thuis" }));
  const replay = await e.events({ after: 0 });
  await until(() => replay.events.some((ev) => ev.type === "canvas changed"), "the replay");
  assert.deepEqual(replay.events.filter((ev) => ev.type === "library changed").map((ev) => ev.at), [seen().at(-1).at], "only its latest");
});

test("a task the person switched off while its tile stood on a canvas stays off when the tile is put back; switched on by hand, placing works again", async (t) => {
  const e = await withCanvas(t);
  data(await e.call("task.edit", { task: { ...MAIL_TASK, when: HOURLY } }));
  const c = await e.canvas();
  const figure = await e.tile();
  const p = await e.place(c.id, figure.id);
  data(await e.call("task.off", { name: "mail" }));
  assert.deepEqual(data(await e.call("placement.remove", { id: p.id })), { id: p.id, taskOff: null, thrownAway: false }, "off already");
  const back = data(await e.call("placement.add", { tile: figure.id, canvases: [c.id] }));
  assert.equal(back.taskOn, null, "off by hand stays off");
  assert.equal(data(await e.call("task.get", { name: "mail" })).task.on, false);
  assert.equal(data(await e.call("run.list", {})).runs.length, 1, "only the read at its first placing");

  data(await e.call("task.on", { name: "mail" }));
  data(await e.call("placement.remove", { id: back.placements[0].id }));
  assert.equal(data(await e.call("placement.add", { tile: figure.id, canvases: [c.id] })).taskOn, "mail", "off as nothing showed it: on again");

  data(await e.call("placement.remove", { id: data(await e.call("canvas.get", { id: c.id })).placements[0].id }));
  data(await e.call("task.off", { name: "mail" }));
  assert.equal(data(await e.call("placement.add", { tile: figure.id, canvases: [c.id] })).taskOn, null);
});
