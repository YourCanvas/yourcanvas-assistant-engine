import assert from "node:assert/strict";
import { test } from "node:test";
import { WAIT_LOOK_MS } from "../src/actions.ts";
import { until } from "./support/engine.ts";
import { AGENT_TASK, withAgentTask } from "./support/agent-task.ts";
import { bareCanvas, data, FIGURE, MAIL_TASK, PHOTO, refused, removing, ROWS, withCanvas } from "./support/canvas.ts";
import { list, object } from "./support/steps.ts";
import { MAIL, read } from "./support/task.ts";
import { UNITS } from "@yourcanvas/protocol/widget/tiles";

test("canvases: made, listed in their order, renamed, moved, restyled and removed, one command each", async (t) => {
  const e = await withCanvas(t);
  const morning = await e.canvas();
  assert.deepEqual(morning, { id: 1, name: "Ochtend", wall: { photo: "lake-mcdonald" }, purpose: null, text: "#ffffff", position: 0, changedAt: e.clock.now() });
  const work = await e.canvas("Werk", { wall: { colour: "#1f2c44" }, text: "#f4f1ea" });
  const day = await e.canvas("Mijn dag");
  assert.deepEqual(data(await e.call("canvas.list")).canvases.map((c: any) => [c.id, c.name, c.position]), [[1, "Ochtend", 0], [2, "Werk", 1], [3, "Mijn dag", 2]]);

  assert.equal(data(await e.call("canvas.rename", { id: work.id, name: "Kantoor" })).canvas.name, "Kantoor");
  assert.equal(data(await e.call("canvas.move", { id: day.id, position: 0 })).canvas.position, 0);
  assert.deepEqual(data(await e.call("canvas.list")).canvases.map((c: any) => c.name), ["Mijn dag", "Ochtend", "Kantoor"]);
  assert.equal(data(await e.call("canvas.move", { id: day.id, position: 9 })).canvas.position, 2, "past the end is the last place");
  const styled = data(await e.call("canvas.style", { id: morning.id, wall: { photo: "misty-forest" } })).canvas;
  assert.deepEqual([styled.wall, styled.text], [{ photo: "misty-forest" }, "#ffffff"], "what is not given stays");
  assert.equal(data(await e.call("canvas.style", { id: morning.id, text: "#14151a" })).canvas.text, "#14151a");

  assert.deepEqual(data(await e.call("canvas.remove", { id: work.id })), { id: work.id, tasksOff: [], thrownAway: [] });
  assert.deepEqual(data(await e.call("canvas.list")).canvases.map((c: any) => [c.name, c.position]), [["Ochtend", 0], ["Mijn dag", 1]]);
  assert.deepEqual(refused(await e.call("canvas.get", { id: work.id })), { kind: "not found", message: `There is no canvas ${work.id}.` });
  await e.restart();
  assert.deepEqual(data(await e.call("canvas.list")).canvases.map((c: any) => c.name), ["Ochtend", "Mijn dag"], "kept across a restart");
});

test("a canvas's wall is a photo that comes with the app or a colour; names and colours are checked", async (t) => {
  const e = await withCanvas(t);
  assert.deepEqual(refused(await e.call("canvas.add", { name: "Ochtend", wall: { photo: "my-cat" } })), {
    kind: "invalid", code: "wall invalid", detail: "wall.photo",
  });
  assert.equal(refused(await e.call("canvas.add", { name: "Ochtend", wall: { own: "a1b2" } })).kind, "bad request", "an own photo comes later");
  assert.equal(refused(await e.call("canvas.add", { name: "Ochtend", wall: { colour: "red" } })).kind, "invalid");
  assert.equal(refused(await e.call("canvas.add", { name: "Ochtend", text: "#FFF" })).kind, "bad request");
  assert.equal(refused(await e.call("canvas.add", { name: " Ochtend" })).kind, "bad request");
  assert.equal(refused(await e.call("canvas.add", { name: "x".repeat(61) })).kind, "bad request");
  const c = await e.canvas();
  assert.equal(refused(await e.call("canvas.style", { id: c.id })).kind, "bad request", "a restyle changes something");
  assert.deepEqual(data(await e.call("canvas.list")).canvases.length, 1);
});

test("the limits: 20 canvases, 40 tiles a canvas, a tile once per canvas, a place inside its form's columns and the rows", async (t) => {
  const e = await withCanvas(t);
  for (let i = 1; i <= 20; i++) await e.canvas(`Canvas ${i}`);
  assert.deepEqual(refused(await e.call("canvas.add", { name: "One more" })), { kind: "refused", code: "canvases at most", max: 20 });

  const photo = await e.tile(PHOTO);
  const p = await e.place(1, photo.id);
  assert.equal(p.look, "standard");
  assert.deepEqual(refused(await e.call("placement.add", { tile: photo.id, canvases: [1] })), { kind: "refused", code: "tile on canvas already" });
  assert.deepEqual(refused(await e.call("placement.add", { tile: photo.id, canvases: [2, 2] })), { kind: "refused", code: "canvas name twice" });
  assert.equal(refused(await e.call("placement.add", { tile: photo.id, canvases: [] })).kind, "bad request", "a tile on no canvas is tile.add's");
  const at = (form: string, x: number, y: number, w: number, h: number) => e.call("placement.place", { id: p.id, form, x, y, w, h });
  assert.deepEqual(refused(await at("wide", 14, 0, 4, 4)), { kind: "invalid", code: "tile invalid", detail: "A widget stands inside the 16 columns of wide: x + w is at most 16." });
  assert.deepEqual(refused(await at("medium", 10, 0, 6, 6)), { kind: "invalid", code: "tile invalid", detail: "A widget stands inside the 12 columns of medium: x + w is at most 12." });
  assert.deepEqual(refused(await at("narrow", 2, 0, 8, 8)), { kind: "invalid", code: "tile invalid", detail: "A widget stands inside the 8 columns of narrow: x + w is at most 8." });
  assert.deepEqual(refused(await at("wide", 0, 797, 4, 4)), { kind: "invalid", code: "tile invalid", detail: "A widget stands inside the 800 rows: y + h is at most 800." });
  assert.deepEqual(refused(await at("wide", 0, 6, 10, 4)), { kind: "invalid", code: "tile invalid", detail: "A widget on wide is at most 8 columns wide: 4 units, or the form." });
  assert.equal(refused(await at("wide", 0, 0, 1, 3)).kind, "bad request", "at least 2 by 2");
  assert.equal(refused(await at("wide", 0, 0, 4, 17)).kind, "bad request", "at most 16 rows high");
  assert.equal(refused(await at("phone", 0, 0, 4, 3)).kind, "bad request", "one of the three forms");
  data(await at("narrow", 0, 792, 8, 8));
  for (let i = 0; i < 39; i++) await e.place(1, (await e.tile(PHOTO)).id);
  const extra = await e.tile(PHOTO);
  assert.deepEqual(refused(await e.call("placement.add", { tile: extra.id, canvases: [1] })), { kind: "refused", code: "canvas full", max: 40 });
});

