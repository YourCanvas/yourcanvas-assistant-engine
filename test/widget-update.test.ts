import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { homePaths } from "../src/home.ts";
import { bareCanvas } from "./support/canvas.ts";
import { until } from "./support/engine.ts";
import { ACCOUNTS, SOURCES, sourceOperations, WIDGETS, withWidgets } from "./support/widgets.ts";

const data = (answer: { ok: boolean; data?: unknown; error?: unknown }): any => {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.data;
};
const UTRECHT = { name: "Utrecht", region: "Utrecht", country: "Nederland", latitude: 52.0908, longitude: 5.1222 };
const DETAIL = 1;
const indexOf = (serial: number, widgets: any[]) => ({ format: 2, serial, widgets: widgets.map((w) => ({ id: w.id, files: [w] })), sources: [] });
const weather = (version: number, change: (w: any) => void = () => {}) => {
  const w = structuredClone(WIDGETS.weather);
  w.version = version;
  if (version > 1) w.tile.view.children[DETAIL].value = "Near {place.name}";
  change(w);
  return w;
};

async function updating(t: Parameters<typeof withWidgets>[0]) {
  const e = await withWidgets(t);
  const c = await bareCanvas(e.call, "Ochtend");
  const made = data(await e.call("widget.make", {
    widget: weather(1, (w) => (w.look = "glass")), answers: {}, settings: { place: UTRECHT }, lang: "nl", accounts: { weather: ACCOUNTS.weather.id }, timeZone: "Europe/Amsterdam", canvases: [c.id],
  }));
  const tile = async () => data(await e.call("tile.list")).tiles.find((x: any) => x.id === made.tile);
  let serial = 30;
  const offer = async (...files: any[]) => {
    const index = { format: 2, serial: ++serial, widgets: [{ id: "weather", files }], sources: [] };
    data(await e.call("gallery.take", { index }));
    await until(async () => { const c = data(await e.call("gallery.checks")); return c.serial === serial && !c.checking; }, "the pass");
  };
  return { e, c, made, tile, offer };
}

test("a newer version that takes nothing new is put in the tile's place by itself after a pass: the same tile, placements, look, task and settings, in the language it was made in, marked as updated", async (t) => {
  const { e, c, made, tile, offer } = await updating(t);
  const placed = data(await e.call("canvas.get", { id: c.id })).placements;
  await offer(weather(2));
  const now = await tile();
  assert.deepEqual(now.origin, { from: "gallery", widget: "weather", version: 2, updated: e.clock.now() });
  assert.equal(now.customised, undefined);
  assert.equal(now.view.children[DETAIL].value, "Near {place.name}", "drawn from the new version");
  assert.deepEqual(data(await e.call("canvas.get", { id: c.id })).placements.map((p: any) => [p.id, p.look, p.places]), placed.map((p: any) => [p.id, p.look, p.places]));
  assert.deepEqual(data(await e.call("task.list")).tasks.map((x: any) => [x.name, x.on]), [["Weer", true]], "the task keeps its Dutch name");
  assert.deepEqual(data(await e.call("task.get", { name: "Weer" })).task.settings.place.value, UTRECHT);
  assert.equal(made.tile, now.id);
  await until(async () => (await e.call("result.get", { task: "Weer" })).ok, "one read of the newer version");
});

test("changing only a setting's value or the look, or saving the tile as it is, is no customisation: the tile still updates by itself", async (t) => {
  const { e, c, tile, offer } = await updating(t);
  const AMSTERDAM = { ...UTRECHT, name: "Amsterdam", latitude: 52.37, longitude: 4.89 };
  data(await e.call("task.settings", { name: "Weer", values: { place: AMSTERDAM } }));
  const [p] = data(await e.call("canvas.get", { id: c.id })).placements;
  data(await e.call("placement.style", { id: p.id, look: "clear" }));
  const { id, task, view, canvases: _c, origin: _o, ...rest } = await tile();
  data(await e.call("tile.edit", { id, tile: { task, view, ...rest } }));
  assert.equal((await tile()).customised, undefined);
  await offer(weather(2));
  assert.equal((await tile()).origin.version, 2);
  assert.deepEqual(data(await e.call("task.get", { name: "Weer" })).task.settings.place.value, AMSTERDAM);
});

