import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { openStore } from "../src/store.ts";
import { bareCanvas, data } from "./support/canvas.ts";
import { BUSIEST, busiest, FEED, POSTS, unread, withSteps } from "./support/steps.ts";
import { MAIL, REDDIT } from "./support/task.ts";

const INBOX_STEP = { id: "inbox", account: MAIL, operation: "inbox.list" };
const BOTH = { id: "both", list: {
  from: [{ $from: "feed", items: "posts", tag: { source: "Reddit" } }, { $from: "inbox", items: "items", tag: { source: "Mail" } }],
  where: [{ any: [{ field: "title", matches: "^(Treinen|Verkiezingen|Fietsen)$" }, { field: "unread", equals: true }] }],
  orderBy: { field: "comments", dir: "desc" }, limit: 4,
} };
const both = { name: "both", kind: "fixed run", what: { steps: [FEED, INBOX_STEP, BOTH] }, accounts: [REDDIT, MAIL], when: "by hand" };

test("a fixed run with a list step: two reads, then their items in one list, filtered, sorted and cut, with no call of its own", async (t) => {
  const e = await withSteps(t);
  assert.equal((await e.save(both)).ok, true);
  assert.equal((await e.command("task", "run", "both")).ok, true);
  assert.deepEqual(e.reads(), [["feed.list", { subreddit: "nederland" }], ["inbox.list", {}]], "the list step reads nothing");
  const { markdown, json } = await e.result("both");
  assert.equal(markdown, "A fixed run of 3 steps:\n- List the feed on u/tester\n- List inbox on test mailbox\n- A list of 2 lists: 4 items");
  assert.deepEqual(json.steps.both.items.map((i: { id: string; source: string }) => [i.id, i.source]), [["p4", "Reddit"], ["p2", "Reddit"], ["p5", "Reddit"], ["m1", "Mail"]]);
  assert.deepEqual(json.steps.feed, { posts: POSTS }, "the read's own output is as it came");
});

test("a list step whose step gave no list there stops the run, naming the step; one that does not fit its reads is refused when saved", async (t) => {
  const e = await withSteps(t);
  e.connectionEngine.answerRead = ({ operation }) => ({ outcome: "verified", output: operation === "feed.list" ? { posts: "none" } : { items: [] } });
  assert.equal((await e.save(both)).ok, true);
  const ran = await e.command("task", "run", "both");
  assert.equal(ran.output, 'The run of "both" ended: step stopped (step both; detail the list step "both": the step "feed" gave no list at "posts").');
  const wrong = await e.save({ ...both, name: "wrong", what: { steps: [FEED, INBOX_STEP, { ...BOTH, list: { ...BOTH.list, orderBy: { field: "colour", dir: "asc" } } }] } });
  assert.match(wrong.output, /The list step "both" orders by "colour", which the items do not have\./);
});

