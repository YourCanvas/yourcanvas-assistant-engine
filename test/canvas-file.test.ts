import assert from "node:assert/strict";
import { test } from "node:test";
import { conversationPrompt, questionPrompt } from "../src/prompt.ts";
import { instructions } from "../src/roles.ts";
import { data, FIGURE, refused, ROWS, withCanvas } from "./support/canvas.ts";
import { until } from "./support/engine.ts";
import { EXIF_MARK, jpeg } from "./support/jpeg.ts";
import { account, MAIL, read, REDDIT } from "./support/task.ts";

const upload = (w = 800, h = 600) => ({ upload: jpeg(w, h, { exif: true }).toString("base64") });
const text = (parts: unknown[]) => ({ task: null, kind: "text", view: { type: "col", gap: "xs", children: [{ type: "text", role: "body", parts, key: "big" }] } });
const PLACES = (i: number) => ({ wide: { x: 0, y: i * 4, w: 4, h: 4 }, medium: { x: 0, y: i * 6, w: 6, h: 6 }, narrow: { x: 0, y: i * 8, w: 8, h: 8 } });

test("an own photo as a canvas's wall: kept at home encoded again, given by its id, gone with the last canvas that shows it", async (t) => {
  const e = await withCanvas(t);
  const canvas = data(await e.call("canvas.add", { name: "Ochtend", wall: upload(), purpose: "personal" })).canvas;
  assert.equal(canvas.purpose, "personal");
  const own = canvas.wall.own;
  assert.equal(typeof own, "number");
  const photo = data(await e.call("wall.get", { id: own }));
  assert.deepEqual([photo.type, photo.width, photo.height], ["image/jpeg", 800, 600]);
  assert.ok(!Buffer.from(photo.photo, "base64").includes(Buffer.from(EXIF_MARK)), "nothing of the original's metadata");

  const other = data(await e.call("canvas.add", { name: "Werk" })).canvas;
  assert.equal(other.purpose, null);
  assert.equal(refused(await e.call("canvas.style", { id: other.id, wall: { own } })).code, "wall invalid", "another canvas's photo only by upload");
  assert.equal(refused(await e.call("canvas.add", { name: "Avond", wall: { own } })).code, "wall invalid");
  assert.equal(refused(await e.call("canvas.add", { name: "Avond", wall: { upload: Buffer.from("not a photo").toString("base64") } })).code, "wall invalid");
  assert.deepEqual(data(await e.call("canvas.style", { id: canvas.id, wall: { own }, text: "#14151a" })).canvas.wall, { own }, "its own stays");

  assert.deepEqual(data(await e.call("canvas.style", { id: canvas.id, wall: { photo: "denali" } })).canvas.wall, { photo: "denali" });
  assert.equal(refused(await e.call("wall.get", { id: own })).kind, "not found", "gone with its last canvas");
  const again = data(await e.call("canvas.style", { id: canvas.id, wall: upload(640, 400) })).canvas.wall.own;
  assert.ok(again > own, "an id is never used again");
  data(await e.call("canvas.remove", { id: canvas.id }));
  assert.equal(refused(await e.call("wall.get", { id: again })).kind, "not found");
});

