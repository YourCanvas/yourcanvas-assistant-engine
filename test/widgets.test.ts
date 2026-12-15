import { bareCanvas, PHOTO } from "./support/canvas.ts";
import { until } from "./support/engine.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { homePaths } from "../src/home.ts";
import { ACCOUNTS, FEED, OPERATIONS, SOURCES, sourceOperations, WIDGETS, withWidgets } from "./support/widgets.ts";
import { TASK_SCHEMA } from "@yourcanvas/protocol/widget/tasks";
import { PHOTOS, UNITS } from "@yourcanvas/protocol/widget/tiles";
import { WIDGET_SCHEMA } from "@yourcanvas/protocol/widget";
import { BLOCKS } from "@yourcanvas/protocol/widget/blocks";

const data = (answer: { ok: boolean; data?: unknown; error?: unknown }): any => {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.data;
};
const refused = (answer: { ok: boolean; error?: any }) => {
  assert.equal(answer.ok, false, JSON.stringify(answer));
  return answer.error as { kind: string; message?: string; code?: string; [value: string]: any };
};
const UTRECHT = { name: "Utrecht", region: "Utrecht", country: "Nederland", latitude: 52.0908, longitude: 5.1222 };
const copy = (id: string): any => structuredClone(WIDGETS[id]);
const FIGURE = 0;
const DETAIL = 1;

test("the tests' widget files pass the check against the gallery's sources, and the fast tests' stand-in reads are theirs", { skip: SOURCES ? false : "no checkout of the gallery beside this repo (or YAE_SOURCES)" }, async (t) => {
  const real = sourceOperations();
  const e = await withWidgets(t, real);
  const derived = await Promise.all(["weather", "inbox", "news", "subreddit", "timeline"].map(async (id) => data(await e.call("widget.check", { widget: WIDGETS[id] }))));
  assert.deepEqual(derived.map((d) => [d.id, d.version, d.sources.map((s: any) => s.id), d.reads.map((r: any) => `${r.source} ${r.operation}`), d.often, d.ai]), [
    ["weather", 1, ["weather", "places"], ["weather forecast.now"], { freq: "hourly", interval: 1 }, false],
    ["inbox", 1, ["gmail"], ["gmail inbox.list"], { freq: "minutely", interval: 15 }, false],
    ["news", 1, ["feeds"], ["feeds items.list"], { freq: "minutely", interval: 30 }, false],
    ["subreddit", 1, ["reddit"], ["reddit feed.list"], { freq: "hourly", interval: 1 }, false],
    ["timeline", 1, ["x"], ["x home.list"], { freq: "hourly", interval: 1 }, false],
  ]);
  for (const mine of OPERATIONS.filter((o) => o.effect === "read")) {
    const theirs = real.find((o) => o.source === mine.source && o.id === mine.id) as any;
    assert.ok(theirs, `${mine.source} ${mine.id}`);
    assert.equal(theirs.title, mine.title);
    for (const part of ["input", "output"] as const) {
      const walk = (a: any, b: any, at: string) => {
        assert.deepEqual(a.type, b?.type, `${mine.id} ${at}`);
        for (const [k, v] of Object.entries(a.properties ?? {})) walk(v, b.properties?.[k], `${at}.${k}`);
        if (a.items) walk(a.items, b.items, `${at}[]`);
      };
      walk(mine[part], theirs[part], part);
    }
  }
});

