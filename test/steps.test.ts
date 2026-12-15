import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { MAX_ACTIONS, MAX_CALLS, MAX_EACH, MAX_STEPS } from "@yourcanvas/protocol/widget/tasks";
import { BUSIEST, busiest, FEED, INBOX, object, POSTS, unread, withSteps } from "./support/steps.ts";
import { MAIL, OTHER, read, REDDIT } from "./support/task.ts";

test("a feed, then the comments of its three busiest posts: one step for each chosen item, in order, over one token", async (t) => {
  const e = await withSteps(t);
  assert.equal((await e.save(busiest)).ok, true);
  assert.deepEqual(await e.command("task", "run", "busiest"), { ok: true, output: 'The run of "busiest" is done. Its result: result "busiest"' });
  assert.deepEqual(e.reads(), [["feed.list", { subreddit: "nederland" }], ["comments.list", { post: "p4" }], ["comments.list", { post: "p2" }], ["comments.list", { post: "p5" }]]);
  assert.equal(e.connectionEngine.tokens.length, 1);
  const { markdown, json } = await e.result("busiest");
  assert.equal(markdown, "A fixed run of 2 steps:\n- List the feed on u/tester\n- List a post's comments on u/tester, 3 times");
  assert.deepEqual(json.steps.comments, ["p4", "p2", "p5"].map((p) => ({ item: p, output: { post: p, comments: [`CONTENT-comment on ${p}`] } })));
  assert.deepEqual(json.steps.feed, { posts: POSTS });
  assert.equal(json.skipped, undefined);
  assert.match((await e.command("log")).output, /\n {2}operations: feed\.list on [^ ]+ \(verified\), comments\.list on [^ ]+ \(verified\), comments\.list .+, comments\.list .+\(verified\)\n/);
});

test("an inbox, then each unread mail opened; an each over an empty list runs zero times", async (t) => {
  const e = await withSteps(t);
  assert.equal((await e.save(unread)).ok, true);
  assert.equal((await e.command("task", "run", "unread")).ok, true);
  assert.deepEqual(e.reads().slice(1), [["mail.open", { id: "m1" }], ["mail.open", { id: "m3" }]]);
  assert.deepEqual((await e.result("unread")).json.steps.open.map((d: any) => d.item), ["m1", "m3"]);

  INBOX.forEach((m) => (m.unread = false));
  t.after(() => ([INBOX[0].unread, INBOX[2].unread] = [true, true]));
  e.connectionEngine.mcpCalls.length = 0;
  assert.equal((await e.command("task", "run", "unread")).ok, true);
  assert.deepEqual(e.reads(), [["inbox.list", {}]]);
  assert.equal((await e.result("unread")).markdown, "A fixed run of 2 steps:\n- List inbox on test mailbox\n- Open a mail on test mailbox, 0 times");
});

test("a read once per text of a list setting, its outputs merged by a list step; an empty list reads none (gallery-1)", async (t) => {
  const e = await withSteps(t);
  const people = (value: string[]) => ({
    name: "people", kind: "fixed run", accounts: [OTHER], when: "by hand",
    settings: { handles: { kind: "list", label: "People", max: 5, value } },
    what: { steps: [
      { id: "profiles", account: OTHER, operation: "profile.get", input: { handle: { $item: "value" } }, each: { $setting: "handles", limit: 5 } },
      { id: "all", list: { from: [{ $from: "profiles", items: "output", carry: ["item"] }], limit: 10 } },
    ] },
  });
  const saved = await e.save(people(["anna", "bob"]));
  assert.equal(saved.ok, true, saved.output);
  assert.equal((await e.command("task", "run", "people")).ok, true);
  assert.deepEqual(e.reads(), [["profile.get", { handle: "anna" }], ["profile.get", { handle: "bob" }]]);
  const { markdown, json } = await e.result("people");
  assert.equal(markdown, "A fixed run of 2 steps:\n- Show a profile on @other, 2 times\n- A list of 1 list: 2 items");
  assert.deepEqual(json.steps.profiles, [{ item: "anna", output: { handle: "anna", bio: "CONTENT-bio" } }, { item: "bob", output: { handle: "bob", bio: "CONTENT-bio" } }]);
  assert.deepEqual(json.steps.all, { items: [{ item: "anna", handle: "anna", bio: "CONTENT-bio" }, { item: "bob", handle: "bob", bio: "CONTENT-bio" }] });
  e.connectionEngine.mcpCalls.length = 0;
  await e.command("task", "remove", "people");
  assert.equal((await e.save(people([]))).ok, true);
  assert.equal((await e.command("task", "run", "people")).ok, true);
  assert.deepEqual(e.reads(), []);
  assert.deepEqual((await e.result("people")).json.steps.all, { items: [] });
});

