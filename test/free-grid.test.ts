import assert from "node:assert/strict";
import { test } from "node:test";
import { FORMS, hit, type Form, type Place } from "@yourcanvas/protocol/widget/grid";
import { testEngine, until } from "./support/engine.ts";
import { bareCanvas, PHOTO } from "./support/canvas.ts";

const data = (answer: { ok: boolean; data?: unknown; error?: unknown }): any => {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.data;
};

const FIGURE = { task: null, view: { type: "col", gap: "sm", children: [{ type: "text", role: "figure", value: "21°", key: "value" }, { type: "text", role: "meta", value: "Berlijn", key: "label" }] } };

async function withGrid(t: Parameters<typeof testEngine>[0]) {
  const e = await testEngine(t);
  const canvas = async (name = "Ochtend") => (await bareCanvas(e.call, name)).id as number;
  const tile = async (given: object = FIGURE) => data(await e.call("tile.add", { tile: given })).tile.id as number;
  const add = async (c: number, tl: number, more: object = {}) => data(await e.call("placement.add", { tile: tl, canvases: [c], ...more })).placements[0];
  const place = async (id: number, form: Form, x: number, y: number, w: number, h: number) => data(await e.call("placement.place", { id, form, x, y, w, h }));
  const placements = async (c: number) => data(await e.call("canvas.get", { id: c })).placements.filter((p: any) => p.tile.kind !== "text").map(({ tile, ...p }: any) => ({ ...p, tile: tile.id }));
  const layout = async (c: number, form: Form) => Object.fromEntries((await placements(c)).map((p: any) => [p.id, p.places[form]]));
  const clear = async (c: number) => {
    const all = data(await e.call("canvas.get", { id: c })).placements;
    for (const form of FORMS) {
      const places = all.map((p: any) => p.places[form]) as Place[];
      places.forEach((p, i) => places.slice(i + 1).forEach((q) => assert.ok(!hit(p, q), `${form}: ${JSON.stringify(p)} and ${JSON.stringify(q)} overlap`)));
    }
  };
  return { ...e, canvas, tile, add, place, placements, layout, clear };
}

const at = (x: number, y: number, w: number, h: number) => ({ x, y, w, h });

test("a new canvas comes with its greeting top left, in the look clear; a new widget comes beside it on wide and under it elsewhere", async (t) => {
  const e = await withGrid(t);
  const c = data(await e.call("canvas.add", { name: "Ochtend" })).canvas.id as number;
  const [greeting] = data(await e.call("canvas.get", { id: c })).placements;
  assert.deepEqual([greeting.look, greeting.places, greeting.tile.kind, greeting.tile.task], ["clear", { wide: at(0, 0, 8, 3), medium: at(0, 0, 12, 3), narrow: at(0, 0, 8, 4) }, "text", null]);
  assert.deepEqual(greeting.tile.view, {
    type: "col", gap: "xs", children: [
      { type: "text", role: "display", key: "big", parts: [{ local: "greeting" }, { text: ", " }, { local: "name" }, { text: "." }] },
      { type: "text", role: "body", key: "small", parts: [{ local: "date" }, { text: " · " }, { local: "widgets" }] },
    ],
  }, "drawn as given: the client writes each local value");
  const figure = await e.add(c, await e.tile());
  assert.deepEqual(figure.places, { wide: at(8, 0, 4, 4), medium: at(0, 3, 6, 6), narrow: at(0, 4, 8, 8) });
  assert.deepEqual((await e.place(greeting.id, "wide", 0, 0, 4, 2)).layout.find((p: any) => p.id === greeting.id), { id: greeting.id, ...at(0, 0, 4, 2) });
  assert.deepEqual((await e.place(greeting.id, "wide", 0, 0, 2, 4)).layout.find((p: any) => p.id === greeting.id), { id: greeting.id, ...at(0, 0, 2, 4) }, "tall too");
  await e.clear(c);
});