test("a file is checked by itself: its format, its schema, its questions, placeholders, translations and sample, in words", async (t) => {
  const e = await withWidgets(t);
  const no = async (widget: object) => {
    const error = refused(await e.call("widget.check", { widget }));
    assert.equal(error.kind, "invalid", String(error.code));
    assert.equal(error.code, "widget invalid");
    return error.detail;
  };
  const weather = (change: (w: any) => void) => {
    const w = copy("weather");
    change(w);
    return w;
  };
  const newer = refused(await e.call("widget.check", { widget: weather((w) => (w.format = 17)) }));
  assert.deepEqual(newer, { kind: "invalid", code: "widget newer", format: 17, reads: 16 });
  assert.equal(await no(weather((w) => (w.account = "acc-weather"))), 'The file has "account", which a widget file does not have.');
  assert.equal(await no(weather((w) => (w.name = "x".repeat(61)))), "name is at most 60 characters.");
  assert.equal(await no(weather((w) => (w.steps[0].input.lat = { $setting: "place", field: "latitude", timeZone: "Europe/Amsterdam" }))),
    'steps[0].input.lat must be an earlier step\'s output { "$from", "path" }, a setting { "$setting", "field"? }, words built from settings { "$query": [...] }, the text each runs for { "$item": "value" }, or a value as it is: a text of at most 500 characters, a number, true, false, null, or a list or object of at most 20 of these, no key starting with $.');
  assert.equal(await no(weather((w) => (w.tile = { shape: "figure", mapping: {} }))), 'tile needs "view".');
  assert.equal(await no(weather((w) => (w.format = 4))), "It is of format 4, which this Your Canvas no longer reads: it reads format 5 to 16.");
  assert.equal(await no(weather((w) => w.tile.view.children.push({ type: "button", text: "Run" }))), "tile.view.children[2] is a button, and a gallery widget only reads: it has no button and no approval strip.");
  const news = (change: (w: any) => void) => {
    const w = copy("news");
    change(w);
    return w;
  };
  assert.equal(await no(news((w) => (w.asks = { Feed: w.asks.feed }))), "asks has \"Feed\", a name that must be a short name; not account, which a placeholder uses for an account's name.");
  assert.equal(await no(news((w) => (w.asks.feed.sample.value = "http://example.com/feed"))), "asks.feed.sample.value must match ^https://[^\\s@#]+$.");
  assert.match(await no(weather((w) => (w.tile.view.children[FIGURE].value.unit = "kelvin"))), /^tile\.view\.children\[0\]\.value is a number whose "unit" is one of "celsius", "fahrenheit", "percent", /);
  assert.equal(await no(weather((w) => (w.steps[0].input.lat = { $setting: "town", field: "latitude" }))), 'steps[0].input.lat takes the setting "town", which is not one of its settings.');
  assert.equal(await no(news((w) => (w.steps[0].settings.feed = { $ask: "town" }))), 'steps[0].settings.feed takes the answer to "town", which the file does not ask.');
  assert.equal(await no(weather((w) => (w.tile.view.children[DETAIL].value = "{place.latitude}"))), "tile.view.children.1.value has {place.latitude}: a place gives {place.name}, {place.region}, {place.country} in words.");
  assert.equal(await no(weather((w) => (w.taskName = "Weather in {place.name}"))), "taskName has {place.name}: a setting never goes into the task's name, which stays when the setting changes.");
  assert.equal(await no(weather((w) => (w.tile.view.children[DETAIL].value = "{town}"))), 'tile.view.children.1.value has {town}, and the file asks nothing named "town".');
  assert.equal(await no(weather((w) => (w.taskName = "Weather of {account.gmail}"))), "taskName has {account.gmail}: {account.<source>} names the account of a source its steps read.");
  assert.equal(await no(weather((w) => (w.asks = { extra: { kind: "text", label: "Extra", sample: { value: "x" } } }))), "asks.extra is asked, and no step or text uses its answer.");
  assert.equal(await no(weather((w) => (w.i18n.nl.tile = { texts: { "view.children.2.value": "graden" } }))), "i18n.nl.tile.texts.view.children.2.value translates a fixed text the English does not have.");
  assert.equal(await no(weather((w) => (w.i18n.nl.taskName = "Weer in {place.region}"))), "i18n.nl.taskName has {place.region}, which the English does not have.");
  assert.equal(await no(weather((w) => (w.i18n.nl.asks = { town: { label: "Stad" } }))), "i18n.nl.asks.town translates a question the file does not ask.");
  assert.equal(await no(weather((w) => (w.i18n.nl.settings.town = { label: "Stad" }))), "i18n.nl.settings.town translates a setting the file does not have.");
  assert.equal(await no(weather((w) => (w.i18n.en = { name: "Weather" }))), "i18n.en: the English is the file's own words, on top.");
  assert.equal(await no(weather((w) => (w.sample = { now: { temperature: "elf" } }))), "sample does not fit the tile: it gives no value for tile.view.children[0] of the kind it says.");
  assert.equal(await no(weather((w) => (w.sample.later = {}))), "sample.later is the output of a step the file does not have.");
  assert.equal(await no(weather((w) => (w.tile.view.children[FIGURE].value.$from = "later"))), 'tile: view.children[0].value takes the step "later", which the task "widget" has not.');
  assert.equal(await no(weather((w) => (w.when.rrule = "FREQ=MINUTELY"))), "A schedule may run at most every 5 minutes; this one runs 1 minute apart.");
  assert.equal(await no(weather((w) => (w.size = { narrow: { w: 3, h: 4 } }))), "size.narrow: A widget on narrow is at least 4 by 4: one unit.");
  const across = copy("weather");
  across.steps.push({ id: "posts", source: "reddit", operation: "feed.list", input: { subreddit: { $from: "now", path: "symbol" }, limit: 3 } });
  assert.equal(await no(across), "steps[1].input.subreddit takes what weather gives into a read of reddit: a widget file reads each source apart.");
  const twoFeeds = copy("news");
  twoFeeds.asks.other = { kind: "address", label: "Another feed", sample: { value: "https://example.org/other.xml" } };
  twoFeeds.steps.push({ id: "more", source: "feeds", operation: "items.list", settings: { feed: { $ask: "other" } } });
  assert.equal(await no(twoFeeds), "The steps that read feeds have different settings: one widget reads a source with one account.");
  const hidden = copy("news");
  hidden.steps[0].settings.feed = "https://example.org/hidden.xml";
  assert.equal(await no(hidden), "steps[0].settings.feed must be an answer { \"$ask\", \"field\"? }: a source's setting is always asked, never in the file.");
  hidden.steps[0].settings.feed = 5;
  assert.equal(await no(hidden), "steps[0].settings.feed must be an answer { \"$ask\", \"field\"? }: a source's setting is always asked, never in the file.");
});

test("widget.check says of each source it needs whether it is added, from the catalogue; one the catalogue lacks is added when its reads are listed", async (t) => {
  const e = await withWidgets(t, OPERATIONS.filter((o) => o.source !== "places"));
  const entry = (id: string, added: boolean) => ({ id, name: id, kind: "open", category: "tools", operations: [], added });
  e.connectionEngine.catalogue.push(entry("weather", true), entry("places", false));
  assert.deepEqual(data(await e.call("widget.check", { widget: WIDGETS.weather })).sources, [
    { id: "weather", added: true, signIn: false, checked: "in full" }, { id: "places", added: false, signIn: false, checked: "when added" },
  ]);
  e.connectionEngine.catalogue.length = 0;
  assert.deepEqual(data(await e.call("widget.check", { widget: WIDGETS.weather })).sources, [
    { id: "weather", added: true, signIn: null, checked: "in full" }, { id: "places", added: false, signIn: null, checked: "when added" },
  ]);
});