test("200 tiles at most, those in the Library on no canvas counted: the refusal points to the Library", async (t) => {
  const e = await withCanvas(t);
  const c = await e.canvas();
  const ids: number[] = [];
  for (let i = 0; i < 200; i++) {
    const tl = await e.tile(PHOTO);
    ids.push(tl.id);
    if (i < 10) await e.place(c.id, tl.id);
  }
  const full = { kind: "refused", code: "tiles at most", max: 200 };
  assert.deepEqual(refused(await e.call("tile.add", { tile: PHOTO })), full);
  data(await e.call("canvas.clear", { id: c.id }));
  assert.deepEqual(refused(await e.call("tile.add", { tile: PHOTO })), full, "taken from their canvas, they still count");
  data(await e.call("tile.remove", { id: ids[0] }));
  data(await e.call("tile.add", { tile: PHOTO }));
  const late = data(await e.call("canvas.add", { name: "Laat" })).canvas;
  assert.deepEqual(data(await e.call("canvas.get", { id: late.id })).placements, []);
});

test("a tile edited to another view keeps its places on every canvas: every size fits every view", async (t) => {
  const e = await withCanvas(t);
  const morning = await e.canvas();
  const figure = await e.tile();
  const other = await e.tile();
  const [here] = data(await e.call("placement.add", { tile: figure.id, canvases: [morning.id] })).placements;
  data(await e.call("placement.add", { tile: other.id, canvases: [morning.id] }));
  data(await e.call("placement.place", { id: here.id, form: "wide", x: 14, y: 0, w: 2, h: 2 }));
  const before = data(await e.call("canvas.get", { id: morning.id })).placements.map((p: any) => [p.id, p.places]);
  data(await e.call("tile.edit", { id: figure.id, tile: ROWS }));
  const after = data(await e.call("canvas.get", { id: morning.id }));
  assert.deepEqual(after.placements.map((p: any) => [p.id, p.places]), before, "nothing moved, in any form");
  assert.equal(after.placements.find((p: any) => p.id === here.id).tile.view.type, "repeat");
});

test("placements: a tile on several canvases, its places and look its own on each", async (t) => {
  const e = await withCanvas(t);
  const morning = await e.canvas();
  const work = await e.canvas("Werk");
  const figure = await e.tile();
  assert.deepEqual(figure, { id: figure.id, ...FIGURE });
  const [here, there] = data(await e.call("placement.add", { tile: figure.id, canvases: [morning.id, work.id], look: "bold" })).placements;
  const first = { wide: { x: 0, y: 0, w: 4, h: 4 }, medium: { x: 0, y: 0, w: 6, h: 6 }, narrow: { x: 0, y: 0, w: 8, h: 8 } };
  assert.deepEqual(here, { id: here.id, canvas: morning.id, tile: figure.id, look: "bold", places: first }, "square, at the first free spot of each form, top left on a canvas without its greeting");
  assert.deepEqual(there, { ...here, id: there.id, canvas: work.id });
  assert.notEqual(here.id, there.id);
  assert.deepEqual(data(await e.call("placement.place", { id: here.id, form: "wide", x: 2, y: 6, w: 4, h: 4 })), { canvas: morning.id, form: "wide", layout: [{ id: here.id, x: 2, y: 6, w: 4, h: 4 }] });
  assert.equal(data(await e.call("placement.style", { id: here.id, look: "quiet" })).placement.look, "quiet");
  const got = data(await e.call("canvas.get", { id: work.id }));
  assert.deepEqual([got.placements.length, got.placements[0].places, got.placements[0].look], [1, first, "bold"], "the other canvas keeps its own");
  assert.deepEqual(data(await e.call("canvas.get", { id: morning.id })).placements[0].places, { ...first, wide: { x: 2, y: 6, w: 4, h: 4 } }, "the other forms keep theirs");
  assert.deepEqual(data(await e.call("tile.list")).tiles, [{ ...figure, origin: null, canvases: [morning.id, work.id] }]);
  assert.equal(refused(await e.call("placement.style", { id: there.id, look: "Bold!" })).kind, "bad request");
  assert.deepEqual(refused(await e.call("placement.place", { id: 99, form: "wide", x: 0, y: 0, w: 4, h: 3 })), { kind: "not found", message: "There is no placement 99." });
  assert.deepEqual(refused(await e.call("placement.add", { tile: figure.id, canvases: [99] })), { kind: "not found", message: "There is no canvas 99." });
  assert.deepEqual(refused(await e.call("placement.add", { tile: 99, canvases: [morning.id] })), { kind: "not found", message: "There is no tile 99." });
});

test("a view that does not fit itself, its task or the steps' output is refused in words", async (t) => {
  const e = await withCanvas(t);
  const no = async (tile: object) => {
    const error = refused(await e.call("tile.add", { tile }));
    assert.equal(error.kind, error.code === "no such task" ? "not found" : "invalid", String(error.code));
    return error.code === "tile invalid" ? error.detail : error.code;
  };
  const value = (v: unknown) => ({ task: "mail", view: { type: "text", role: "figure", value: v } });
  assert.equal(refused(await e.call("tile.add", { tile: { task: "mail", shape: "figure", mapping: { value: { $from: "count", path: "unread", as: "number" } } } })).kind, "bad request", "a tile of format 4 has no view");
  assert.match(await no({ task: "mail", view: { type: "chart" } }), /^view is a block of type "chart", which there is not: "type" is one of "col", "row", /);
  assert.equal(await no({ task: null, view: { type: "image", photo: "my-cat" } }), 'view.photo is one of "lake-mcdonald", "sea-of-cloud", "city-blue-hour", "misty-forest", "valley-cloud", "denali".');
  assert.equal(await no(value({ $item: "id", as: "text" })), 'view.value takes "$item", which holds only inside a list\'s item (a repeat\'s, a timeline\'s, a table\'s, a chart\'s): { "$from": "<step id>", "path": "<dotted path>" } or { "$result": "<dotted path>" }.');
  assert.equal(await no({ ...FIGURE, free: "<h1>Hi</h1>" }), "A tile is data only, never HTML: its view is a tree of building blocks.");
  assert.equal(await no({ ...FIGURE, source: { name: "Gmail · sign in again" } }), "A tile has no \"source\": the line with its source comes from the engine, from the task's accounts.");
  assert.equal(await no(value({ $from: "total", path: "unread", as: "number" })), 'view.value takes the step "total", which the task "mail" has not.');
  assert.equal(await no(value({ $from: "count", path: "read", as: "number" })), 'view.value takes "read" of the step "count", which Count unread mail on test mailbox does not give.');
  assert.equal(await no(value({ $from: "count", path: "newest", as: "number" })), "view.value is a number, and the data gives it as string.");
  assert.equal(await no({ ...ROWS, view: { ...ROWS.view, items: { $from: "count", path: "unread" } } }), "view.items is where a list is, and the data gives integer or number there.");
  assert.equal(await no({ ...ROWS, view: { ...ROWS.view, item: { type: "text", value: { $item: "body", as: "text" } } } }), 'view.item.value takes "body" of each item, which the list does not give.');
  assert.equal(await no({ ...FIGURE, task: "evening" }), "no such task");
  assert.equal(await no({ ...FIGURE, task: null }), "A tile without a task shows only fixed words and local values: give it its task to show the task's result.");
  assert.deepEqual(data(await e.call("tile.list")).tiles, [], "nothing was kept");

  e.connectionEngine.operations.length = 0;
  assert.equal((await e.tile(value({ $from: "count", path: "read", as: "number" }))).id, 1);
});