test("where the person wakes up: one city per home, trimmed; the assistant is told it, and what the canvas it sees is for", async (t) => {
  const e = await withCanvas(t);
  assert.deepEqual(data(await e.call("city.get")), { city: null });
  assert.deepEqual(data(await e.call("city.set", { city: "  Utrecht " })), { city: "Utrecht" });
  assert.deepEqual(data(await e.call("city.get")), { city: "Utrecht" });
  assert.deepEqual(refused(await e.call("city.set", { city: "   " })), { kind: "invalid", code: "city invalid", max: 100 });
  assert.equal(refused(await e.call("city.set", { city: "a\nb" })).code, "city invalid");
  assert.deepEqual(data(await e.call("city.set", { city: null })), { city: null });

  assert.match(instructions("conversation", "Daan", "Utrecht"), /The person wakes up in Utrecht: where they live or "here" is there/);
  assert.doesNotMatch(instructions("conversation", "Daan"), /wakes up/);
  assert.match(conversationPrompt({ text: "Hoi", accounts: [], seen: { name: "Werk", purpose: "business" } }), /## The canvas they see\n\n"Werk", for their work/);
  assert.match(conversationPrompt({ text: "Hoi", accounts: [], seen: { name: "Ochtend", purpose: null } }), /"Ochtend"\.\n$/);
});

async function exported(t: Parameters<typeof withCanvas>[0]) {
  const e = await withCanvas(t);
  const canvas = data(await e.call("canvas.add", { name: "Ochtend", wall: upload(), purpose: "both" })).canvas;
  const figure = await e.place(canvas.id, (await e.tile(FIGURE)).id);
  await e.place(canvas.id, (await e.tile(ROWS)).id);
  const greeting = data(await e.call("canvas.get", { id: canvas.id })).placements.find((p: any) => p.tile.kind === "text");
  data(await e.call("tile.edit", { id: greeting.tile.id, tile: text([{ widget: { placement: figure.id, field: "value" } }, " mails"]) }));
  const { file, left } = data(await e.call("canvas.export", { id: canvas.id }));
  return { e, canvas, file, left };
}

test("a canvas as a file: its widgets, places, wall and tasks, the sources as slots; never an account, a name, a result or a check's memory", async (t) => {
  const { file, left } = await exported(t);
  assert.equal(left, 0);
  assert.deepEqual([file.yourcanvas, file.version, file.canvas.name, file.canvas.purpose, file.canvas.text], ["canvas", 1, "Ochtend", "both", "#ffffff"]);
  assert.ok(typeof file.canvas.wall.own === "string" && file.canvas.wall.own.length > 100, "the own photo in it");
  assert.deepEqual(file.accounts, { a1: { source: "webmail" } });
  assert.equal(file.tasks.length, 1, "the task two widgets show, once");
  assert.deepEqual([file.tasks[0].name, file.tasks[0].accounts, file.tasks[0].what.steps.map((s: any) => s.account)], ["mail", ["a1"], ["a1", "a1"]]);
  assert.equal("on" in file.tasks[0], false);
  assert.equal(file.widgets.length, 3);
  const words = JSON.stringify(file);
  for (const never of [MAIL, "test mailbox", "SUBJECT-bank", "bank@example.org", "madeAt", "origin"]) assert.ok(!words.includes(never), never);
  const figure = file.widgets.find((w: any) => w.tile.view.children?.[0]?.role === "figure");
  const greeting = file.widgets.find((w: any) => w.tile.kind === "text");
  assert.deepEqual(greeting.tile.view.children[0].parts[0], { widget: { placement: figure.id, field: "value" } }, "by the file's own ids");
  assert.equal(greeting.tile.task, null);
  assert.equal(figure.tile.task, 0);
});

test("importing a file makes a new canvas: names numbered, values from other widgets kept, a task that reads only on and read once", async (t) => {
  const { e, canvas, file } = await exported(t);
  const runs = data(await e.call("run.list", {})).runs.length;
  const made = data(await e.call("canvas.import", { file }));
  assert.deepEqual(made.tasks, [{ name: "mail 2", on: true, needs: [] }]);
  assert.deepEqual([made.canvas.name, made.canvas.purpose, made.canvas.position], ["Ochtend", "both", 1]);
  assert.notEqual(made.canvas.wall.own, canvas.wall.own, "its photo kept again, as a photo of its own");
  data(await e.call("wall.get", { id: made.canvas.wall.own }));
  const placements = data(await e.call("canvas.get", { id: made.canvas.id })).placements;
  assert.equal(placements.length, 3, "no greeting of its own beside the file's");
  const greeting = placements.find((p: any) => p.tile.kind === "text");
  const figure = placements.find((p: any) => p.tile.view.children?.[0]?.role === "figure");
  assert.deepEqual(greeting.tile.view.children[0].parts[0], { widget: { placement: figure.id, field: "value" } });
  assert.deepEqual(placements.map((p: any) => JSON.stringify(p.places)).sort(), file.widgets.map((w: any) => JSON.stringify(w.places)).sort(), "at the file's places");
  await until(async () => data(await e.call("run.list", {})).runs.length > runs, "one read of the new task");
  assert.equal(data(await e.call("run.list", {})).runs[0].task, "mail 2");
});

test("a file is refused in a code: not one, of a later format, too large, a slot no task reads, widgets that overlap, a value from a widget not in it, a server", async (t) => {
  const { e, file } = await exported(t);
  const code = async (given: unknown) => refused(await e.call("canvas.import", { file: given }));
  assert.equal((await code({ hello: 1 })).code, "canvas file invalid");
  assert.deepEqual(await code({ ...file, version: 2 }), { kind: "invalid", code: "canvas file newer", version: 2 });
  assert.equal((await code({ ...file, canvas: { ...file.canvas, wall: { own: "A".repeat(960_000) } } })).code, "canvas file too large");
  assert.match((await code({ ...file, accounts: { ...file.accounts, a2: { source: "reddit" } } })).detail, /accounts\.a2 is read by no task/);
  const overlap = structuredClone(file);
  overlap.widgets[1].places = overlap.widgets[0].places;
  assert.match((await code(overlap)).detail, /overlap/);
  const lost = structuredClone(file);
  lost.widgets = lost.widgets.filter((w: any) => w.tile.view.children?.[0]?.role !== "figure");
  assert.match((await code(lost)).detail, /takes a value from widget/);
  const server = structuredClone(file);
  server.accounts.a1.source = "mcp:files";
  assert.equal((await code(server)).code, "canvas file invalid");
  const unshown = structuredClone(file);
  unshown.tasks.push({ ...unshown.tasks[0], name: "spare" });
  assert.match((await code(unshown)).detail, /shown by no widget/);
  const misfit = structuredClone(file);
  misfit.widgets.find((w: any) => w.tile.view.children?.[0]?.role === "figure").tile.view.children[0].value.path = "nothing";
  assert.equal((await code(misfit)).code, "canvas file does not fit");
  assert.equal(data(await e.call("canvas.list")).canvases.length, 1, "nothing made");
});

test("a source with no account here: its task comes in off, says what it needs, and task.reconnect then reads the account added", async (t) => {
  const { e, file } = await exported(t);
  const away = structuredClone(file);
  away.accounts.a1.source = "mailbox";
  const made = data(await e.call("canvas.import", { file: away }));
  assert.deepEqual(made.tasks, [{ name: "mail 2", on: false, needs: ["mailbox"] }]);
  const { task } = data(await e.call("task.get", { name: "mail 2" }));
  const [gone] = task.accounts;
  assert.notEqual(gone, MAIL);
  const figure = data(await e.call("canvas.get", { id: made.canvas.id })).placements.find((p: any) => p.tile.task === "mail 2");
  assert.deepEqual([figure.tile.source, figure.tile.paused], [[{ account: gone, source: "mailbox", name: null }], "by hand"]);

  const NEW = "5b5b5b5b-1111-4222-8333-444455556666";
  e.connectionEngine.accounts.push(account(NEW, "mailbox", "new mailbox"));
  e.connectionEngine.operations.push({ ...read("mailbox", "inbox.count", [NEW]) }, { ...read("mailbox", "inbox.list", [NEW]) });
  data(await e.call("task.reconnect", { name: "mail 2", from: gone, to: NEW }));
  assert.equal(data(await e.call("task.get", { name: "mail 2" })).task.on, true, "it reads only, on accounts all there: on");
});

test("one slot, two accounts that fit: it is bound to neither; a task that acts or uses AI comes in off", async (t) => {
  const e = await withCanvas(t);
  const SECOND = "6c6c6c6c-2222-4333-8444-555566667777";
  e.connectionEngine.accounts.push(account(SECOND, "webmail", "second mailbox"));
  for (const o of e.connectionEngine.operations as any[]) if (o.source === "webmail") o.on = [...o.on, SECOND];
  e.connectionEngine.operations.push({ ...read("webmail", "mail.archive", [MAIL, SECOND]), effect: "action" });
  await e.listed();
  const tile = (task: number) => ({ task, view: { type: "text", role: "body", value: "Post", key: "x" } });
  const file = {
    yourcanvas: "canvas", version: 1, canvas: { name: "Gedeeld", purpose: null, wall: { colour: "#2b423c" }, text: "#ffffff" },
    accounts: { a1: { source: "webmail" }, a2: { source: "reddit" } },
    tasks: [
      { name: "two mailboxes", kind: "fixed run", accounts: ["a1"], when: "by hand", what: { steps: [{ id: "inbox", account: "a1", operation: "inbox.list" }] } },
      { name: "archive", kind: "fixed run", accounts: ["a2"], when: "by hand", what: { steps: [{ id: "feed", account: "a2", operation: "feed.list" }] } },
      { name: "agent", kind: "agent run", accounts: ["a2"], when: "by hand", what: { prompt: "Vat samen." } },
    ],
    widgets: [{ id: 1, look: "standard", places: PLACES(0), tile: tile(0) }, { id: 2, look: "standard", places: PLACES(1), tile: tile(1) }, { id: 3, look: "standard", places: PLACES(2), tile: tile(2) }],
  };
  const made = data(await e.call("canvas.import", { file }));
  assert.deepEqual(made.tasks, [
    { name: "two mailboxes", on: false, needs: ["webmail"] },
    { name: "archive", on: true, needs: [] },
    { name: "agent", on: false, needs: [] },
  ]);
  const acts = structuredClone(file);
  acts.tasks = [{ name: "archive all", kind: "fixed run", accounts: ["a2"], when: "by hand", what: { steps: [{ id: "feed", account: "a2", operation: "feed.list" }, { id: "hide", account: "a2", operation: "post.hide" }] } }] as never;
  acts.accounts = { a2: { source: "reddit" } } as never;
  acts.widgets = [{ id: 1, look: "standard", places: PLACES(0), tile: tile(0) }];
  e.connectionEngine.operations.push({ ...read("reddit", "post.hide", [REDDIT]), effect: "action" });
  await e.listed();
  assert.deepEqual(data(await e.call("canvas.import", { file: acts })).tasks, [{ name: "archive all", on: false, needs: [] }]);
});

test("a flow between two accounts here is imported only once accepted, exactly as shown", async (t) => {
  const e = await withCanvas(t);
  const file = {
    yourcanvas: "canvas", version: 1, canvas: { name: "Stroom", purpose: null, wall: { photo: "denali" }, text: "#ffffff" },
    accounts: { a1: { source: "reddit" }, a2: { source: "x" } },
    tasks: [{
      name: "profiles", kind: "fixed run", accounts: ["a1", "a2"], when: "by hand",
      what: { steps: [{ id: "feed", account: "a1", operation: "feed.list" }, { id: "who", account: "a2", operation: "profile.get", input: { handle: { $item: "title" } }, each: { $from: "feed", items: "posts", limit: 3 } }] },
    }],
    widgets: [{ id: 1, look: "standard", places: PLACES(0), tile: { task: 0, view: { type: "text", role: "body", value: "Wie", key: "x" } } }],
  };
  const no = refused(await e.call("canvas.import", { file }));
  assert.equal(no.code, "flows not accepted");
  assert.equal(no.flows.length, 1);
  assert.equal(refused(await e.call("canvas.import", { file, flows: [] })).code, "flows not accepted");
  assert.equal(data(await e.call("canvas.import", { file, flows: no.flows })).tasks[0].name, "profiles");
});

test("a canvas's widget that reads a server you added stays behind on export, with a text widget that takes its value", async (t) => {
  const e = await withCanvas(t);
  const SERVER = "7d7d7d7d-3333-4444-8555-666677778888";
  e.connectionEngine.accounts.push({ ...account(SERVER, "mcp:files", "Files"), kind: "mcp" });
  e.connectionEngine.operations.push(read("mcp:files", "list_files", [SERVER]));
  await e.listed();
  assert.equal((await e.save({ name: "files", kind: "fixed run", accounts: [SERVER], when: "by hand", what: { steps: [{ id: "files", account: SERVER, operation: "list_files" }] } })).ok, true);
  const canvas = data(await e.call("canvas.add", { name: "Bestanden" })).canvas;
  const files = await e.place(canvas.id, (await e.tile({ task: "files", view: { type: "text", role: "body", value: "Bestanden", key: "x" } })).id);
  await e.place(canvas.id, (await e.tile(FIGURE)).id);
  const greeting = data(await e.call("canvas.get", { id: canvas.id })).placements.find((p: any) => p.tile.kind === "text");
  data(await e.call("tile.edit", { id: greeting.tile.id, tile: text([{ widget: { placement: files.id, field: "x" } }]) }));
  const { file, left } = data(await e.call("canvas.export", { id: canvas.id }));
  assert.equal(left, 2);
  assert.deepEqual(file.accounts, { a1: { source: "webmail" } });
  assert.ok(!JSON.stringify(file).includes("mcp:"));
});

const fileOf = (slots: Record<string, string>, steps: object[], more: object = {}, tile: object = { type: "text", role: "body", value: "Post", key: "x" }) => ({
  yourcanvas: "canvas", version: 1, canvas: { name: "Gedeeld", purpose: null, wall: { colour: "#2b423c" }, text: "#ffffff" },
  accounts: Object.fromEntries(Object.entries(slots).map(([slot, source]) => [slot, { source }])),
  tasks: [{ name: "shared", kind: "fixed run", accounts: Object.keys(slots), when: "by hand", what: { steps }, ...more }],
  widgets: [{ id: 1, look: "standard", places: PLACES(0), tile: { task: 0, view: tile } }],
});

test("two slots of one source bound to the one account there: the task names that account once (review S1)", async (t) => {
  const e = await withCanvas(t);
  const file = fileOf({ a1: "webmail", a2: "webmail" }, [{ id: "one", account: "a1", operation: "inbox.list" }, { id: "two", account: "a2", operation: "inbox.list" }]);
  data(await e.call("canvas.import", { file }));
  assert.deepEqual(data(await e.call("task.get", { name: "shared" })).task.accounts, [MAIL]);
});

test("a task with two sources not here: the first reconnected while the other is still missing, its widget's read on that one too (review S2)", async (t) => {
  const e = await withCanvas(t);
  const OPENS = {
    type: "repeat", items: { $from: "posts", path: "items" }, item: { type: "text", role: "title", value: { $item: "subject", as: "text" }, tap: "open" },
  };
  const file = fileOf({ a1: "mailbox", a2: "postbox" }, [{ id: "inbox", account: "a1", operation: "inbox.list" }, { id: "posts", account: "a2", operation: "posts.list" }]);
  (file.widgets[0]!.tile as Record<string, unknown>).view = OPENS;
  (file.widgets[0]!.tile as Record<string, unknown>).detail = { open: { read: { account: "a2", operation: "post.open", input: { id: { $item: "id" } } }, view: { type: "col", children: [{ type: "text", role: "body", value: { $open: "body", as: "text" } }] } } };
  data(await e.call("canvas.import", { file }));
  const { task } = data(await e.call("task.get", { name: "shared" }));
  const NEW = "5b5b5b5b-1111-4222-8333-444455556666";
  e.connectionEngine.accounts.push(account(NEW, "mailbox", "new mailbox"));
  e.connectionEngine.operations.push({ ...read("mailbox", "inbox.list", [NEW]), output: { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { id: { type: "string" }, subject: { type: "string" } } } } } } });
  data(await e.call("task.reconnect", { name: "shared", from: task.accounts[0], to: NEW }));
  const now = data(await e.call("task.get", { name: "shared" })).task;
  assert.deepEqual([now.accounts[0], now.on], [NEW, false], "it still needs postbox: off");
});