test("widget.check of a widget whose source is not added: its reads checked against the catalogue, the rest checked when added; widget.make still refuses it", async (t) => {
  const e = await withWidgets(t, OPERATIONS.filter((o) => o.source === "weather"));
  e.connectionEngine.catalogue.push(
    { id: "weather", name: "Weather", kind: "open", category: "weather", added: true, operations: [{ id: "forecast.now", title: "The weather now", effect: "read" }] },
    { id: "places", name: "Places", kind: "open", category: "tools", added: false, operations: [{ id: "place.lookup", title: "Look up a place", effect: "read" }] },
    {
      id: "gmail", name: "Gmail", kind: "signed-in", category: "mail", added: false,
      operations: [{ id: "inbox.list", title: "The newest mails in your inbox", effect: "read" }, { id: "mail.send", title: "Send a mail", effect: "action" }],
    },
  );
  const check = async (widget: object) => data(await e.call("widget.check", { widget }));
  const no = async (widget: object) => {
    const error = refused(await e.call("widget.check", { widget }));
    assert.equal(error.code, "widget invalid");
    return error.detail;
  };
  const inbox = (change: (w: any) => void = () => {}) => {
    const w = copy("inbox");
    change(w);
    return w;
  };

  const derived = await check(inbox());
  assert.deepEqual([derived.sources, derived.reads], [
    [{ id: "gmail", added: false, signIn: true, checked: "when added" }],
    [{ source: "gmail", operation: "inbox.list", title: "The newest mails in your inbox" }],
  ]);
  assert.deepEqual((await check(copy("weather"))).sources, [
    { id: "weather", added: true, signIn: false, checked: "in full" }, { id: "places", added: false, signIn: false, checked: "when added" },
  ]);
  assert.equal(await no(inbox((w) => (w.steps[0].operation = "inbox.week"))), 'The step "inbox" reads inbox.week of gmail, which the connection engine does not have.');
  assert.equal(await no(inbox((w) => (w.steps[0].operation = "mail.send"))), 'The step "inbox" reads mail.send of gmail, which is an action: a widget only reads.');
  assert.equal(await no(copy("subreddit")), 'The step "posts" reads feed.list of reddit, which the connection engine does not have.');
  const unknownToNow = inbox((w) => {
    w.steps[0].input = { folder: "Archive" };
    w.tile.view.children[0].value.count.path = "mails";
    w.sample.inbox = { mails: w.sample.inbox.items };
  });
  const unchecked = await check(unknownToNow);
  assert.equal(unchecked.sources[0].checked, "when added");
  assert.deepEqual(unchecked.fixedInputs, [{ source: "gmail", operation: "inbox.list", field: "folder", value: "Archive" }]);
  const c = (await bareCanvas(e.call, "Ochtend"));
  assert.equal(refused(await e.call("widget.make", { widget: inbox(), answers: {}, accounts: { gmail: ACCOUNTS.gmail.id }, timeZone: "Europe/Amsterdam", canvases: [c.id] })).detail,
    'The step "inbox" reads inbox.list of gmail, which the connection engine does not have.');
});

test("widget.check of a widget whose source is not added, while the list of sources is not here yet: the connection engine's problem, not a read it lacks", async (t) => {
  const e = await withWidgets(t, OPERATIONS.filter((o) => o.source === "weather"));
  e.connectionEngine.catalogueProblem = { code: "catalogue unreachable", first: true };
  assert.deepEqual(refused(await e.call("widget.check", { widget: copy("inbox") })), { kind: "unavailable", code: "catalogue unreachable", first: true });
  assert.equal(data(await e.call("widget.check", { widget: copy("weather") })).sources[0].checked, "in full");
});

test("a file is checked against the operations the connection engine lists: reads of its own sources, inputs and answers that fit, the tile's paths", async (t) => {
  const e = await withWidgets(t, [...OPERATIONS,
    { ...OPERATIONS[0], source: "imported.weather" },
  ]);
  const no = async (widget: object) => {
    const error = refused(await e.call("widget.check", { widget }));
    assert.equal(error.code, "widget invalid");
    return error.detail;
  };
  const weather = (change: (w: any) => void) => {
    const w = copy("weather");
    change(w);
    return w;
  };
  assert.equal(await no(weather((w) => (w.steps[0].operation = "forecast.week"))), 'The step "now" reads forecast.week of weather, which the connection engine does not have.');
  assert.equal(await no(weather((w) => (w.steps[0].source = "imported.weather"))), 'The step "now" reads forecast.now of imported.weather, a source imported on this machine: a widget stands only on the sources that come with Your Canvas.');
  const inbox = copy("inbox");
  inbox.steps[0].operation = "mail.send";
  assert.equal(await no(inbox), 'The step "inbox" reads mail.send of gmail, which is an action: a widget only reads.');
  assert.equal(await no(weather((w) => ((w.tile.view.children[FIGURE].value.path = "feelsLike"), (w.sample.now.feelsLike = 9)))), 'tile: view.children[0].value takes "feelsLike" of the step "now", which The weather now of weather does not give.');
  assert.equal(await no(weather((w) => (w.steps[0].input.hours = 3))), "steps[0]: its input does not fit The weather now: must NOT have additional properties.");
  const twice = weather((w) => w.steps.push({ id: "again", source: "weather", operation: "forecast.now", input: { lat: { $from: "now", path: "humidity" }, lon: 999 } }));
  assert.equal(await no(twice), "steps[1]: its input does not fit The weather now: lon must be <= 180.");
  const sub = copy("subreddit");
  sub.settings.subreddit.sample = "r/Utrecht";
  assert.equal(await no(sub), 'steps[0]: its input does not fit List a feed: subreddit must match pattern "^[A-Za-z0-9_]{2,21}$".');
  sub.settings.subreddit.sample = "Utrecht";
  sub.steps[0].input.limit = 0;
  assert.equal(await no(sub), "steps[0]: its input does not fit List a feed: limit must be >= 1.");

  assert.deepEqual(data(await e.call("widget.check", { widget: weather((w) => (w.when.rrule = "RRULE:freq=minutely;interval=20;byhour=7,8")) })).often, { freq: "minutely", interval: 20 });
  assert.deepEqual(data(await e.call("widget.check", { widget: copy("subreddit") })).fixedInputs, [
    { source: "reddit", operation: "feed.list", field: "sort", value: "hot" }, { source: "reddit", operation: "feed.list", field: "limit", value: 10 },
  ]);
  assert.deepEqual(data(await e.call("widget.check", { widget: copy("weather") })).fixedInputs, []);
  const listed = weather((w) => w.steps.push({ id: "again", source: "weather", operation: "forecast.now", input: { lat: { $from: "now", path: "humidity" }, lon: 5.1 } }));
  assert.deepEqual(data(await e.call("widget.check", { widget: listed })).fixedInputs, [{ source: "weather", operation: "forecast.now", field: "lon", value: 5.1 }]);
  e.connectionEngine.down = true;
  await e.connectionEngine.restart();
  assert.equal(refused(await e.call("widget.check", { widget: copy("weather") })).kind, "unavailable");
});