test("a tile is drawn from its task's latest result: its view resolved, values as they are, how old, the source line from the engine", async (t) => {
  const e = await withCanvas(t);
  const c = await e.canvas();
  const HEADLINE = { task: "mail", view: { type: "col", gap: "xs", children: [{ type: "text", role: "head", value: { $from: "count", path: "balance", as: "amount", currency: "EUR" } }, { type: "text", role: "meta", value: { $from: "count", path: "newest", as: "time" } }] } };
  await e.place(c.id, (await e.tile()).id);
  await e.place(c.id, (await e.tile(ROWS)).id);
  await e.place(c.id, (await e.tile(HEADLINE)).id);
  await e.place(c.id, (await e.tile({ task: null, view: { type: "col", gap: "sm", children: [{ type: "image", photo: "misty-forest", fit: "fill", grow: true }, { type: "text", role: "meta", value: "Rondje Grunewald" }] } })).id);

  const source = [{ account: MAIL, source: "webmail", name: "test mailbox" }];
  data(await e.call("task.run", { name: "mail" }));
  const [figure, rows, headline, photo] = await e.drawn(c.id);
  assert.deepEqual(figure, {
    id: figure.id, task: "mail",
    view: { type: "col", gap: "sm", children: [
      { type: "text", role: "figure", key: "value", parts: [{ value: { as: "number", value: 3 } }] },
      { type: "text", role: "meta", key: "label", parts: [{ text: "mails die ertoe doen" }], lines: 2 },
    ] },
    hasDetail: false,
    at: e.clock.now(), run: 2, problem: null, running: false, approval: null, last: { run: 2, at: e.clock.now(), outcome: { kind: "done" }, ok: true }, waiting: null, paused: null, source,
  });
  const cells = (item: any) => item.block.children.map((c: any) => c.parts[0].value);
  assert.deepEqual(rows.view.items[0].block, { type: "row", gap: "sm", children: [
    { type: "text", role: "title", key: "lead", parts: [{ value: { as: "text", value: "bank@example.org" } }] },
    { type: "text", role: "title", key: "text", grow: true, lines: 2, parts: [{ value: { as: "text", value: "SUBJECT-bank" } }] },
  ] });
  assert.deepEqual([rows.view.items.map(cells), rows.view.total, rows.hasDetail], [[
    [{ as: "text", value: "bank@example.org" }, { as: "text", value: "SUBJECT-bank" }],
    [{ as: "text", value: "oma@example.org" }, { as: "text", value: "SUBJECT-oma" }],
  ], 3, true], "two items, as its limit says, of the three there are; opened, a list shows them all");
  assert.deepEqual(headline.view.children.map((c: any) => c.parts), [[{ value: { as: "amount", value: 18420.5, currency: "EUR" } }], [{ value: { as: "time", value: "2026-11-22T07:40:00.000Z" } }]], "never formatted");
  assert.deepEqual([photo.view, photo.problem], [
    { type: "col", gap: "sm", children: [{ type: "image", photo: "misty-forest", fit: "fill", grow: true }, { type: "text", role: "meta", parts: [{ text: "Rondje Grunewald" }] }] },
    { kind: "never ran", outcome: null },
  ]);

  e.connectionEngine.answerRead = (call) => ({ outcome: "verified", output: call.operation === "inbox.count" ? { unread: "3", newest: { at: 1 }, balance: 1 } : { items: [{ from: "<b>x</b>", subject: "y".repeat(1500) }] } });
  data(await e.call("task.run", { name: "mail" }));
  const [f2, r2, h2] = await e.drawn(c.id);
  assert.deepEqual(f2.view.children[0].parts, [{ value: null }]);
  assert.deepEqual(h2.view.children[1].parts, [{ value: null }]);
  assert.deepEqual([r2.view.items.map(cells), r2.view.total], [[[{ as: "text", value: "<b>x</b>" }, { as: "text", value: "y".repeat(1000) }]], 1]);

  e.connectionEngine.down = true;
  await e.connectionEngine.restart();
  assert.deepEqual((await e.drawn(c.id))[0].source, [{ account: MAIL, source: "webmail", name: null }]);
});