test("a new widget comes at the first free spot of each form, square whatever it shows, from the top left", async (t) => {
  const e = await withGrid(t);
  const c = await e.canvas();
  const ids = [];
  for (const given of [FIGURE, FIGURE, FIGURE, PHOTO, FIGURE]) ids.push((await e.add(c, await e.tile(given))).id);
  const [f1, f2, f3, p1, f4] = ids;
  assert.deepEqual(await e.layout(c, "wide"), { [f1]: at(0, 0, 4, 4), [f2]: at(4, 0, 4, 4), [f3]: at(8, 0, 4, 4), [p1]: at(12, 0, 4, 4), [f4]: at(0, 4, 4, 4) });
  assert.deepEqual(await e.layout(c, "medium"), { [f1]: at(0, 0, 6, 6), [f2]: at(6, 0, 6, 6), [f3]: at(0, 6, 6, 6), [p1]: at(6, 6, 6, 6), [f4]: at(0, 12, 6, 6) });
  assert.deepEqual(await e.layout(c, "narrow"), { [f1]: at(0, 0, 8, 8), [f2]: at(0, 8, 8, 8), [f3]: at(0, 16, 8, 8), [p1]: at(0, 24, 8, 8), [f4]: at(0, 32, 8, 8) },
    "on a phone a square widget takes all of the width");
  await e.place(f2, "wide", 4, 0, 2, 2);
  const next = await e.add(c, await e.tile());
  assert.deepEqual(next.places.wide, at(4, 2, 4, 4), "the first spot a square fits, reading from the top left");
  await e.clear(c);
});

test("placing one widget pushes down what is in the way, and on from there; the rest stays, a gap may stay; the answer is the form's layout", async (t) => {
  const e = await withGrid(t);
  const c = await e.canvas();
  const [a, b, d, f] = [(await e.add(c, await e.tile())).id, (await e.add(c, await e.tile())).id, (await e.add(c, await e.tile())).id, (await e.add(c, await e.tile())).id];
  for (const [i, id] of [a, b, d, f].entries()) await e.place(id, "medium", 3 * i, 0, 3, 3);
  assert.deepEqual(await e.layout(c, "medium"), { [a]: at(0, 0, 3, 3), [b]: at(3, 0, 3, 3), [d]: at(6, 0, 3, 3), [f]: at(9, 0, 3, 3) });
  const wideBefore = await e.layout(c, "wide");
  const narrowBefore = await e.layout(c, "narrow");

  const dragged = await e.place(d, "medium", 0, 0, 3, 3);
  assert.deepEqual(dragged, { canvas: c, form: "medium", layout: [{ id: a, ...at(0, 3, 3, 3) }, { id: b, ...at(3, 0, 3, 3) }, { id: d, ...at(0, 0, 3, 3) }, { id: f, ...at(9, 0, 3, 3) }] });
  assert.deepEqual(await e.layout(c, "medium"), Object.fromEntries(dragged.layout.map(({ id, ...p }: any) => [id, p])), "the answer is the layout as kept");

  assert.deepEqual((await e.place(d, "medium", 0, 0, 6, 3)).layout, [{ id: a, ...at(0, 3, 3, 3) }, { id: b, ...at(3, 3, 3, 3) }, { id: d, ...at(0, 0, 6, 3) }, { id: f, ...at(9, 0, 3, 3) }]);

  assert.deepEqual((await e.place(f, "medium", 0, 20, 3, 3)).layout.find((p: any) => p.id === f), { id: f, ...at(0, 20, 3, 3) });
  assert.deepEqual((await e.place(a, "medium", 9, 0, 3, 3)).layout, [{ id: a, ...at(9, 0, 3, 3) }, { id: b, ...at(3, 3, 3, 3) }, { id: d, ...at(0, 0, 6, 3) }, { id: f, ...at(0, 20, 3, 3) }],
    "a left a gap under d, and b stays beside it");

  assert.deepEqual([await e.layout(c, "wide"), await e.layout(c, "narrow")], [wideBefore, narrowBefore], "the other forms keep their own");

  assert.deepEqual((await e.place(b, "wide", 2, 1, 2, 2)).layout.find((p: any) => p.id === b), { id: b, ...at(2, 1, 2, 2) });
  await e.clear(c);

  const before = await e.layout(c, "narrow");
  await e.place(a, "narrow", 0, 790, 8, 8);
  assert.deepEqual((await e.call("placement.place", { id: b, form: "narrow", x: 0, y: 785, w: 8, h: 8 })), { ok: false, error: { kind: "refused", code: "canvas no room", form: "narrow" } });
  assert.deepEqual((await e.layout(c, "narrow"))[b], before[b]);
});