test("making a widget keeps the rules by the catalogue's kind of each source, as widget.check does: an open source refreshes every 30 minutes at most", async (t) => {
  const e = await withWidgets(t);
  e.connectionEngine.catalogue.push({ id: "weather", name: "Weather", kind: "open", category: "weather", added: true, operations: [] });
  const c = (await bareCanvas(e.call, "Ochtend"));
  const often = copy("weather");
  often.when.rrule = "RRULE:freq=minutely;interval=20";
  const why = refused(await e.call("widget.check", { widget: often }));
  assert.deepEqual([why.code, why.rule, why.limit], ["widget against the rules", "often", 30]);
  assert.deepEqual(refused(await e.call("widget.make", { widget: often, answers: {}, settings: { place: UTRECHT }, accounts: { weather: ACCOUNTS.weather.id }, timeZone: "UTC", canvases: [c.id] })), why);
});

test("making a widget: the person's answers, settings, language and accounts give its task, its tile and a placement, as a yes to a task proposal does", async (t) => {
  const e = await withWidgets(t);
  const c = (await bareCanvas(e.call, "Ochtend"));
  const make = (widget: object, more: object = {}) => e.call("widget.make", { widget, answers: {}, settings: { place: UTRECHT }, lang: "nl", accounts: { weather: ACCOUNTS.weather.id }, timeZone: "Europe/Amsterdam", canvases: [c.id], ...more });

  const made = data(await make(WIDGETS.weather));
  assert.deepEqual(made, {
    name: "Weer", next: made.next, tile: made.tile,
    placements: [{ id: made.placements[0].id, canvas: c.id, tile: made.tile, look: "standard", places: { wide: { x: 0, y: 0, w: 4, h: 4 }, medium: { x: 0, y: 0, w: 6, h: 6 }, narrow: { x: 0, y: 0, w: 8, h: 8 } } }],
  });
  assert.equal(typeof made.next, "number");
  assert.deepEqual(data(await e.call("library.list")).tiles.map((tl: any) => [tl.origin, tl.madeAt]), [[{ from: "gallery", widget: "weather", version: 1 }, e.clock.now()]], "from the gallery, by the file's id and version");
  const { task } = data(await e.call("task.get", { name: "Weer" }));
  assert.deepEqual([task.kind, task.accounts, task.when, task.what], [
    "fixed run", [ACCOUNTS.weather.id], { rrule: "FREQ=HOURLY", timeZone: "Europe/Amsterdam" },
    { steps: [{ id: "now", account: ACCOUNTS.weather.id, operation: "forecast.now", input: { lat: { $setting: "place", field: "latitude" }, lon: { $setting: "place", field: "longitude" } } }] },
  ]);
  assert.deepEqual(task.settings, { place: { kind: "place", label: "Plaats", value: UTRECHT } });
  assert.deepEqual(data(await e.call("tile.list")).tiles, [{
    id: made.tile, task: "Weer", origin: { from: "gallery", widget: "weather", version: 1 }, canvases: [c.id],
    view: { type: "col", gap: "sm", children: [
      { type: "text", role: "figure", value: { $from: "now", path: "temperature", as: "number", unit: "celsius" }, key: "value" },
      { type: "text", role: "meta", value: "{place.name}", key: "detail", lines: 2, priority: "low" },
    ] },
  }], "its setting's placeholder kept, filled when drawn");
  const inputs: unknown[] = [];
  e.connectionEngine.answerRead = ({ input }: { input: unknown }) => (inputs.push(input), { outcome: "verified", output: { at: "2026-11-22T08:00:00Z", temperature: 11.4, humidity: 80 } });
  const ran = data(await e.call("task.run", { name: "Weer" }));
  assert.deepEqual(ran.outcome, { kind: "done" }, JSON.stringify(ran));
  assert.deepEqual(inputs, [{ lat: 52.0908, lon: 5.1222 }], "the place's fields go into the read");
  const [placed] = data(await e.call("canvas.get", { id: c.id })).placements;
  assert.deepEqual(placed.tile.view.children.map((text: any) => text.parts), [[{ value: { as: "number", value: 11.4, unit: "celsius" } }], [{ text: "Utrecht" }]]);

  assert.equal(data(await make(copy("weather"), { lang: "nl-BE" })).name, "Weer 2");
  const sized = copy("weather");
  sized.size = { wide: { w: 4, h: 2 } };
  sized.look = "glass";
  const third = data(await make(sized, { lang: "pt-BR" }));
  assert.deepEqual([third.name, third.placements[0].look, third.placements[0].places.wide], ["Weather", "glass", { x: 8, y: 0, w: 4, h: 2 }]);
  assert.equal(data(await make(copy("weather"), { lang: undefined })).name, "Weather 2");

  assert.equal(data(await make(WIDGETS.inbox, { settings: {}, accounts: { gmail: ACCOUNTS.gmail.id } })).name, "Inbox van anna@example.com");
  assert.deepEqual(data(await e.call("tile.list")).tiles.at(-1).view.children.slice(1).map((text: any) => text.value), ["ongelezen", "in je inbox"]);
  assert.equal(data(await make(copy("news"), { answers: { feed: FEED }, settings: {}, accounts: { feeds: ACCOUNTS.feeds.id } })).name, "Nieuws van nos.nl");
  assert.equal(data(await make(copy("subreddit"), { settings: { subreddit: "Utrecht" }, accounts: { reddit: ACCOUNTS.reddit.id } })).name, "A subreddit");
  const sub = data(await e.call("task.get", { name: "A subreddit" })).task;
  assert.deepEqual([sub.what.steps[0].input, sub.settings.subreddit.value], [{ subreddit: { $setting: "subreddit" }, sort: "hot", limit: 10 }, "Utrecht"]);
});