test("the charts: a spark's points and the bars come with their values, scaled by the client; a ring is a meter out of 100 without a max", async (t) => {
  const e = await withCanvas(t);
  const ce = e.connectionEngine;
  ce.operations.push({ ...read("webmail", "mail.days", [MAIL]), title: "Mail per day", output: object({ days: list({ day: { type: "string" }, mails: { type: "integer" } }) }) });
  const answer = ce.answerRead;
  ce.answerRead = (call) => (call.operation === "mail.days" ? { outcome: "verified", output: { days: [{ day: "2026-11-20", mails: 4 }, { day: "2026-11-21", mails: 9 }, { day: "2026-11-22", mails: 2 }] } } : answer(call));
  assert.equal((await e.save({ name: "days", kind: "fixed run", accounts: [MAIL], when: "by hand", what: { steps: [{ id: "days", account: MAIL, operation: "mail.days" }] } })).ok, true);
  const c = await e.canvas();
  const days = { $from: "days", path: "days" };
  await e.place(c.id, (await e.tile({ task: "days", view: { type: "col", gap: "sm", children: [
    { type: "text", role: "figure", value: { ...days, last: "mails", as: "number" }, key: "value" },
    { type: "spark", items: days, value: { $item: "mails", as: "number" }, grow: true },
  ] } })).id);
  await e.place(c.id, (await e.tile({ task: "days", view: { type: "bars", items: days, value: { $item: "mails", as: "number" }, label: { $item: "day", as: "time" }, labels: true, tone: { hi: { field: "mails", above: 5 } } } })).id);
  await e.place(c.id, (await e.tile({ task: "mail", view: { type: "meter", style: "ring", value: { $from: "count", path: "unread", as: "number" }, key: "value" } })).id);
  const [trend, bars, ring] = (await e.drawn(c.id)).map((tile: any) => tile.view);
  assert.deepEqual([trend.children[0].parts, trend.children[1]], [[{ value: { as: "number", value: 2 } }], { type: "spark", grow: true, points: [4, 9, 2].map((value) => ({ as: "number", value })) }], "its value the last point's");
  assert.deepEqual([bars.bars[1], bars.bars.map((b: any) => b.tone), bars.labels], [{ value: { as: "number", value: 9 }, label: { as: "time", value: "2026-11-21" }, tone: "hi" }, [null, "hi", null], true]);
  assert.deepEqual(ring, { type: "meter", key: "value", style: "ring", value: { as: "number", value: 3 }, max: { as: "number", value: 100 } });
  assert.equal(refused(await e.call("tile.add", { tile: { task: "days", view: { type: "spark", items: days, value: { $item: "day", as: "number" } } } })).detail,
    "view.value is a number, and the data gives it as string.");
});

test("a number may have a unit, by ECMA-402's name: drawn with it, never formatted; refused on another kind or an unknown unit", async (t) => {
  const e = await withCanvas(t);
  const c = await e.canvas();
  const value = (v: object) => ({ task: "mail", view: { type: "text", role: "figure", value: v } });
  const no = async (tile: object) => {
    const error = refused(await e.call("tile.add", { tile }));
    assert.equal(error.code, "tile invalid");
    return error.detail;
  };
  assert.equal(await no(value({ $from: "count", path: "balance", as: "amount", currency: "EUR", unit: "percent" })), 'view.value has "unit", which only a number has.');
  assert.match(await no(value({ $from: "count", path: "unread", as: "number", unit: "°C" })), /^view\.value is a number whose "unit" is one of "celsius", "fahrenheit", "percent", /);
  await e.place(c.id, (await e.tile(value({ $from: "count", path: "unread", as: "number", unit: "celsius" }))).id);
  data(await e.call("task.run", { name: "mail" }));
  assert.deepEqual((await e.drawn(c.id))[0].view.parts, [{ value: { as: "number", value: 3, unit: "celsius" } }]);
});

test("every unit is one Intl.NumberFormat takes, so a client can write it", () => {
  for (const unit of UNITS) assert.doesNotThrow(() => new Intl.NumberFormat("nl", { style: "unit", unit }).format(1), unit);
});

test("a value counts a list's items, all of them or those that meet a condition or where a field is true; checked as any view", async (t) => {
  const e = await withCanvas(t);
  const counting = (count: unknown) => ({ task: "mail", view: { type: "col", gap: "sm", children: [{ type: "text", role: "figure", value: { count } }, { type: "text", role: "meta", value: "nieuwe mail" }] } });
  const no = async (tile: object) => {
    const error = refused(await e.call("tile.add", { tile }));
    assert.equal(error.code, "tile invalid");
    return error.detail;
  };
  const INBOX = { $from: "inbox", path: "items" };
  assert.equal(await no(counting({ ...INBOX, where: { field: "colour" } })), 'view.children[0].value.count.where tests "colour", which the items do not have.');
  assert.equal(await no(counting({ $from: "count", path: "unread" })), "view.children[0].value.count is where a list is, and the data gives integer or number there.");
  assert.equal(await no(counting({ $from: "total", path: "items" })), 'view.children[0].value.count takes the step "total", which the task "mail" has not.');
  assert.equal(await no({ task: "mail", view: { type: "text", value: { count: INBOX, as: "number" } } }), 'view.value is a count, always a number: { "count": { <where the list is>, "where"? } }, nothing beside it.');

  const c = await e.canvas();
  for (const count of [INBOX, { ...INBOX, where: { field: "unread" } }, { ...INBOX, where: { field: "from", equals: "oma@example.org" } }, { ...INBOX, where: { field: "from", contains: "bank" } }, { $result: "json.steps.inbox.items", where: { field: "unread", equals: false } }]) {
    await e.place(c.id, (await e.tile(counting(count))).id);
  }
  const figures = async () => (await e.drawn(c.id)).map((tile: any) => tile.view.children[0].parts[0].value);
  assert.deepEqual(await figures(), [3, 2, 1, 1, 1].map((value) => ({ as: "number", value })), "the inbox's three, two unread, one from oma, one from the bank, one read");
  e.connectionEngine.answerRead = (call) => ({ outcome: "verified", output: call.operation === "inbox.count" ? { unread: 0 } : { items: [] } });
  data(await e.call("task.run", { name: "mail" }));
  assert.deepEqual(await figures(), [0, 0, 0, 0, 0].map((value) => ({ as: "number", value })), "an empty list counts as 0");
  e.connectionEngine.answerRead = () => ({ outcome: "verified", output: { items: "none" } });
  data(await e.call("task.run", { name: "mail" }));
  assert.deepEqual(await figures(), [null, null, null, null, null], "what is not a list has no number");
});

test("what is wrong comes from the task's last run: sign in again, the site changed, did not finish, and the last good result stays", async (t) => {
  const e = await withCanvas(t);
  const c = await e.canvas();
  await e.place(c.id, (await e.tile()).id);
  data(await e.call("task.run", { name: "mail" }));
  const good = (await e.drawn(c.id))[0];
  const ce = e.connectionEngine;
  const cases: Array<[object, string]> = [
    [{ outcome: "failed", reason: "signed-out" }, "sign in again"],
    [{ outcome: "failed", reason: "other-account" }, "sign in again"],
    [{ outcome: "failed", reason: "challenge" }, "sign in again"],
    [{ outcome: "failed", reason: "missing-value" }, "the site changed"],
    [{ outcome: "failed", reason: "incomplete" }, "did not finish"],
    [{ outcome: "failed", reason: "unreachable" }, "did not finish"],
    [{ outcome: "failed", reason: "rate-limited" }, "did not finish"],
    [{ outcome: "failed", reason: "service-error" }, "did not finish"],
  ];
  for (const [answer, kind] of cases) {
    ce.answerRead = () => answer as any;
    e.clock.advance(60_000);
    data(await e.call("task.run", { name: "mail" }));
    const tile = (await e.drawn(c.id))[0];
    assert.equal(tile.problem.kind, kind, JSON.stringify(answer));
    assert.match(JSON.stringify(tile.problem.outcome), /test mailbox|inbox\.count/);
    assert.deepEqual([tile.view, tile.at, tile.run], [good.view, good.at, good.run], "the last good result stays");
  }
  ce.refuseSessions = true;
  data(await e.call("task.run", { name: "mail" }));
  const stopped = (await e.drawn(c.id))[0].problem;
  assert.equal(stopped.kind, "did not finish", stopped.outcome);
});