test("a tile the person or their assistant customised stays on its version, also when the newer one is safe, and says so", async (t) => {
  const { e, tile, offer } = await updating(t);
  const { id, task, view, canvases: _c, origin: _o, ...rest } = await tile();
  data(await e.call("tile.edit", { id, tile: { task, view, ...rest, label: "Mijn weer" } }));
  assert.equal((await tile()).customised, true);
  await offer(weather(2));
  assert.deepEqual((await tile()).origin, { from: "gallery", widget: "weather", version: 1 });

  const steps = await updating(t);
  const was = data(await steps.e.call("task.get", { name: "Weer" })).task;
  data(await steps.e.call("task.edit", { task: { ...was, when: { ...was.when, rrule: "FREQ=HOURLY;INTERVAL=2" } } }));
  assert.equal((await steps.tile()).customised, true, "another schedule is a change to the widget");

  const limits = await updating(t);
  const task0 = data(await limits.e.call("task.get", { name: "Weer" })).task;
  data(await limits.e.call("task.edit", { task: { ...task0, limits: { ...task0.limits, seconds: 30 } } }));
  assert.equal((await limits.tile()).customised, true, "other limits are a change to the widget (review R2)");
});

test("a newer version that reads another source waits for the person: nothing changes (src/widget/update.ts of the protocol holds the rest of the rule and its tests)", async (t) => {
  const { e, tile, offer } = await updating(t);
  const before = await tile();
  const offered = async () => data(await e.call("gallery.checks")).checks.weather.derived?.version;
  await offer(weather(2, (w) => w.steps.push({ id: "mail", source: "gmail", operation: "inbox.list" })));
  assert.equal(await offered(), 2, "the newer version itself is checked and offered");
  assert.deepEqual(await tile(), before);
});

test("a newer version only in a format this home cannot read is not taken; the newest one it reads is", async (t) => {
  const { tile, offer } = await updating(t);
  await offer(weather(3, (w) => (w.format = 99)));
  assert.equal((await tile()).origin.version, 1);
  await offer(weather(3, (w) => (w.format = 99)), weather(2));
  assert.equal((await tile()).origin.version, 2);
});

test("a withdrawn widget is not taken, nor a tile in the Library only", async (t) => {
  const { e, c, tile, offer } = await updating(t);
  const index = { ...indexOf(90, [weather(2)]), withdrawnWidgets: [{ widget: "weather", reason: "Broken." }] };
  data(await e.call("gallery.take", { index }));
  await until(async () => data(await e.call("gallery.checks")).serial === 90 && !data(await e.call("gallery.checks")).checking, "the pass");
  assert.equal((await tile()).origin.version, 1);
  const [p] = data(await e.call("canvas.get", { id: c.id })).placements;
  data(await e.call("placement.remove", { id: p.id }));
  await offer(weather(2));
  assert.equal((await tile()).origin.version, 1);
});

async function oldChats(t: Parameters<typeof withWidgets>[0]) {
  const v1 = JSON.parse(readFileSync(new URL("./fixtures/gallery/whatsapp-chats-v1.json", import.meta.url), "utf8"));
  const e = await withWidgets(t, sourceOperations().filter((o) => o.source === "whatsapp"));
  const wa = { id: "acc-wa", source: "whatsapp", name: "31625246589", settings: {}, addedAt: "2026-12-09T10:00:00.000Z" };
  e.connectionEngine.accounts.push(wa);
  for (const o of e.connectionEngine.operations as Array<{ source: string; on: string[] }>) if (o.source === "whatsapp") o.on = [wa.id];
  await e.listed();
  const c = await bareCanvas(e.call, "Thuis");
  const made = data(await e.call("widget.make", {
    widget: v1, answers: {}, settings: { chats: ["Climbing crew", "Priya Shah"] }, lang: "nl", accounts: { whatsapp: wa.id }, timeZone: "Europe/Amsterdam", canvases: [c.id],
  }));
  const db = new DatabaseSync(homePaths(e.home).database, { timeout: 5000 });
  t.after(() => db.close());
  db.prepare("update tiles set origin = json_remove(origin, '$.lang', '$.made') where id = ?").run(made.tile);
  const tile = async () => data(await e.call("tile.list")).tiles.find((x: any) => x.id === made.tile);
  const offer = async (serial: number) => {
    const v3 = JSON.parse(readFileSync(new URL("./fixtures/gallery/whatsapp-chats-v3.json", import.meta.url), "utf8"));
    data(await e.call("gallery.take", { index: indexOf(serial, [v3]) }));
    await until(async () => { const k = data(await e.call("gallery.checks")); return k.serial === serial && !k.checking; }, "the pass");
  };
  return { e, c, made, tile, offer };
}
const WITH_SOURCES = { skip: SOURCES ? false : "no checkout of the gallery beside this repo (or YAE_SOURCES)" };