test("inside each, an item whose value is missing, does not fit, or whose read fails is skipped with its reason; the run goes on", async (t) => {
  const e = await withSteps(t);
  const ce = e.connectionEngine;
  ce.answerRead = ({ operation, input }: any) => {
    if (operation === "feed.list") return { outcome: "verified", output: { posts: [{ id: "p1", comments: 9 }, { title: "no id", comments: 8 }, { id: 7, comments: 7 }, { id: "p4", comments: 6 }, { id: "p5", comments: 5 }] } };
    if (input.post === "p4") return { outcome: "failed", reason: "signed-out" };
    return { outcome: "verified", output: { post: input.post } };
  };
  assert.equal((await e.save({ ...busiest, what: { steps: [FEED, { ...BUSIEST, each: { ...BUSIEST.each, limit: 5 } }] } })).ok, true);
  assert.deepEqual(await e.command("task", "run", "busiest"), { ok: true, output: 'The run of "busiest" is done. Its result: result "busiest"' });
  assert.deepEqual(e.reads().slice(1).map(([, input]) => input), [{ post: "p1" }, { post: "p4" }, { post: "p5" }]);
  const { markdown, json } = await e.result("busiest");
  assert.equal(markdown, "A fixed run of 2 steps:\n- List the feed on u/tester\n- List a post's comments on u/tester, 2 times, 3 skipped");
  assert.deepEqual(json.steps.comments.map((d: any) => d.item), ["p1", "p5"]);
  assert.deepEqual(json.skipped, {
    comments: [
      { item: 1, reason: { kind: "step stopped", step: "comments", detail: `List a post's comments on u/tester: the item has no "id"` } },
      { item: 7, reason: { kind: "step stopped", step: "comments", detail: "List a post's comments on u/tester: its input does not fit List a post's comments: post must be string" } },
      { item: "p4", reason: { kind: "signed out", account: "u/tester" } },
    ],
  });
});

test("outside each, a reference that is missing or does not fit stops the run, in a sentence naming the step", async (t) => {
  const e = await withSteps(t);
  const ce = e.connectionEngine as typeof e.connectionEngine & { operations: any[] };
  const stops = {
    name: "stops", kind: "fixed run", accounts: [REDDIT], when: "by hand",
    what: { steps: [FEED, { id: "first", account: REDDIT, operation: "comments.list", input: { post: { $from: "feed", path: "posts" } } }] },
  };
  assert.equal((await e.save(stops)).output,
    'task invalid (detail The step "first" puts "posts" of the step "feed" at "post", which List a post\'s comments on u/tester takes as another type.)');
  const input = ce.operations[1].input;
  ce.operations[1].input = { type: "object" };
  assert.equal((await e.save(stops)).ok, true);
  ce.operations[1].input = input;
  assert.deepEqual(await e.command("task", "run", "stops"), {
    ok: false,
    output: 'The run of "stops" ended: task invalid (detail The step "first" puts "posts" of the step "feed" at "post", which List a post\'s comments on u/tester takes as another type.).',
  });
  ce.operations[1].input = { type: "object" };
  ce.answerRead = () => ({ outcome: "verified", output: { posts: 3 } });
  const missing = { ...stops, name: "missing", what: { steps: [FEED, { id: "first", account: REDDIT, operation: "comments.list", input: { post: { $from: "feed", path: "posts.first" } } }] } };
  ce.operations[0].output = { type: "object" };
  assert.equal((await e.save(missing)).ok, true);
  assert.deepEqual(await e.command("task", "run", "missing"), {
    ok: false, output: 'The run of "missing" ended: step stopped (step first; detail List a post\'s comments on u/tester: the step "feed" has no "posts.first").',
  });
  assert.deepEqual(e.reads().map(([op]) => op), ["feed.list"], "a run its check stopped, and a step that stopped, asked for nothing");
});