test("making refuses, before anything is saved, answers, settings, accounts and canvases that do not fit", async (t) => {
  const e = await withWidgets(t);
  const c = (await bareCanvas(e.call, "Ochtend"));
  const no = async (widget: object, more: object) => {
    const error = refused(await e.call("widget.make", {
      widget, answers: {}, settings: { place: UTRECHT }, accounts: { weather: ACCOUNTS.weather.id }, timeZone: "Europe/Amsterdam", canvases: [c.id], ...more,
    }));
    return error.code === "widget cannot make" ? error.detail : error.code === "task invalid" ? `task invalid: ${error.detail}` : error.message;
  };
  const weather = copy("weather");
  assert.equal(await no(weather, { settings: {} }), 'It needs a value for "Place" (settings.place).');
  assert.equal(await no(weather, { answers: { town: "Zeist" } }), 'It asks nothing named "town".');
  assert.equal(await no(weather, { answers: { place: UTRECHT }, settings: {} }), 'It asks nothing named "place".');
  assert.equal(await no(weather, { settings: { place: UTRECHT, town: "Zeist" } }), 'It has no setting named "town".');
  assert.equal(await no(weather, { settings: { place: { ...UTRECHT, latitude: 91 } } }), 'settings.place is a place as the source places gives it: { "name", "region", "country", "latitude", "longitude" }.');
  assert.equal(await no(weather, { settings: { place: "Utrecht" } }), 'settings.place is a place as the source places gives it: { "name", "region", "country", "latitude", "longitude" }.');
  assert.equal(await no(weather, { accounts: {} }), "It reads weather: accounts.weather names the account to read it with.");
  assert.equal(await no(weather, { accounts: { weather: ACCOUNTS.weather.id, gmail: ACCOUNTS.gmail.id } }), "It reads no gmail: accounts names only the sources its steps read (weather).");
  assert.equal(await no(weather, { accounts: { weather: "acc-nope" } }), 'accounts.weather: the connection engine has no account "acc-nope".');
  assert.equal(await no(weather, { accounts: { weather: ACCOUNTS.gmail.id } }), 'accounts.weather: the account "acc-gmail" is one of gmail, not of weather.');
  assert.equal(await no(copy("news"), { answers: { feed: "https://example.org/other.xml" }, settings: {}, accounts: { feeds: ACCOUNTS.feeds.id } }),
    "accounts.feeds: the account's settings are not the ones the answers give; add a connection with those settings first.");
  assert.equal(await no(copy("news"), { answers: { feed: "http://example.org/feed.xml" }, settings: {}, accounts: { feeds: ACCOUNTS.feeds.id } }),
    "answers.feed is a whole https address, with no name, password or # part.");
  assert.equal(await no(copy("subreddit"), { settings: { subreddit: "r/Utrecht" }, accounts: { reddit: ACCOUNTS.reddit.id } }),
    'A setting does not fit steps[0].input.subreddit: subreddit must match pattern "^[A-Za-z0-9_]{2,21}$".');
  assert.equal(await no(copy("subreddit"), { settings: { subreddit: " " }, accounts: { reddit: ACCOUNTS.reddit.id } }), 'It needs a value for "Subreddit" (settings.subreddit).');
  assert.equal(await no(weather, { timeZone: "Mars/Olympus" }), "task invalid: when.timeZone is not a time zone the engine knows; use one such as Europe/Amsterdam.");
  assert.deepEqual(refused(await e.call("widget.make", { widget: weather, answers: {}, settings: { place: UTRECHT }, accounts: { weather: ACCOUNTS.weather.id }, timeZone: "UTC", canvases: [c.id, 9] })),
    { kind: "not found", message: "There is no canvas 9." });
  assert.deepEqual(data(await e.call("task.list")).tasks, [], "no task");
  assert.deepEqual(data(await e.call("tile.list")).tiles, [], "no tile");
});

test("making is one write: a store that fails at the last of it, the placements, keeps no task, tile or schedule; made again, it is the first", async (t) => {
  const e = await withWidgets(t);
  const c = (await bareCanvas(e.call, "Ochtend"));
  const make = () => e.call("widget.make", { widget: copy("weather"), answers: {}, settings: { place: UTRECHT }, lang: "nl", accounts: { weather: ACCOUNTS.weather.id }, timeZone: "Europe/Amsterdam", canvases: [c.id] });
  const db = new DatabaseSync(homePaths(e.home).database, { timeout: 5000 });
  t.after(() => db.close());
  db.exec("create trigger full before insert on placements begin select raise(abort, 'the disk is full'); end");
  assert.equal((await make()).ok, false);
  assert.deepEqual(data(await e.call("task.list")).tasks, [], "no task");
  assert.deepEqual(data(await e.call("library.list")).tiles, [], "no tile");
  assert.deepEqual(db.prepare("select task from schedules").all(), [], "no schedule");
  db.exec("drop trigger full");
  assert.equal(data(await make()).name, "Weer", "not a second name: the first is not there");
});

test("a making that fails starts no run inside its write: a task due meanwhile runs once, after it, and the log keeps that run", async (t) => {
  const e = await withWidgets(t);
  const c = (await bareCanvas(e.call, "Ochtend"));
  const make = () => e.call("widget.make", { widget: copy("weather"), answers: {}, settings: { place: UTRECHT }, lang: "nl", accounts: { weather: ACCOUNTS.weather.id }, timeZone: "Europe/Amsterdam", canvases: [c.id] });
  const { name } = data(await make());
  const runs = async () => data(await e.call("run.list", { task: name, limit: 10 })).runs as any[];
  assert.deepEqual(await runs(), [], "not yet due");
  e.clock.late(60 * 60_000);
  const db = new DatabaseSync(homePaths(e.home).database, { timeout: 5000 });
  t.after(() => db.close());
  db.exec("create trigger full before insert on placements begin select raise(abort, 'the disk is full'); end");
  assert.equal((await make()).ok, false);
  await until(async () => (await runs()).some((r) => r.outcome !== null), "the due run to end");
  const ended = await runs();
  assert.equal(ended.length, 1);
  assert.equal(ended[0].trigger, "schedule");
  assert.equal(e.connectionEngine.tokens.length, 1, "one run: none begun inside the write and lost from the log with it");
});