test("a tile whose task waits for the person's approval says so while its fixed run waits, its ask strip drawn; denied, the run did not finish and the strip is left out", async (t) => {
  const e = await withCanvas(t);
  const ce = e.connectionEngine;
  ce.operations.push({ ...read("webmail", "mail.send", []), effect: "action", title: "Send a mail", input: object({ to: { type: "string" } }, ["to"]), output: object({ id: { type: "string" } }) });
  assert.equal((await e.save({ name: "send", kind: "fixed run", accounts: [MAIL], when: "by hand", what: { steps: [{ id: "send", account: MAIL, operation: "mail.send", input: { to: "oma@example.org" } }] } })).ok, true);
  const c = await e.canvas();
  const tile = (await e.tile({ task: "send", view: { type: "col", gap: "md", children: [{ type: "text", role: "head", value: { $from: "send", path: "id", as: "text" } }, { type: "ask", value: "Mail aan oma" }] } })).id;
  assert.equal(data(await e.call("placement.add", { tile, canvases: [c.id] })).taskOn, "send");
  await until(() => ce.actions.length === 1, "the action");
  await until(async () => (await e.drawn(c.id))[0].running, "the run in the log");
  const waiting = (await e.drawn(c.id))[0];
  assert.deepEqual([waiting.problem, waiting.view.children], [{ kind: "waits for your approval", outcome: null }, [{ type: "text", role: "head", parts: [{ value: null }] }, { type: "ask", parts: [{ text: "Mail aan oma" }] }]]);
  ce.actions[0].status = "denied";
  await until(async () => {
    e.clock.advance(WAIT_LOOK_MS);
    return !(await e.drawn(c.id))[0].running;
  }, "the run to see the denial");
  const denied = (await e.drawn(c.id))[0];
  assert.equal(denied.problem.kind, "did not finish", "denied: the run stopped");
  assert.deepEqual(denied.view.children.map((b: any) => b.type), ["text"], "no approval waits: no strip");
});

test("the last placement: the tile stays, in the Library, and its task is switched off unless another tile on a canvas shows it; the task stays", async (t) => {
  const e = await withCanvas(t);
  const morning = await e.canvas();
  const work = await e.canvas("Werk");
  assert.equal(data(await e.call("task.edit", { task: { ...MAIL_TASK, when: { rrule: "FREQ=HOURLY", timeZone: "Europe/Amsterdam" } } })).name, "mail");
  const figure = await e.tile();
  const rows = await e.tile(ROWS);
  const a = await e.place(morning.id, figure.id);
  const b = await e.place(work.id, figure.id);
  const r = await e.place(work.id, rows.id);

  assert.deepEqual(data(await e.call("placement.remove", { id: a.id })), { id: a.id, taskOff: null, thrownAway: false }, "it still stands on Werk");
  assert.deepEqual(await removing(e.call, "placement.remove", b.id), { id: b.id, taskOff: null, thrownAway: false }, "the rows still show the task");
  assert.deepEqual(data(await e.call("tile.list")).tiles.map((tl: any) => [tl.id, tl.canvases]), [[figure.id, []], [rows.id, [work.id]]], "on no canvas, and still there");
  assert.equal(data(await e.call("task.get", { name: "mail" })).task.on, true);

  assert.deepEqual(await removing(e.call, "placement.remove", r.id), { id: r.id, taskOff: "mail", thrownAway: false });
  const mail = data(await e.call("task.get", { name: "mail" }));
  assert.deepEqual([mail.task.on, mail.next], [false, null], "off, and still there");
  assert.deepEqual(data(await e.call("tile.list")).tiles.map((tl: any) => [tl.id, tl.canvases]), [[figure.id, []], [rows.id, []]]);
  assert.equal(data(await e.call("run.list", {})).runs.length, 1, "the read at its first placing, and no run touched since");
});

test("a canvas removed or cleared sends its tiles to the Library: every one of them stays, on no canvas", async (t) => {
  const e = await withCanvas(t);
  const work = await e.canvas("Werk");
  const home = await e.canvas("Thuis");
  const tiles = [await e.tile(), await e.tile(ROWS), await e.tile(PHOTO)];
  for (const tl of tiles) await e.place(work.id, tl.id);
  await e.place(home.id, tiles[2].id);
  assert.deepEqual(await removing(e.call, "canvas.remove", work.id), { id: work.id, tasksOff: ["mail"], thrownAway: [] });
  assert.deepEqual(data(await e.call("tile.list")).tiles.map((tl: any) => [tl.id, tl.canvases]), [[tiles[0].id, []], [tiles[1].id, []], [tiles[2].id, [home.id]]]);
  assert.deepEqual(data(await e.call("canvas.clear", { id: home.id })), { id: home.id, tasksOff: [], thrownAway: [] }, "a photo has no task");
  assert.deepEqual(data(await e.call("tile.list")).tiles.map((tl: any) => tl.canvases), [[], [], []]);
});

test("a task that tiles show cannot be removed: its widgets are thrown away in the Library, which removes it with them", async (t) => {
  const e = await withCanvas(t);
  const c = await e.canvas();
  const figure = await e.tile();
  await e.place(c.id, figure.id);
  const loose = await e.tile(ROWS);
  assert.deepEqual(refused(await e.call("task.remove", { name: "mail" })), {
    kind: "refused", code: "task shown by tiles", task: "mail", tiles: 2,
  });
  assert.deepEqual(data(await e.call("tile.remove", { id: figure.id })), { id: figure.id, canvases: [c.id], taskOff: "mail", taskRemoved: null }, "the rows still show it, on no canvas");
  assert.equal(data(await e.call("task.get", { name: "mail" })).task.on, false);
  assert.deepEqual(data(await e.call("tile.remove", { id: loose.id })), { id: loose.id, canvases: [], taskOff: null, taskRemoved: "mail" }, "its last tile");
  assert.equal(refused(await e.call("task.get", { name: "mail" })).kind, "not found");
  assert.deepEqual(data(await e.call("tile.list")).tiles, []);
  assert.deepEqual(data(await e.call("tile.remove", { id: (await e.tile(PHOTO)).id })).taskRemoved, null, "a tile with no task");
});