test("a widget takes any size from one unit to four each way, in each form: another is refused in words, and nothing moves", async (t) => {
  const e = await withGrid(t);
  const c = await e.canvas();
  const figure = (await e.add(c, await e.tile())).id;
  const photo = (await e.add(c, await e.tile(PHOTO))).id;
  const before = await e.placements(c);
  const no = async (form: Form, w: number, h: number) => (await e.call("placement.place", { id: figure, form, x: 0, y: 0, w, h }));
  assert.deepEqual(await no("wide", 10, 4), { ok: false, error: { kind: "invalid", code: "tile invalid", detail: "A widget on wide is at most 8 columns wide: 4 units, or the form." } });
  assert.deepEqual(await no("wide", 4, 10), { ok: false, error: { kind: "invalid", code: "tile invalid", detail: "A widget on wide is at most 8 rows high: 4 units." } });
  assert.deepEqual(await no("medium", 6, 2), { ok: false, error: { kind: "invalid", code: "tile invalid", detail: "A widget on medium is at least 3 by 3: one unit." } });
  assert.equal((await no("narrow", 3, 8)).ok, false, "less than a unit on narrow");
  assert.deepEqual(await e.placements(c), before);
  assert.deepEqual((await e.place(figure, "wide", 0, 4, 2, 8)).layout.find((p: any) => p.id === figure), { id: figure, ...at(0, 4, 2, 8) });
  assert.deepEqual((await e.place(photo, "wide", 4, 0, 5, 3)).layout.find((p: any) => p.id === photo), { id: photo, ...at(4, 0, 5, 3) }, "a size between the named ones");
  assert.deepEqual((await e.place(photo, "narrow", 0, 0, 8, 16)).layout.find((p: any) => p.id === photo), { id: photo, ...at(0, 0, 8, 16) }, "four units high on narrow");
  const wrong = { wide: at(0, 9, 10, 4), medium: at(0, 9, 6, 6), narrow: at(0, 20, 8, 8) };
  assert.deepEqual(await e.call("placement.add", { tile: (await e.tile()), canvases: [c], places: wrong }), { ok: false, error: { kind: "invalid", code: "tile invalid", detail: "A widget on wide is at most 8 columns wide: 4 units, or the form. (wide)" } });
});

test("Tidy up: one form's widgets put together without gaps, in reading order, at their sizes, in one write; the other forms stay", async (t) => {
  const e = await withGrid(t);
  const c = await e.canvas();
  const [a, b, d] = [(await e.add(c, await e.tile())).id, (await e.add(c, await e.tile(PHOTO))).id, (await e.add(c, await e.tile())).id];
  await e.place(a, "wide", 12, 10, 4, 2);
  await e.place(d, "wide", 0, 30, 2, 2);
  const wideBefore = await e.layout(c, "wide");
  const others = [await e.layout(c, "medium"), await e.layout(c, "narrow")];
  const events = await e.events();
  const tidied = data(await e.call("canvas.tidy", { id: c, form: "wide" }));
  assert.deepEqual(tidied, { canvas: c, form: "wide", layout: [{ id: a, ...at(4, 0, 4, 2) }, { id: b, ...at(0, 0, 4, 4) }, { id: d, ...at(8, 0, 2, 2) }] });
  assert.deepEqual(await e.layout(c, "wide"), Object.fromEntries(tidied.layout.map(({ id, ...p }: any) => [id, p])), "the answer is the layout as kept");
  for (const [id, p] of Object.entries(await e.layout(c, "wide")) as Array<[string, Place]>) assert.deepEqual([p.w, p.h], [wideBefore[id].w, wideBefore[id].h], "sizes stay");
  assert.deepEqual([await e.layout(c, "medium"), await e.layout(c, "narrow")], others, "the other forms keep their own");
  await until(() => events.events.some((ev) => ev.type === "canvas changed"), "the event");
  assert.deepEqual(data(await e.call("canvas.tidy", { id: c, form: "wide" })).layout, tidied.layout, "tidy again: nothing to do");
  await e.clear(c);
  assert.deepEqual(await e.call("canvas.tidy", { id: 999, form: "wide" }), { ok: false, error: { kind: "not found", message: "There is no canvas 999." } });
});

test("adding to several canvases is all or none: one full canvas, and the widget comes on neither", async (t) => {
  const e = await withGrid(t);
  const open = await e.canvas();
  const full = await e.canvas("Vol");
  for (let i = 0; i < 40; i++) await e.add(full, await e.tile(PHOTO));
  const tile = await e.tile();
  assert.deepEqual(await e.call("placement.add", { tile, canvases: [open, full] }), { ok: false, error: { kind: "refused", code: "canvas full", max: 40 } });
  assert.deepEqual(await e.placements(open), []);
  const made = data(await e.call("placement.add", { tile, canvases: [open] })).placements;
  assert.deepEqual(made.map((p: any) => p.canvas), [open]);
});