test("making again with the same attempt gives back what that attempt made, also sent twice at once; another key makes another; a key whose making failed makes", async (t) => {
  const e = await withWidgets(t);
  const c = (await bareCanvas(e.call, "Ochtend"));
  const make = (attempt: string) => e.call("widget.make", { widget: copy("weather"), answers: {}, settings: { place: UTRECHT }, lang: "nl", accounts: { weather: ACCOUNTS.weather.id }, timeZone: "Europe/Amsterdam", canvases: [c.id], attempt });
  const KEY = "3f2b9c1e-6a4d-4e8b-9f0a-1c2d3e4f5a6b";
  const first = data(await make(KEY));
  e.clock.advance(60_000);
  assert.deepEqual(data(await make(KEY)), first, "the same answer, the answer the lost one was");
  assert.deepEqual(data(await e.call("task.list")).tasks.map((x: any) => x.name), ["Weer"]);
  assert.equal(data(await e.call("library.list")).tiles.length, 1);

  const [a, b] = await Promise.all([make("two-at-once-0000000001"), make("two-at-once-0000000001")]);
  assert.deepEqual(data(a), data(b));
  assert.deepEqual(data(await e.call("task.list")).tasks.map((x: any) => x.name), ["Weer", "Weer 2"], "one more, not two");

  const db = new DatabaseSync(homePaths(e.home).database, { timeout: 5000 });
  t.after(() => db.close());
  db.exec("create trigger full before insert on placements begin select raise(abort, 'the disk is full'); end");
  assert.equal((await make("failed-first-0000000001")).ok, false);
  db.exec("drop trigger full");
  assert.equal(data(await make("failed-first-0000000001")).name, "Weer 3", "nothing kept for the key of a making that failed");
  assert.equal(refused(await make("short")).kind, "bad request", "a key of 16 to 64 letters, digits, - and _");
});

test("the widget schema names the engine's own lists: its blocks, photos and units", () => {
  const d = WIDGET_SCHEMA.definitions;
  assert.deepEqual(d.block.properties.type.enum, Object.keys(BLOCKS).filter((b) => b !== "button" && b !== "ask" && b !== "input"), "a gallery widget only reads (W8), and has no text field");
  assert.deepEqual(d.block.properties.tap.anyOf[0], { const: "open" }, "and has no tap that runs");
  assert.equal(Object.hasOwn(d.tile.properties, "kind"), false, "and holds no text widget (D27)");
  assert.deepEqual([WIDGET_SCHEMA.properties.wall.enum, d.block.properties.photo.enum], [PHOTOS, PHOTOS]);
  assert.deepEqual(d.unit.enum, UNITS);
  assert.equal(d.stepId.pattern, TASK_SCHEMA.definitions.callStep.properties.id.pattern);
  assert.equal(TASK_SCHEMA.definitions.listStep.properties.id.pattern, TASK_SCHEMA.definitions.callStep.properties.id.pattern);
  assert.equal(WIDGET_SCHEMA.properties.steps.maxItems, TASK_SCHEMA.definitions.steps.maxItems);
});

test("a widget file with parts turned off makes a widget that keeps them (P46)", async (t) => {
  const e = await withWidgets(t);
  const c = (await bareCanvas(e.call, "Ochtend"));
  const file = copy("weather");
  file.tile.view.children[DETAIL].slot = "Plaats";
  file.tile.hidden = ["Plaats"];
  const made = data(await e.call("widget.make", { widget: file, timeZone: "Europe/Amsterdam", canvases: [c.id], lang: "nl", answers: {}, settings: { place: UTRECHT }, accounts: { weather: ACCOUNTS.weather.id } }));
  assert.deepEqual(data(await e.call("tile.list")).tiles.find((x: any) => x.id === made.tile).hidden, ["Plaats"]);
});

test("widget.check knows a gallery MCP entry's typed reads from the catalogue before its server is added, as a source with a sign-in", async (t) => {
  const e = await withWidgets(t, OPERATIONS);
  e.connectionEngine.mcpCatalogue.push({ id: "trello", name: "Trello", category: "work", address: "https://mcp.trello.com/v1", about: "Connects your assistant to your Trello boards.", added: false,
    operations: [{ id: "cards.board", title: "A board's cards", effect: "read" }] });
  const widget = {
    format: 6, id: "trello-board", version: 1, group: "work", wall: "misty-forest", name: "A board", line: "A Trello board's lists. Every 30 minutes.", taskName: "A board",
    when: { rrule: "FREQ=MINUTELY;INTERVAL=30" }, steps: [{ id: "cards", source: "trello", operation: "cards.board", input: { boardIdOrUrl: "https://trello.com/b/Wr7kQ2pX" } }],
    tile: { label: "Board", view: { type: "text", role: "title", value: { $from: "cards", path: "board.name" } } },
    size: { wide: { w: 2, h: 2 }, medium: { w: 3, h: 3 }, narrow: { w: 4, h: 4 } }, sample: { cards: { board: { name: "Website relaunch" } } },
  };
  assert.deepEqual(data(await e.call("widget.check", { widget })).sources, [{ id: "trello", added: false, signIn: true, checked: "when added" }]);
});

const AMSTERDAM = { name: "Amsterdam", region: "Noord-Holland", country: "Nederland", latitude: 52.3728, longitude: 4.8936 };
const replacing = async (t: Parameters<typeof withWidgets>[0]) => {
  const e = await withWidgets(t);
  const c = await bareCanvas(e.call, "Ochtend");
  const make = (widget: object, more: object = {}) => e.call("widget.make", {
    widget, answers: {}, settings: { place: UTRECHT }, lang: "nl", accounts: { weather: ACCOUNTS.weather.id }, timeZone: "Europe/Amsterdam", canvases: [c.id], ...more,
  });
  const newer = (change: (w: any) => void = () => {}) => {
    const w = copy("weather");
    w.version = 2;
    w.tile.view.children[DETAIL].value = "Near {place.name}";
    change(w);
    return w;
  };
  const shown = async () => data(await e.call("tile.list")).tiles.map((tl: any) => ({ id: tl.id, task: tl.task, origin: tl.origin, detail: tl.view.children?.[DETAIL].value ?? tl.view.value, canvases: tl.canvases }));
  const tasksNow = async () => data(await e.call("task.list")).tasks.map((x: any) => [x.name, x.on, x.paused]);
  return { e, c, make, newer, shown, tasksNow };
};