test("task.edit is refused when it takes from a tile that shows the task what its view takes; other edits pass", async (t) => {
  const e = await withCanvas(t);
  const figure = await e.tile({ ...FIGURE, label: "Inbox" });
  const rows = await e.tile(ROWS);
  const edit = (steps: object[]) => e.call("task.edit", { task: { ...MAIL_TASK, what: { steps } } });
  const [count, inbox] = MAIL_TASK.what.steps;
  assert.deepEqual(refused(await edit([{ ...count, id: "tally" }, inbox])), { kind: "invalid", code: "widget would not fit", tile: figure.id, widget: "Inbox" });
  assert.deepEqual(refused(await edit([count])), { kind: "invalid", code: "widget would not fit", tile: rows.id }, "a widget with no title by its number");
  assert.ok(e.operatorLog.includes(`task.edit of "mail" refused: widget ${figure.id}: view.children[0].value takes the step "count", which the task "mail" has not.`), e.operatorLog.join("\n"));
  assert.ok(e.operatorLog.includes(`task.edit of "mail" refused: widget ${rows.id}: view.items takes the step "inbox", which the task "mail" has not.`));
  assert.deepEqual(data(await e.call("task.get", { name: "mail" })).task.what.steps.map((s: { id: string }) => s.id), ["count", "inbox"], "the task is as it was");
  assert.equal(data(await edit([count, inbox, { id: "more", account: count.account, operation: "inbox.list" }])).name, "mail", "a step added takes nothing a tile shows");
  const counting = e.connectionEngine.operations.find((o) => (o as { id: string }).id === "inbox.count") as { output: object };
  counting.output = object({ newest: { type: "string" } });
  assert.equal(data(await e.call("task.edit", { task: { ...MAIL_TASK, when: { rrule: "FREQ=HOURLY", timeZone: "Europe/Amsterdam" } } })).name, "mail");
});

test("throwing a tile away takes its task along as task.remove does: its result, notes and check go, its runs stay in the log; refused while it runs", async (t) => {
  const e = await withCanvas(t);
  const c = await e.canvas();
  const figure = await e.tile();
  await e.place(c.id, figure.id);
  assert.equal(data(await e.call("result.get", { task: "mail" })).run, 1, "read at placing");

  const ce = e.connectionEngine;
  const answer = ce.answerRead;
  let go: (() => void) | undefined;
  ce.answerRead = (call) => new Promise((resolve) => (go = () => resolve(answer(call) as any)));
  const running = e.call("task.run", { name: "mail" });
  await until(() => go !== undefined, "the run's read");
  assert.deepEqual(refused(await e.call("tile.remove", { id: figure.id })), { kind: "refused", code: "task running", task: "mail" });
  ce.answerRead = answer;
  go!();
  assert.equal(data(await running).ok, true);

  assert.deepEqual(data(await e.call("tile.remove", { id: figure.id })), { id: figure.id, canvases: [c.id], taskOff: null, taskRemoved: "mail" });
  assert.equal(refused(await e.call("result.get", { task: "mail" })).kind, "not found");
  assert.deepEqual(data(await e.call("run.list", { task: "mail" })).runs.map((r: any) => r.id), [2, 1], "its runs stay in the log");
  assert.deepEqual(data(await e.call("canvas.get", { id: c.id })).placements, []);
  assert.equal((await e.save(MAIL_TASK)).ok, true, "its name is free again, with no result kept");
  assert.equal(refused(await e.call("result.get", { task: "mail" })).kind, "not found");
});

test("tile.edit: another view or task; the task it no longer shows is switched off when no other tile shows it", async (t) => {
  const e = await withCanvas(t);
  assert.equal((await e.save({ ...MAIL_TASK, name: "post" })).ok, true);
  const c = await e.canvas();
  const tile = await e.tile();
  await e.place(c.id, tile.id);
  const edited = data(await e.call("tile.edit", { id: tile.id, tile: { ...FIGURE, task: "post" } })).tile;
  assert.equal(edited.task, "post");
  assert.equal(data(await e.call("task.get", { name: "mail" })).task.on, false);
  assert.equal(data(await e.call("task.get", { name: "post" })).task.on, true);
  assert.equal(refused(await e.call("tile.edit", { id: tile.id, tile: { ...FIGURE, task: "post", view: { type: "chart" } } })).kind, "invalid");
  assert.deepEqual(refused(await e.call("tile.edit", { id: 9, tile: FIGURE })), { kind: "not found", message: "There is no tile 9." });
});

test("a part turned off (P44): the tile keeps it in its tree and in hidden, drawn without it; turned on again, it is back", async (t) => {
  const e = await withCanvas(t);
  const c = await e.canvas();
  const tile = await e.tile();
  const [p] = data(await e.call("placement.add", { tile: tile.id, canvases: [c.id] })).placements;
  const named = { ...FIGURE, view: { ...FIGURE.view, children: [FIGURE.view.children[0], { ...FIGURE.view.children[1], slot: "Line" }] } };
  const drawn = async () => JSON.stringify(data(await e.call("canvas.get", { id: c.id })).placements.find((x: any) => x.id === p.id).tile.view);
  const off = data(await e.call("tile.edit", { id: tile.id, tile: { ...named, hidden: ["Line"] } })).tile;
  assert.deepEqual([off.hidden, off.view], [["Line"], named.view], "the tree keeps the part");
  assert.ok(!(await drawn()).includes("mails die ertoe doen"), "drawn without it");
  await e.restart();
  assert.deepEqual(data(await e.call("tile.list")).tiles.find((x: any) => x.id === tile.id).hidden, ["Line"], "kept across a restart");
  const on = data(await e.call("tile.edit", { id: tile.id, tile: named })).tile;
  assert.equal(Object.hasOwn(on, "hidden"), false);
  assert.ok((await drawn()).includes("mails die ertoe doen"), "turned on again, it is back");
  assert.equal(refused(await e.call("tile.edit", { id: tile.id, tile: { ...named, hidden: ["Faces"] } })).kind, "invalid");
});

