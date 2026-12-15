import assert from "node:assert/strict";
import { test } from "node:test";
import { until } from "./support/engine.ts";
import { WIDGETS, withWidgets } from "./support/widgets.ts";
import { RECHECK_MS, RETRY_MS } from "../src/gallery.ts";

const data = (answer: { ok: boolean; data?: unknown; error?: unknown }): any => {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.data;
};
const indexOf = (serial: number, widgets: any[]) => ({ format: 2, serial, widgets: widgets.map((w) => ({ id: w.id, files: [w] })), sources: [] });
const IDS = ["weather", "inbox", "news", "subreddit", "timeline"];
const LIST = IDS.map((id) => WIDGETS[id]);
const BROKEN = { ...structuredClone(WIDGETS.weather), id: "broken", steps: [{ ...WIDGETS.weather.steps[0], operation: "forecast.nowhere" }] };

async function withGallery(t: Parameters<typeof withWidgets>[0]) {
  const e = await withWidgets(t);
  const reads = (path: string) => e.connectionEngine.requests.filter((r) => r.method === "GET" && r.path === path).length;
  const checks = async () => data(await e.call("gallery.checks"));
  return { ...e, reads, checks };
}

test("gallery.take checks every widget in one pass, reading the operations and the catalogue once and no accounts; each check is widget.check's, by the file it chose", async (t) => {
  const e = await withGallery(t);
  assert.deepEqual(await e.checks(), { serial: null, checking: false, checks: {} }, "nothing before a list");
  const stream = await e.events();
  const [ops, catalogue, accounts] = [e.reads("/operations"), e.reads("/catalogue"), e.reads("/accounts")];
  const newer = { ...structuredClone(WIDGETS.inbox), format: 99 };
  const index = indexOf(21, [...LIST, BROKEN]);
  index.widgets[1]!.files.unshift(newer);
  assert.deepEqual(data(await e.call("gallery.take", { index })), { serial: 21 });
  await until(async () => (await e.checks()).serial === 21 && !(await e.checks()).checking, "the pass");
  const got = await e.checks();
  assert.deepEqual(Object.keys(got.checks), [...IDS, "broken"]);
  for (const id of IDS) assert.deepEqual(got.checks[id], { file: id === "inbox" ? 1 : 0, derived: data(await e.call("widget.check", { widget: WIDGETS[id] })) }, id);
  assert.equal(got.checks.broken.file, 0);
  assert.match(got.checks.broken.refused, /forecast\.nowhere/);
  assert.equal(e.reads("/operations") - ops, 1 + IDS.length, "one read for the pass, one per widget.check above");
  assert.equal(e.reads("/catalogue") - catalogue, 1 + IDS.length);
  assert.equal(e.reads("/accounts") - accounts, 0, "a check reads no accounts");
  await until(() => stream.events.some((ev) => ev.type === "gallery checked"), "the event");
  assert.deepEqual(stream.events.filter((ev) => ev.type === "gallery checked").map((ev) => ev.data), [{ serial: 21 }]);
});

test("a restart answers with the kept checks at once, also with the connection engine away; a widget waits for the engines with the check of its same file from before, a new one waits, and both are checked once it is back", async (t) => {
  const e = await withGallery(t);
  data(await e.call("gallery.take", { index: indexOf(21, LIST) }));
  await until(async () => Object.keys((await e.checks()).checks).length === IDS.length, "the pass");
  const before = await e.checks();

  e.connectionEngine.down = true;
  await e.connectionEngine.restart();
  await e.restart();
  assert.deepEqual(await e.checks(), before, "kept across the restart, before any list is handed over");
  const extra = { ...structuredClone(WIDGETS.weather), id: "weather-two" };
  data(await e.call("gallery.take", { index: indexOf(22, [...LIST, extra]) }));
  await until(async () => (await e.checks()).serial === 22, "the pass");
  const waiting = await e.checks();
  for (const id of IDS) assert.deepEqual(waiting.checks[id], before.checks[id], `${id}: its check from before holds`);
  assert.deepEqual(waiting.checks["weather-two"], { file: 0, waiting: true, clock: false });

  e.connectionEngine.down = false;
  e.clock.advance(RETRY_MS);
  await until(async () => "derived" in ((await e.checks()).checks["weather-two"] ?? {}), "the retry");
  await e.restart();
  assert.ok("derived" in (await e.checks()).checks["weather-two"], "kept once checked");
});