test("a newer version of a gallery widget takes the place of its tile: the same tile, placements and look, its task under the same name with the new settings, the old task gone", async (t) => {
  const { e, c, make, newer, shown, tasksNow } = await replacing(t);
  const glass = copy("weather");
  glass.look = "glass";
  const made = data(await make(glass));
  data(await e.call("task.run", { name: "Weer" }));
  assert.equal(data(await e.call("result.get", { task: "Weer" })).run, 1);

  const again = data(await make(newer(), { settings: { place: AMSTERDAM }, canvases: [], replaces: made.tile }));
  assert.deepEqual(again, { name: "Weer", next: again.next, tile: made.tile, placements: made.placements }, "the same tile, in the same places, with the same look");
  assert.deepEqual(await shown(), [{ id: made.tile, task: "Weer", origin: { from: "gallery", widget: "weather", version: 2 }, detail: "Near {place.name}", canvases: [c.id] }]);
  assert.deepEqual(await tasksNow(), [["Weer", true, null]], "one task, on as it was");
  assert.deepEqual(data(await e.call("task.get", { name: "Weer" })).task.settings.place.value, AMSTERDAM);
  assert.equal(refused(await e.call("result.get", { task: "Weer" })).kind, "not found", "the old task's result went with it");

  const inputs: unknown[] = [];
  e.connectionEngine.answerRead = ({ input }: { input: unknown }) => (inputs.push(input), { outcome: "verified", output: { at: "2026-11-22T08:00:00Z", temperature: 9.5, humidity: 70 } });
  data(await e.call("task.run", { name: "Weer" }));
  assert.deepEqual(inputs, [{ lat: 52.3728, lon: 4.8936 }]);
  const [placed] = data(await e.call("canvas.get", { id: c.id })).placements;
  assert.deepEqual(placed.tile.view.children[DETAIL].parts, [{ text: "Near Amsterdam" }]);
});

test("taking a newer version keeps a task switched off by hand off by hand", async (t) => {
  const { e, make, newer, tasksNow } = await replacing(t);
  const made = data(await make(copy("weather")));
  data(await e.call("task.off", { name: "Weer" }));
  assert.deepEqual(await tasksNow(), [["Weer", false, "by hand"]]);
  data(await make(newer(), { canvases: [], replaces: made.tile }));
  assert.deepEqual(await tasksNow(), [["Weer", false, "by hand"]]);
});

test("a newer version in the place of a tile whose task another tile shows too: that task stays for the other, the new one gets a free name, on without a run inside the write", async (t) => {
  const { e, c, make, newer, shown, tasksNow } = await replacing(t);
  const made = data(await make(copy("weather")));
  const view = data(await e.call("tile.list")).tiles[0].view;
  const other = data(await e.call("tile.add", { tile: { task: "Weer", view } })).tile.id;
  data(await e.call("placement.add", { tile: other, canvases: [c.id] }));

  const answer = e.connectionEngine.answerRead;
  let go: (() => void) | undefined;
  e.connectionEngine.answerRead = (call: any) => new Promise((resolve) => (go = () => resolve(answer(call) as any)));
  const running = e.call("task.run", { name: "Weer" });
  await until(() => go !== undefined, "the run's read");
  assert.deepEqual(refused(await make(newer(), { canvases: [], replaces: made.tile })), { kind: "refused", code: "task running", task: "Weer" }, "also while the task it shares runs");
  e.connectionEngine.answerRead = answer;
  go!();
  data(await running);

  const again = data(await make(newer(), { canvases: [], replaces: made.tile }));
  assert.deepEqual([again.name, again.tile], ["Weer 2", made.tile]);
  assert.deepEqual(await shown(), [
    { id: made.tile, task: "Weer 2", origin: { from: "gallery", widget: "weather", version: 2 }, detail: "Near {place.name}", canvases: [c.id] },
    { id: other, task: "Weer", origin: null, detail: "{place.name}", canvases: [c.id] },
  ]);
  assert.deepEqual(await tasksNow(), [["Weer", true, null], ["Weer 2", true, null]], "on, as its tile stands on a canvas");
  assert.deepEqual(data(await e.call("run.list", { task: "Weer 2", limit: 10 })).runs, [], "no run inside the write: the client runs it, as after adding");
});

test("taking a newer version keeps a task switched off by hand in the Library off by hand, and takes only a newer version", async (t) => {
  const { e, c, make, newer, tasksNow } = await replacing(t);
  const made = data(await make(copy("weather")));
  data(await e.call("task.off", { name: "Weer" }));
  const [placement] = made.placements;
  data(await e.call("placement.remove", { id: placement.id }));
  data(await make(newer(), { canvases: [], replaces: made.tile }));
  assert.deepEqual(await tasksNow(), [["Weer", false, "by hand"]]);
  data(await e.call("placement.add", { tile: made.tile, canvases: [c.id] }));
  assert.deepEqual(await tasksNow(), [["Weer", false, "by hand"]], "placed again, it stays off");
  for (const version of [2, 1]) {
    assert.deepEqual(refused(await make(newer((w) => (w.version = version)), { canvases: [], replaces: made.tile })), {
      kind: "invalid", code: "widget cannot make", detail: `Widget ${made.tile} shows version 2 of "weather": only a newer version takes its place.`,
    });
  }
});

test("taking a newer version is refused while the old task runs, and changes nothing", async (t) => {
  const { e, make, newer, shown, tasksNow } = await replacing(t);
  const made = data(await make(copy("weather")));
  const before = [await shown(), await tasksNow()];
  const ce = e.connectionEngine;
  const answer = ce.answerRead;
  let go: (() => void) | undefined;
  ce.answerRead = (call: any) => new Promise((resolve) => (go = () => resolve(answer(call) as any)));
  const running = e.call("task.run", { name: "Weer" });
  await until(() => go !== undefined, "the run's read");
  assert.deepEqual(refused(await make(newer(), { canvases: [], replaces: made.tile })), { kind: "refused", code: "task running", task: "Weer" });
  ce.answerRead = answer;
  go!();
  data(await running);
  assert.deepEqual([await shown(), await tasksNow()], before);
});