test("an imported task with a check that reads only gets its first result at once, the check left for later runs (review S3)", async (t) => {
  const e = await withCanvas(t);
  const read1 = { account: "a1", operation: "inbox.list" };
  const file = fileOf({ a1: "webmail" }, [{ id: "inbox", ...read1 }], { check: { read: { ...read1, input: {} }, items: "items", id: "id", wake: ["new"] } });
  const made = data(await e.call("canvas.import", { file }));
  assert.equal(made.tasks[0].on, true);
  await until(async () => data(await e.call("run.list", {})).runs.some((r: any) => r.task === "shared" && r.outcome !== null), "its first read");
  const run = data(await e.call("run.list", {})).runs.find((r: any) => r.task === "shared");
  assert.deepEqual(run.outcome, { kind: "done" });
  assert.equal(data(await e.call("result.get", { task: "shared" })).run, run.id);
});

test("one question's prompt says where the person wakes up (review S5) and their time zone", () => {
  const prompt = questionPrompt({ prompt: "Wat doe ik vandaag?", steps: { steps: [] } as never, city: "Utrecht", timeZone: "Europe/Amsterdam" });
  assert.match(prompt, /## Where the person lives\n\nThe person wakes up in Utrecht/);
  assert.match(prompt, /## The person's time zone\n\nThe person's time zone is Europe\/Amsterdam/);
  assert.match(questionPrompt({ prompt: "Wat doe ik vandaag?", steps: { steps: [] } as never, timeZone: "Europe/Amsterdam", taskZone: "America/New_York" }), /time zone is Europe\/Amsterdam: write the times you give in it\. This task counts its days in America\/New_York: judge "today" and read its dates there\.\n$/);
  assert.doesNotMatch(questionPrompt({ prompt: "Wat doe ik vandaag?", steps: { steps: [] } as never, timeZone: "UTC" }), /wakes up/);
});