test("each change tells which canvas changed, on the stream of events; a replay gives each canvas's latest change", async (t) => {
  const e = await withCanvas(t);
  const events = await e.events();
  const seen = () => events.events.filter((ev) => ev.type === "canvas changed").map((ev) => ev.data);
  const morning = data(await e.call("canvas.add", { name: "Ochtend" })).canvas;
  const work = data(await e.call("canvas.add", { name: "Werk" })).canvas;
  await until(() => seen().length === 2, "two events");
  assert.deepEqual(seen(), [{ canvas: morning.id, removed: false }, { canvas: work.id, removed: false }]);

  const tile = await e.tile();
  assert.equal(seen().length, 2, "a tile on no canvas changes none");
  const steps: Array<[() => Promise<unknown>, Array<{ canvas: number; removed: boolean }>]> = [
    [() => e.place(morning.id, tile.id), [{ canvas: morning.id, removed: false }]],
    [() => e.place(work.id, tile.id), [{ canvas: work.id, removed: false }]],
    [() => e.call("tile.edit", { id: tile.id, tile: { ...FIGURE, view: { type: "text", role: "figure", value: "3" } } }), [{ canvas: morning.id, removed: false }, { canvas: work.id, removed: false }]],
    [() => e.call("canvas.rename", { id: work.id, name: "Kantoor" }), [{ canvas: work.id, removed: false }]],
    [() => e.call("canvas.remove", { id: work.id }), [{ canvas: work.id, removed: true }]],
  ];
  for (const [i, [change, want]] of steps.entries()) {
    const before = seen().length;
    if (i % 2) e.clock.advance(1000);
    await change();
    await until(() => seen().length === before + want.length, "the events of a change");
    assert.deepEqual(seen().slice(before), want);
  }
  const replay = await e.events({ after: 0 });
  await until(() => replay.events.filter((ev) => ev.type === "canvas changed").length === 2, "the replay");
  assert.deepEqual(replay.events.filter((ev) => ev.type === "canvas changed").map((ev) => ev.data), [{ canvas: morning.id, removed: false }, { canvas: work.id, removed: true }]);
});

test("an agent run's tile binds its result; an action still waiting at the run's end is what is wrong, and its ask strip is drawn", async (t) => {
  const e = await withAgentTask(t);
  e.connectionEngine.operations.push({ ...read("webmail", "send-mail", []), effect: "action" });
  const c = (await bareCanvas(e.call, "Ochtend"));
  assert.equal(refused(await e.call("tile.add", { tile: { task: "morning", view: { type: "text", role: "figure", value: { $from: "mail", path: "count", as: "number" } } } })).detail,
    'view.value takes the step "mail": an agent run\'s result keeps its answer, not its steps\' output; bind { "$result": "markdown" } or a path in its json.');
  const tile = data(await e.call("tile.add", { tile: { task: "morning", view: { type: "col", gap: "md", children: [
    { type: "text", role: "head", value: { $result: "markdown", as: "text" } },
    { type: "text", role: "meta", value: { $result: "json.count", as: "number" } },
    { type: "ask", value: "Mail aan de bank" },
  ] } } })).tile;
  data(await e.call("placement.add", { tile: tile.id, canvases: [c.id] }));
  e.starter.script = [
    { tool: "assistant-engine", name: "set_result", arguments: { markdown: "Drie mails van de bank.", json: { count: 3 } } },
    { tool: "connection-engine", name: "ask_action", arguments: { account: MAIL, operation: "send-mail", input: { to: "bank@example.org" } } },
    { turn: "Asked." },
  ];
  data(await e.call("task.run", { name: AGENT_TASK.name }));
  const [drawn] = data(await e.call("canvas.get", { id: c.id })).placements.map((p: any) => p.tile);
  assert.deepEqual(drawn.view.children.map((b: any) => b.parts), [[{ value: { as: "text", value: "Drie mails van de bank." } }], [{ value: { as: "number", value: 3 } }], [{ text: "Mail aan de bank" }]], "the strip while the action waits");
  assert.deepEqual(drawn.problem, { kind: "waits for your approval", outcome: { kind: "waiting for you", actions: [e.connectionEngine.actions[0].id] } });
  assert.deepEqual([drawn.waiting, drawn.approval], [null, { action: e.connectionEngine.actions[0].id, run: drawn.run, trigger: "person" }]);
  assert.deepEqual(drawn.source, [{ account: MAIL, source: "webmail", name: "test mailbox" }, { account: AGENT_TASK.accounts[1], source: "reddit", name: "u/tester" }]);
});

test("a tile is checked against its task as it is when it is saved, also when the connection engine is slow to answer", async (t) => {
  const e = await withCanvas(t);
  assert.equal((await e.save({ ...MAIL_TASK, name: "post" })).ok, true);
  assert.equal((await e.save({ ...MAIL_TASK, name: "news" })).ok, true);
  const c = await e.canvas();
  const tile = await e.tile();
  await e.place(c.id, tile.id);
  const ce = e.connectionEngine;
  const slow = async () => {
    ce.down = true;
    ce.holdCuts = true;
    await ce.restart();
  };
  const release = () => {
    ce.down = false;
    ce.cutHeld();
  };

  await slow();
  const toPost = e.call("tile.edit", { id: tile.id, tile: { ...FIGURE, task: "post" } });
  const toNews = e.call("tile.edit", { id: tile.id, tile: { ...FIGURE, task: "news" } });
  await until(() => ce.held.size >= 2, "both edits waiting");
  release();
  data(await toPost);
  data(await toNews);
  const on = async (name: string) => data(await e.call("task.get", { name })).task.on;
  const last = data(await e.call("tile.list")).tiles[0].task;
  assert.deepEqual([await on("mail"), await on("post"), await on("news")], [false, last === "post", last === "news"]);

  await slow();
  const adding = e.call("tile.add", { tile: FIGURE });
  await until(() => ce.held.size >= 1, "the add waiting");
  data(await e.call("task.remove", { name: "mail" }));
  release();
  assert.deepEqual(refused(await adding), { kind: "not found", code: "no such task", task: "mail" });
});