test("a task's steps are checked when it is saved: ids, references backwards, $item with each only, paths, and the caps", async (t) => {
  const e = await withSteps(t);
  const task = (steps: object[], over: object = {}) => ({ name: "t", kind: "fixed run", what: { steps }, accounts: [MAIL, REDDIT], when: "by hand", ...over });
  const open = (input: object, each?: object) => ({ id: "open", account: MAIL, operation: "mail.open", input, ...(each ? { each } : {}) });
  const inbox = { id: "inbox", account: MAIL, operation: "inbox.list" };
  const each = { $from: "inbox", items: "items", limit: 2 };
  const refusals: Array<[object, string]> = [
    [task([inbox, { ...inbox }]), 'what.steps[1].id "inbox" is the id of an earlier step too.'],
    [task([open({ id: { $from: "inbox", path: "items" } }), inbox]), 'what.steps[0].input.id.$from names "inbox", which is no earlier step of "open".'],
    [task([inbox, open({ id: { $item: "id" } })]), 'what.steps[1].input.id takes "$item", which only a step with "each" has.'],
    [task([inbox, open({ id: { $from: "inbox", path: "items.0.id" } })]), "what.steps[1].input.id.path must be a dotted path, such as items or data.id."],
    [task([inbox, open({ id: { $from: "inbox", path: "items", default: "x" } })]), 'what.steps[1].input.id must be a reference, { "$from": "<an earlier step\'s id>", "path": "<dotted path>" } or { "$item": "<dotted path>" }, and nothing else.'],
    [task([inbox, open({ id: { $item: "id" } }, each), { id: "again", account: MAIL, operation: "mail.open", input: { id: { $from: "open", path: "id" } } }]),
      'what.steps[2].input.id.$from refers to the step "open", which runs once per item: only a list step takes its output, a list of { item, output }.'],
    [task([inbox, open({ id: { $item: "id" } }, { ...each, $from: "later" })]), 'what.steps[1].each.$from names "later", which is no earlier step of "open".'],
    [task([inbox, open({ id: { $item: "id" } }, { ...each, limit: MAX_EACH + 1 })]), `what.steps[1].each.limit must be at most ${MAX_EACH}.`],
    [task(Array.from({ length: MAX_STEPS + 1 }, (_, i) => ({ ...inbox, id: `inbox${i}` }))), `what.steps must hold at most ${MAX_STEPS} items.`],
    [task([inbox, ...[1, 2, 3, 4].map((i) => ({ ...open({ id: { $item: "id" } }, { ...each, limit: MAX_EACH }), id: `open${i}` }))]),
      `Its steps may ask for 41 reads and actions in one run, and a run asks for at most ${MAX_CALLS}: lower a limit of "each", or use fewer steps.`],
    [task([inbox, open({ id: { $from: "inbox", path: "items.id" } })]), 'The step "open" takes "items.id" of the step "inbox", which List inbox on test mailbox does not give.'],
    [task([inbox, open({ id: { $from: "inbox", path: "count" } })]), 'The step "open" takes "count" of the step "inbox", which List inbox on test mailbox does not give.'],
    [task([inbox, open({ id: { $item: "unread" } }, each)]), 'The step "open" puts "items[].unread" of the step "inbox" at "id", which Open a mail on test mailbox takes as another type.'],
    [task([inbox, open({ id: "m1", folder: { $item: "id" } }, each)]), 'The step "open" puts a value at "folder", which Open a mail on test mailbox does not take.'],
    [task([inbox, open({ id: { $item: "id" } }, { ...each, items: "items.subject" })]), 'The step "open" runs for each item at "items.subject" of the step "inbox", which List inbox on test mailbox does not give as a list.'],
  ];
  for (const [given, words] of refusals) assert.equal((await e.save(given)).output, `task invalid (detail ${words})`);
  const send = { ...read("webmail", "mail.send", []), effect: "action" };
  e.connectionEngine.operations.push(send);
  assert.equal((await e.save(task([inbox, { ...open({ to: "a@example.org" }, { ...each, limit: MAX_ACTIONS + 1 }), operation: "mail.send" }]))).output,
    `task invalid (detail Its steps may ask for ${MAX_ACTIONS + 1} actions in one run, each waiting for your approval, and a run asks for at most ${MAX_ACTIONS}: lower a limit of "each".)`);
  assert.equal((await e.save(task([inbox, open({ id: { $item: "id" } }, each)]))).ok, true);
  e.connectionEngine.operations.push({ ...read("webmail", "mail.label", [MAIL]), title: "Label mails", input: object({ ids: { type: "array", items: { type: "string" } } }) });
  const label = (value: object) => task([inbox, { id: "label", account: MAIL, operation: "mail.label", input: { ids: [value] }, each }], { name: "label" });
  assert.equal((await e.save(label({ $item: "unread" }))).output,
    'task invalid (detail The step "label" puts "items[].unread" of the step "inbox" at "ids[0]", which Label mails on test mailbox takes as another type.)');
  assert.equal((await e.save(label({ $item: "id" }))).ok, true);
});

test("the caps are small, and the task schema holds the two of them a schema can say", () => {
  assert.deepEqual([MAX_STEPS, MAX_EACH, MAX_CALLS, MAX_ACTIONS], [10, 10, 30, 5]);
});

test("one question gets every step's output in its prompt, the items of an each by their item", async (t) => {
  const e = await withSteps(t);
  const credentials = path.join(e.home, "credentials.json");
  writeFileSync(credentials, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", credentials)).ok, true);
  assert.equal((await e.save({ ...busiest, name: "summary", kind: "one question", what: { ...busiest.what, prompt: "What do people argue about?" } })).ok, true);
  e.starter.script = [{ turn: "Answer." }];
  e.vendor.claudeReply = () => "ANSWER-elections.";
  assert.equal((await e.command("task", "run", "summary")).ok, true);
  const stdin = e.starter.runs[0].run.stdin ?? "";
  assert.match(stdin, /^What do people argue about\?\n\n## What the steps gave\n/);
  assert.match(stdin, new RegExp(`### feed: feed\\.list on ${REDDIT}, input \\{"subreddit":"nederland"\\}\n\n\`\`\`json\n\\{\n  "posts": \\[`));
  assert.match(stdin, new RegExp(`### comments: comments\\.list on ${REDDIT}, input \\{"post":\\{"\\$item":"id"\\}\\}, for each item at posts of feed\n\n\`\`\`json\n\\[\n  \\{\n    "item": "p4",`));
  for (const p of ["p4", "p2", "p5"]) assert.match(stdin, new RegExp(`CONTENT-comment on ${p}`));
  assert.match((await e.command("result", "summary")).output, /ANSWER-elections\.$/);
});