test("the engines not ready when every widget has a check of its same file from before: those stand, and the pass is tried again soon", async (t) => {
  const e = await withGallery(t);
  data(await e.call("gallery.take", { index: indexOf(21, LIST) }));
  await until(async () => Object.keys((await e.checks()).checks).length === IDS.length, "the pass");
  await until(() => e.connectionEngine.requests.some((r) => r.path === "/events"), "the watch");
  const before = await e.checks();
  const keys = e.connectionEngine.keys;
  e.connectionEngine.keys = [];
  e.connectionEngine.emit("catalogue changed", {});
  const refused = () => e.connectionEngine.requests.filter((r) => r.path === "/operations" && r.status >= 400).length;
  await until(() => refused() === 1, "the refused pass");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual((await e.checks()).checks, before.checks, "the checks from before stand");
  e.connectionEngine.keys = keys;
  const ops = () => e.connectionEngine.requests.filter((r) => r.path === "/operations" && r.status === 200).length;
  const tried = ops();
  e.clock.advance(RETRY_MS);
  await until(() => ops() > tried, "the retry");
});

test("a source changing, or the catalogue, on the connection engine's stream checks every widget again; nothing that stays the same is told", async (t) => {
  const e = await withGallery(t);
  const stream = await e.events();
  data(await e.call("gallery.take", { index: indexOf(21, LIST) }));
  await until(async () => Object.keys((await e.checks()).checks).length === IDS.length, "the pass");
  await until(() => e.connectionEngine.requests.some((r) => r.path === "/events"), "the watch");
  const told = () => stream.events.filter((ev) => ev.type === "gallery checked").length;
  await until(() => told() === 1, "the event");
  const ops = e.reads("/operations");

  assert.deepEqual((await e.checks()).checks.weather.derived.sources.map((s: any) => s.signIn), [null, null], "no catalogue yet: not known");

  const entry = (id: string, added: boolean) => ({ id, name: id, kind: "open", category: "tools", operations: [], added });
  e.connectionEngine.catalogue.push(entry("weather", true), entry("places", false));
  e.connectionEngine.emit("catalogue changed", {});
  await until(() => told() === 2, "the event after the catalogue came");
  assert.equal(e.reads("/operations") - ops, 1);
  assert.deepEqual((await e.checks()).checks.weather.derived.sources.map((s: any) => s.signIn), [false, false]);

  e.connectionEngine.emit("source updated", { source: "weather" });
  await until(() => e.reads("/operations") - ops === 2, "the pass after the source changed");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(told(), 2, "the same checks are not told again");
});

test("every hour the widgets are checked again, as a check reads the clock", async (t) => {
  const e = await withGallery(t);
  data(await e.call("gallery.take", { index: indexOf(21, LIST) }));
  await until(async () => Object.keys((await e.checks()).checks).length === IDS.length, "the pass");
  await until(() => e.connectionEngine.requests.some((r) => r.path === "/events"), "the watch");
  await new Promise((resolve) => setTimeout(resolve, 50));
  const ops = e.reads("/operations");
  e.clock.advance(RECHECK_MS);
  await until(() => e.reads("/operations") > ops, "the hourly pass");
});

test("a list larger than a device's request comes over the socket whole: the host's may be up to 16 MiB", async (t) => {
  const e = await withGallery(t);
  const index = { ...indexOf(21, LIST), sources: [{ id: "padding", words: "x".repeat(3 << 20) }] };
  assert.deepEqual(data(await e.call("gallery.take", { index })), { serial: 21 });
  await until(async () => Object.keys((await e.checks()).checks).length === IDS.length, "the pass");
});