test("a tile's header and its tones (W9 WF1): its label, sub and foot as given, kept and drawn; a figure's tone from its value, each item's from the item", async (t) => {
  const e = await withCanvas(t);
  const c = await e.canvas();
  const [value, label] = FIGURE.view.children;
  const figure = { ...FIGURE, label: "Mail", sub: "test mailbox", foot: "Only what matters", view: { ...FIGURE.view, children: [{ ...value, tone: { hi: { above: 2 }, off: { equals: 0 } } }, label] } };
  const kept = await e.tile(figure);
  assert.deepEqual([kept.label, kept.sub, kept.foot], ["Mail", "test mailbox", "Only what matters"]);
  await e.place(c.id, kept.id);
  const [lead, text] = ROWS.view.item.children;
  const toned = (tone: object) => ({ ...ROWS, view: { ...ROWS.view, item: { ...ROWS.view.item, children: [lead, { ...text, tone }] } } });
  await e.place(c.id, (await e.tile(toned({ bad: { field: "from", contains: "bank" } }))).id);
  await e.place(c.id, (await e.tile({ task: null, view: { type: "text", role: "head", value: "Rondje Grunewald" } })).id);
  data(await e.call("task.run", { name: "mail" }));
  const [f, r, h] = await e.drawn(c.id);
  assert.deepEqual([f.label, f.sub, f.foot, f.view.children[0].tone], ["Mail", "test mailbox", "Only what matters", "hi"]);
  assert.deepEqual([r.view.items.map((i: any) => i.block.children[1].tone), "label" in r], [["bad", null], false], "the bank's mail is bad, oma's has none; no header given, none drawn");
  assert.equal("tone" in h.view, false, "no tone given, none drawn");
  assert.equal(refused(await e.call("tile.add", { tile: toned({ bad: { field: "late", equals: true } }) })).detail, 'view.item.children[1].tone.bad tests "late", which the items do not have.');
});

test("time and a table (W5b, W5c): a timeline's items with their time and a table's cells with their headers and a tone per cell, kept and drawn from the run", async (t) => {
  const e = await withCanvas(t);
  const c = await e.canvas();
  const items = { $from: "inbox", path: "items" };
  const time = { $item: "from", as: "time" };
  await e.place(c.id, (await e.tile({ task: "mail", view: { type: "timeline", items, time, fill: true, item: { type: "text", role: "title", value: { $item: "subject", as: "text" }, lines: 2 } } })).id);
  await e.place(c.id, (await e.tile({ task: "mail", view: { type: "table", items, divide: true, columns: [
    { header: "Van", value: { $item: "from", as: "text" }, tone: { bad: { field: "from", contains: "bank" } } },
    { header: "Onderwerp", value: { $item: "subject", as: "text" } },
  ] } })).id);
  data(await e.call("task.run", { name: "mail" }));
  const [line, table] = (await e.drawn(c.id)).map((tile: any) => tile.view);
  assert.deepEqual(line.items[0], { block: { type: "text", role: "title", lines: 2, parts: [{ value: { as: "text", value: "SUBJECT-bank" } }] }, time: { as: "time", value: "bank@example.org" }, past: false });
  assert.deepEqual([line.items.length, line.total], [3, 3]);
  assert.deepEqual(table.columns, [{ header: "Van" }, { header: "Onderwerp" }]);
  assert.deepEqual(table.rows[0], { cells: [{ as: "text", value: "bank@example.org" }, { as: "text", value: "SUBJECT-bank" }], tones: ["bad", null] });
  assert.ok(table.rows.slice(1).every((r: any) => r.tones[0] === null && r.tones[1] === null), "the bank's sender is red, only in its cell");
  assert.equal(refused(await e.call("tile.add", { tile: { task: "mail", view: { type: "table", items, columns: [{ header: "Van", value: { $item: "sender", as: "text" } }, { header: "X", value: { $item: "subject", as: "text" } }] } } })).detail,
    'view.columns[0].value takes "sender" of each item, which the list does not give.');
});

test("a value with cases (CS): kept, drawn from the run as the first case that holds, empty words as nothing; checked against the steps' output", async (t) => {
  const e = await withCanvas(t);
  const c = await e.canvas();
  const [value, label] = FIGURE.view.children;
  const cases = { cases: { on: { $from: "count", path: "unread" }, when: [{ is: { above: 2 }, value: "te veel" }, { is: { equals: 0 }, value: "" }], otherwise: "ongelezen" } };
  const withLabel = (v: object) => ({ ...FIGURE, view: { ...FIGURE.view, children: [value, { ...label, value: v }] } });
  const end = { type: "text", role: "meta", key: "end", value: { cases: { on: { $item: "from" }, when: [{ is: { contains: "bank" }, value: "bank" }], otherwise: { $item: "subject", as: "text" } } } };
  await e.place(c.id, (await e.tile(withLabel(cases))).id);
  await e.place(c.id, (await e.tile({ ...ROWS, view: { ...ROWS.view, item: { ...ROWS.view.item, children: [...ROWS.view.item.children, end] } } })).id);
  data(await e.call("task.run", { name: "mail" }));
  const [f, r] = await e.drawn(c.id);
  const unread = f.view.children[0].parts[0].value.value as number;
  assert.deepEqual(f.view.children[1].parts, [{ text: unread > 2 ? "te veel" : unread === 0 ? "" : "ongelezen" }]);
  for (const { block } of r.view.items) {
    const [lead, text, ends] = block.children;
    assert.deepEqual(ends.parts, /bank/i.test(lead.parts[0].value.value) ? [{ text: "bank" }] : text.parts);
  }
  const no = async (tile: object) => refused(await e.call("tile.add", { tile })).detail;
  assert.equal(await no(withLabel({ cases: { ...cases.cases, on: { $from: "count", path: "nothing" } } })),
    'view.children[1].value.cases.on takes "nothing" of the step "count", which Count unread mail on test mailbox does not give.');
  assert.equal(await no(withLabel({ cases: { ...cases.cases, otherwise: cases } })), "view.children[1].value.cases.otherwise is fixed words or a value from the data: no cases inside cases.");
});

test("removing a task and re-adding one by the same name does not inherit old problems or daily limits, while old runs stay in the log", async (t) => {
  const e = await withCanvas(t);
  const c = await e.canvas();
  e.connectionEngine.answerRead = () => ({ outcome: "failed", reason: "missing-value", detail: "changed" });
  const tile1 = await e.tile();
  await e.place(c.id, tile1.id);
  const [before] = await e.drawn(c.id);
  assert.equal(before.problem?.kind, "the site changed", "first task failed");
  data(await e.call("tile.remove", { id: tile1.id }));
  assert.equal(data(await e.call("run.list", { task: "mail" })).runs.length, 1, "old run stays in the log");
  assert.equal((await e.save(MAIL_TASK)).ok, true);
  const tile2 = await e.tile();
  const drawn = data(await e.call("library.list")).tiles.find((x: any) => x.tile.id === tile2.id);
  assert.deepEqual(drawn.tile.problem, { kind: "never ran", outcome: null }, "re-added task starts fresh, not with old problem");
});
