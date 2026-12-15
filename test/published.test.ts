import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { exampleSettings, parseWidget, widgetTask } from "@yourcanvas/protocol/widget";
import { parseTask } from "@yourcanvas/protocol/widget/tasks";
import { parseTile } from "@yourcanvas/protocol/widget/tiles";
import { publishedDigests } from "../src/made.ts";
import { PUBLISHED } from "../src/published.ts";

const GALLERY = [process.env.YAE_SOURCES && path.join(process.env.YAE_SOURCES, ".."), path.join(import.meta.dirname, "../../../yourcanvas-gallery")]
  .find((folder): folder is string => !!folder && existsSync(path.join(folder, "widgets")));
const WITH_GALLERY = { skip: GALLERY ? false : "no checkout of the gallery beside this repo (or YAE_SOURCES)" };

function proven(id: string, { name, answers = {}, lang = "en", edit }: { name: string; answers?: Record<string, string>; lang?: string; edit?: (tile: any) => void }) {
  const file = parseWidget(JSON.parse(readFileSync(path.join(GALLERY!, "widgets", `${id}.json`), "utf8")), Date.now());
  const slots = [...new Set(file.steps.flatMap((s) => ("source" in s ? [s.source] : [])))];
  const anySlots = file.any ?? {};
  const catalogue = Object.entries(anySlots).map(([slot, iface]) => ({ id: `real-${slot}`, kind: "signed-in" as const, implements: [iface] }));
  const accounts = slots.map((s) => (Object.hasOwn(anySlots, s)
    ? { id: `acc-${s}`, source: `real-${s}`, name, settings: {} }
    : { id: `acc-${s}`, source: "real", entry: s, name, settings: {} }));
  const made = widgetTask(file, { answers, settings: exampleSettings(file), lang, accounts: Object.fromEntries(slots.map((s) => [s, `acc-${s}`])), timeZone: "UTC" }, accounts, [], [], catalogue);
  const task = parseTask(made.task, Date.now());
  const { task: _, ...tile } = parseTile({ ...made.tile, task: task.name });
  edit?.(tile);
  return publishedDigests(tile, task, { names: [name], answers: Object.values(answers) }).some((d) => PUBLISHED[id]?.includes(d));
}

test("an untouched old tile is proven whatever its home filled in: an account named as its address's host, an address with www, a short name, a name the header cuts (review R3)", WITH_GALLERY, () => {
  const feed = "https://nos.nl/feeds/nieuws.xml";
  for (const lang of ["en", "nl"]) {
    assert.ok(proven("news", { name: "My feed", answers: { feed }, lang }), `news ${lang}`);
    assert.ok(proven("news", { name: "nos.nl", answers: { feed }, lang }), `news, an account named nos.nl, ${lang}`);
    assert.ok(proven("picture-of-the-day", { name: "NASA", answers: Object.fromEntries(Object.keys(JSON.parse(readFileSync(path.join(GALLERY!, "widgets/picture-of-the-day.json"), "utf8")).asks ?? {}).map((k) => [k, "https://www.nasa.gov/feeds/iotd-feed/"])), lang }), `www, ${lang}`);
    for (const name of ["anna@example.com", "Al", "yourcanvas.test.account@example.com"]) assert.ok(proven("inbox", { name, lang }), `inbox as ${name}, ${lang}`);
  }
});

test("an old tile whose words were changed, even to another form of its address, is not proven (review R3)", WITH_GALLERY, () => {
  const feed = "https://nos.nl/feeds/nieuws.xml";
  assert.equal(proven("news", { name: "My feed", answers: { feed }, edit: (tile) => (tile.sub = "https://nos.nl") }), false);
  assert.equal(proven("inbox", { name: "anna@example.com", edit: (tile) => (tile.label = "Mail") }), false);
});