test("a canvas cleared in one write, and undone: every widget back where it stood in all three forms", async (t) => {
  const e = await withGrid(t);
  const morning = await e.canvas();
  const work = await e.canvas("Werk");
  const shared = await e.tile();
  const mine = await e.tile(PHOTO);
  const third = await e.tile();
  await e.add(work, shared);
  for (const tl of [shared, mine, third]) await e.add(morning, tl, { look: tl === mine ? "quiet" : "standard" });
  const [p1, p2] = (await e.placements(morning)).map((p: any) => p.id);
  await e.place(p1, "wide", 0, 6, 4, 4);
  await e.place(p2, "narrow", 4, 12, 4, 8);
  const was = await e.placements(morning);
  const events = await e.events();

  assert.deepEqual(data(await e.call("canvas.clear", { id: morning })), { id: morning, tasksOff: [], thrownAway: [] }, "every tile stays");
  assert.deepEqual(await e.placements(morning), []);
  assert.deepEqual((await e.placements(work)).map((p: any) => p.tile), [shared], "the other canvas keeps its own");
  await until(() => events.events.some((ev) => ev.type === "canvas changed"), "the event");
  assert.deepEqual(events.events.filter((ev) => ev.type === "canvas changed").map((ev) => ev.data), [{ canvas: morning, removed: false }], "one write, one event");

  for (const p of was) await e.add(morning, p.tile, { places: p.places, look: p.look });
  const back = await e.placements(morning);
  assert.deepEqual(back.map((p: any) => [p.places, p.look]), was.map((p: any) => [p.places, p.look]));
  await e.clear(morning);
});

test("a single removal undone after something took its spot: it goes back, what stands there moves down, nothing is lost", async (t) => {
  const e = await withGrid(t);
  const c = await e.canvas();
  await e.add(c, await e.tile());
  const gone = await e.add(c, await e.tile());
  await e.add(c, await e.tile());
  data(await e.call("placement.remove", { id: gone.id }));
  const newcomer = await e.add(c, await e.tile());
  for (const form of ["wide", "medium"] as const) assert.deepEqual(newcomer.places[form], gone.places[form], `${form}: the first free spot is where it stood`);
  assert.equal(newcomer.places.narrow.y, gone.places.narrow.y + 8, "narrow: the gap closed, so it comes under the others");
  const back = await e.add(c, gone.tile, { places: gone.places });
  assert.deepEqual(back.places, gone.places);
  const now = await e.placements(c);
  assert.equal(now.length, 4);
  for (const form of FORMS) assert.equal(now.find((p: any) => p.id === newcomer.id).places[form].y >= gone.places[form].y + gone.places[form].h, true, `${form}: pushed down`);
  await e.clear(c);
});

test("taking a widget off closes its gap at once on a phone (narrow), the other forms keep theirs; undone, every widget stands where it stood in all three forms", async (t) => {
  const e = await withGrid(t);
  const c = await e.canvas();
  for (let i = 0; i < 3; i++) await e.add(c, await e.tile());
  const before = await e.placements(c);
  const [a, gone, d] = before;
  data(await e.call("placement.remove", { id: gone.id }));
  assert.deepEqual(await e.layout(c, "narrow"), { [a.id]: a.places.narrow, [d.id]: gone.places.narrow }, "what stood under it moved up");
  for (const form of ["wide", "medium"] as const) assert.deepEqual(await e.layout(c, form), { [a.id]: a.places[form], [d.id]: d.places[form] }, `${form}: the gap stays`);
  await e.add(c, gone.tile, { places: gone.places, look: gone.look });
  const byTile = (on: any[]) => on.map((p: any) => [p.tile, p.places]).sort(([a], [b]) => a - b);
  assert.deepEqual(byTile(await e.placements(c)), byTile(before));
  await e.clear(c);
});

test("two writes at once lose nothing: a place on wide and one on narrow; a widget added while another is placed", async (t) => {
  const e = await withGrid(t);
  const c = await e.canvas();
  const a = (await e.add(c, await e.tile())).id;
  const b = (await e.add(c, await e.tile())).id;
  await Promise.all([e.place(a, "wide", 0, 5, 4, 4), e.place(b, "narrow", 0, 0, 8, 4)]);
  assert.deepEqual([(await e.layout(c, "wide"))[a], (await e.layout(c, "narrow"))[b]], [at(0, 5, 4, 4), at(0, 0, 8, 4)]);

  const tiles = [await e.tile(), await e.tile(), await e.tile()];
  await Promise.all([
    e.place(a, "medium", 0, 0, 6, 6),
    ...tiles.map((tl) => e.add(c, tl)),
    e.place(b, "wide", 8, 0, 4, 4),
  ]);
  assert.equal((await e.placements(c)).length, 5);
  await e.clear(c);
});