test("a newer version takes the place only of a tile made from that widget in the gallery; with replaces it is put on no canvas of its own", async (t) => {
  const { e, c, make, newer, shown, tasksNow } = await replacing(t);
  const made = data(await make(copy("weather")));
  const byHand = data(await e.call("tile.add", { tile: { task: "Weer", view: { type: "text", role: "title", value: "Het weer" } } })).tile.id;
  const before = [await shown(), await tasksNow()];
  const other = newer((w) => (w.id = "weather-plus"));
  assert.deepEqual(refused(await make(other, { canvases: [], replaces: made.tile })), {
    kind: "invalid", code: "widget cannot make", detail: `Widget ${made.tile} was not made from the widget "weather-plus" of the gallery, so this one cannot take its place.`,
  });
  assert.deepEqual(refused(await make(newer(), { canvases: [], replaces: byHand })), {
    kind: "invalid", code: "widget cannot make", detail: `Widget ${byHand} was not made from the widget "weather" of the gallery, so this one cannot take its place.`,
  });
  assert.deepEqual(refused(await make(newer(), { replaces: made.tile })),
    { kind: "bad request", message: "The input of widget.make does not match its schema: /canvases must NOT have more than 0 items." });
  assert.deepEqual(refused(await make(newer(), { canvases: [] })),
    { kind: "bad request", message: "The input of widget.make does not match its schema: /canvases must NOT have fewer than 1 items." }, "a new widget goes on at least one canvas");
  assert.equal(refused(await make(newer(), { canvases: [], replaces: 999 })).kind, "not found");
  assert.deepEqual([await shown(), await tasksNow()], before, "nothing changed");
  assert.deepEqual(data(await e.call("canvas.get", { id: c.id })).placements.map((p: any) => p.tile.id ?? p.tile), [made.tile]);
});

test("a header label edited while a newer version of its gallery widget is checked is not overwritten: the replacement is refused", async (t) => {
  const { e, make, newer } = await replacing(t);
  const withLabel = copy("weather");
  withLabel.tile.label = "Weather";
  const made = data(await make(withLabel));
  const original = data(await e.call("tile.list")).tiles.find((tl: any) => tl.id === made.tile);
  const ops = e.connectionEngine.operations;
  let seen = 0;
  let paused!: () => void;
  const hit = new Promise<void>((resolve) => (paused = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  Object.defineProperty(e.connectionEngine, "operations", {
    configurable: true,
    get() {
      seen++;
      if (seen === 2) {
        paused();
        return gate.then(() => ops);
      }
      return ops;
    },
  });
  const replacingNow = make(newer((w) => (w.tile.label = "Weather v2")), { canvases: [], replaces: made.tile });
  try {
    await hit;
    data(await e.call("tile.edit", { id: made.tile, tile: { task: original.task, label: "My own label", view: original.view } }));
  } finally {
    release();
  }
  assert.equal(refused(await replacingNow).kind, "refused", "refused instead of overwriting the edited label");
  const after = data(await e.call("tile.list")).tiles.find((tl: any) => tl.id === made.tile);
  assert.equal(after.label, "My own label");
  assert.equal(after.origin.version, 1);
});

test("format 12 any-slot widgets check against matching catalogue sources and make onto both Gmail and IMAP accounts", async (t) => {
  const e = await withWidgets(t);
  const c = await bareCanvas(e.call, "Mail");
  const imapAccount = {
    id: "acc-imap",
    source: "imap",
    kind: "imap",
    name: "alice@fastmail.com",
    addedAt: "2026-12-10T10:00:00Z",
    settings: { imapHost: "imap.fastmail.com", imapPort: 993, smtpHost: "smtp.fastmail.com", smtpPort: 465 },
  };
  e.connectionEngine.accounts.push(imapAccount);
  const gmailOps = (e.connectionEngine.operations as Array<Record<string, unknown>>).filter((o) => o.source === "gmail");
  for (const op of gmailOps) {
    e.connectionEngine.operations.push({ ...op, source: "imap", on: ["acc-imap"] });
  }
  e.connectionEngine.catalogue.push(
    { id: "gmail", name: "Gmail", kind: "signed-in", category: "mail", implements: ["mail"], added: true, operations: [] },
    { id: "imap", name: "Mail (IMAP)", kind: "imap", category: "mail", implements: ["mail"], added: true, operations: [] },
  );

  const anyInbox = copy("inbox");
  anyInbox.format = 12;
  anyInbox.any = { mail: "mail" };
  anyInbox.name = "Inbox";
  anyInbox.taskName = "Inbox of {account.mail}";
  anyInbox.i18n.nl.taskName = "Inbox van {account.mail}";
  anyInbox.steps = anyInbox.steps.map((s: any) => ({ ...s, source: "mail" }));

  const checked = data(await e.call("widget.check", { widget: anyInbox }));
  assert.equal(checked.sources.length, 1);
  assert.equal(checked.sources[0].id, "mail");
  assert.equal(checked.sources[0].any, "mail");
  assert.deepEqual(checked.sources[0].matching, ["gmail", "imap"]);
  assert.equal(checked.sources[0].added, true);

  const madeImap = data(await e.call("widget.make", {
    widget: anyInbox, answers: {}, settings: {}, accounts: { mail: imapAccount.id }, timeZone: "UTC", canvases: [c.id],
  }));
  assert.equal(madeImap.name, "Inbox of alice@fastmail.com");
  const imapTask = data(await e.call("task.get", { name: madeImap.name })).task;
  assert.deepEqual(imapTask.accounts, ["acc-imap"]);
  assert.equal(imapTask.what.steps[0].account, "acc-imap");

  const madeGmail = data(await e.call("widget.make", {
    widget: anyInbox, answers: {}, settings: {}, accounts: { mail: ACCOUNTS.gmail.id }, timeZone: "UTC", canvases: [c.id],
  }));
  assert.equal(madeGmail.name, "Inbox of anna@example.com");

  const bad = refused(await e.call("widget.make", {
    widget: anyInbox, answers: {}, settings: {}, accounts: { mail: ACCOUNTS.weather.id }, timeZone: "UTC", canvases: [c.id],
  }));
  assert.equal(bad.code, "widget cannot make");
});