test("Your chats on WhatsApp from before origins kept what they were made as: proven untouched against the published versions, it takes version 3 by itself; the chats picked stay, its words stay Dutch", WITH_SOURCES, async (t) => {
  const { e, c, made, tile, offer } = await oldChats(t);
  assert.equal((await tile()).customised, true, "not proven yet: it counts as customised and is offered nothing");
  await offer(40);
  const now = await tile();
  assert.equal(now.origin.version, 3);
  assert.equal(now.label, "Chats");
  assert.equal(now.sub, "31625246589");
  const { task } = data(await e.call("task.get", { name: made.name }));
  assert.equal(task.name, "Gekozen WhatsApp-chats van 31625246589");
  assert.deepEqual(task.settings.chats.value, ["Climbing crew", "Priya Shah"]);
  assert.equal(task.settings.chats.from.operation, "chats.list", "the chats are picked from the account now");
  assert.deepEqual(now.canvases, [c.id]);
});

test("an old tile with other chats picked and another look is still proven untouched; one whose view was edited is customised and stays on version 1", WITH_SOURCES, async (t) => {
  const kept = await oldChats(t);
  data(await kept.e.call("task.settings", { name: kept.made.name, values: { chats: ["Tom Becker"] } }));
  data(await kept.e.call("placement.style", { id: kept.made.placements[0].id, look: "clear" }));
  await kept.offer(41);
  assert.equal((await kept.tile()).origin.version, 3);

  const edited = await oldChats(t);
  const { id, task, view, canvases: _c, origin: _o, customised: _u, ...rest } = await edited.tile();
  data(await edited.e.call("tile.edit", { id, tile: { task, view: { type: "col", children: [view, { type: "text", value: "Mine" }] }, ...rest } }));
  await edited.offer(42);
  const now = await edited.tile();
  assert.deepEqual([now.origin.version, now.customised], [1, true]);
});

for (const kind of ["setting", "schedule"] as const) {
  test(`a ${kind} changed while a newer version is checked is kept: the update gives way and waits for the next pass (review R1)`, async (t) => {
    const { e, tile } = await updating(t);
    let release!: () => void;
    let arrived!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const there = new Promise<void>((r) => (arrived = r));
    const fetchBefore = globalThis.fetch;
    let operations = 0;
    globalThis.fetch = (async (input: any, init: any) => {
      const url = typeof input === "string" ? input : input.url ?? String(input);
      if (url === `${e.connectionEngine.url}/operations` && ++operations === 3) (arrived(), await gate);
      return fetchBefore(input, init);
    }) as typeof fetch;
    t.after(() => (release(), (globalThis.fetch = fetchBefore)));
    data(await e.call("gallery.take", { index: indexOf(50, [weather(2)]) }));
    await there;
    const task = data(await e.call("task.get", { name: "Weer" })).task;
    const changed = kind === "setting"
      ? { ...task, settings: { ...task.settings, place: { ...task.settings.place, value: { ...UTRECHT, name: "Amsterdam", latitude: 52.37 } } } }
      : { ...task, when: { ...task.when, rrule: "FREQ=HOURLY;INTERVAL=2" } };
    data(await e.call("task.edit", { task: changed }));
    release();
    await until(async () => { const c = data(await e.call("gallery.checks")); return c.serial === 50 && !c.checking; }, "the pass");
    const after = data(await e.call("task.get", { name: "Weer" })).task;
    assert.deepEqual(kind === "setting" ? after.settings : after.when, kind === "setting" ? changed.settings : changed.when);
    assert.equal((await tile()).origin.version, 1);
  });
}

test("widget.make refuses a newer version in the place of a customised tile (review R1)", async (t) => {
  const { e, made, tile } = await updating(t);
  const { id, task, view, canvases: _c, origin: _o, ...rest } = await tile();
  data(await e.call("tile.edit", { id, tile: { task, view, ...rest, label: "Mijn weer" } }));
  const answer = await e.call("widget.make", { widget: weather(2), answers: {}, settings: { place: UTRECHT }, lang: "nl", accounts: { weather: ACCOUNTS.weather.id }, timeZone: "Europe/Amsterdam", canvases: [], replaces: made.tile });
  assert.equal(answer.ok, false);
  assert.match(JSON.stringify((answer as any).error), /customised/);
  assert.equal((await tile()).label, "Mijn weer");
});