test("a list step's time conditions are judged at the run's now, a day in the task's time zone; one question gets its output in the prompt", async (t) => {
  const e = await withSteps(t);
  const now = e.clock.now();
  const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  e.connectionEngine.operations.push({ ...(e.connectionEngine.operations[0] as object), id: "events.list", title: "List events", output: { type: "object", properties: { events: { type: "array", items: { type: "object", properties: { name: { type: "string" }, at: { type: "string", format: "date-time" } } } } } } });
  const events = [{ name: "past", at: at(-2) }, { name: "soon", at: at(3) }, { name: "later", at: at(30) }, { name: "far", at: at(24 * 9) }];
  const before = e.connectionEngine.answerRead;
  e.connectionEngine.answerRead = (call) => (call.operation === "events.list" ? { outcome: "verified", output: { events } } : before(call));
  const steps = [{ id: "events", account: REDDIT, operation: "events.list" }, { id: "week", list: { from: [{ $from: "events", items: "events" }], where: [{ field: "at", after: "now" }, { field: "at", before: "now", days: 7 }], limit: 5 } }];
  assert.equal((await e.save({ name: "week", kind: "fixed run", what: { steps }, accounts: [REDDIT], when: { rrule: "FREQ=DAILY", timeZone: "Europe/Amsterdam" } })).ok, true);
  assert.equal((await e.command("task", "run", "week")).ok, true);
  assert.deepEqual((await e.result("week")).json.steps.week.items.map((i: { name: string }) => i.name), ["soon", "later"]);

  const credentials = path.join(e.home, "credentials.json");
  writeFileSync(credentials, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", credentials)).ok, true);
  assert.equal((await e.save({ name: "say", kind: "one question", what: { steps, prompt: "What is coming?" }, accounts: [REDDIT], when: "by hand" })).ok, true);
  e.starter.script = [{ turn: "Answer." }];
  e.vendor.claudeReply = () => "ANSWER-soon.";
  assert.equal((await e.command("task", "run", "say")).ok, true);
  const stdin = e.starter.runs[0].run.stdin ?? "";
  assert.match(stdin, /### week: a list made of events of events\n\n```json\n\{\n {2}"items": \[\n {4}\{\n {6}"name": "soon"/);
});

test("the tasks and tiles stored today still read and run: a list step is a new kind of step, so nothing stored changes", async (t) => {
  const stored = [
    { ...busiest, limits: { turns: 30, seconds: 600, harnessRunsPerDay: 100 }, on: true, what: { steps: [{ ...FEED }, { ...BUSIEST, each: { ...BUSIEST.each, where: { field: "comments", above: 3 } } }] } },
    { ...unread, limits: { turns: 30, seconds: 600, harnessRunsPerDay: 100 }, on: true, what: { steps: unread.what.steps.map((step) => ({ input: {}, ...step })) } },
    { ...unread, what: { steps: unread.what.steps.map((step) => ({ input: {}, ...step })) }, name: "bank", limits: { turns: 30, seconds: 600, harnessRunsPerDay: 100 }, on: true, check: { read: { account: MAIL, operation: "inbox.list", input: {} }, items: "items", id: "id", wake: ["matches"], where: { field: "from", contains: "bank" } } },
  ];
  const tiles = [
    { task: "unread", view: { type: "text", role: "figure", value: { count: { $from: "inbox", path: "items", where: { field: "unread" } } }, tone: { hi: { above: 0 } } } },
    {
      task: "busiest",
      view: { type: "repeat", items: { $from: "feed", path: "posts" }, limit: 3, item: { type: "row", children: [
        { type: "text", role: "title", value: { $item: "comments", as: "number" } },
        { type: "text", role: "title", value: { $item: "title", as: "text" }, tone: { bad: { field: "comments", above: 100 }, off: { field: "title", contains: "kaas" } } },
      ] } },
    },
  ];
  const e = await withSteps(t, {
    before: (home) => {
      const db = openStore(home);
      for (const task of stored) db.prepare("insert into tasks (name, task, added_at) values (?, ?, 1)").run(task.name, JSON.stringify(task));
      for (const tile of tiles) db.prepare("insert into tiles (task, tile, made_at) values (?, ?, 1)").run(tile.task, JSON.stringify((({ task: _, ...rest }) => rest)(tile)));
      db.close();
    },
  });
  assert.match((await e.command("task", "list")).output, /bank[^]*busiest[^]*unread/);
  for (const name of ["bank", "busiest", "unread"]) { const r = await e.command("task", "run", name); assert.equal(r.ok, true, `${name}: ${r.output}`); }
  assert.deepEqual((await e.result("busiest")).json.steps.comments.map((d: { item: string }) => d.item), ["p4", "p2", "p5"]);
  const c = (await bareCanvas(e.call, "Ochtend"));
  for (const id of [1, 2]) data(await e.call("placement.add", { tile: id, canvases: [c.id] }));
  const [figure, rows] = data(await e.call("canvas.get", { id: c.id })).placements.map((p: { tile: any }) => p.tile);
  assert.deepEqual([figure.view.parts, figure.view.tone], [[{ value: { as: "number", value: 2 } }], "hi"]);
  assert.deepEqual(rows.view.items.map((item: any) => item.block.children[1].tone), [null, null, "off"], "Weer, Treinen, and Kaas off");
});
