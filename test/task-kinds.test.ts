import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import { PROPOSE_TASK } from "../src/engine-tools.ts";
import { instructions } from "../src/roles.ts";
import { parseTask, TASK_SCHEMA } from "@yourcanvas/protocol/widget/tasks";
import { toolResults, withAgentTask } from "./support/agent-task.ts";
import { MAIL, REDDIT } from "./support/task.ts";

const read = { id: "top", account: REDDIT, operation: "subreddit-top", input: { subreddit: "nederland" } };
const daily = { rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=30", timeZone: "Europe/Amsterdam" };
const FIXED = { name: "reddit as it is", kind: "fixed run", what: { steps: [read] }, accounts: [REDDIT], when: daily };
const QUESTION = {
  name: "reddit summary", kind: "one question",
  what: { steps: [read], prompt: "Summarise what people are talking about." }, accounts: [REDDIT], when: daily,
};
const AGENT = { name: "reddit digging", kind: "agent run", what: { prompt: "Read the busiest thread in full." }, accounts: [REDDIT], when: "by hand" };

const VALID = [
  FIXED,
  {
    ...FIXED, name: "top of two", accounts: [MAIL, REDDIT],
    what: { steps: [read, { id: "mail", account: MAIL, operation: "newest-mails" }, { id: "both", list: {
      from: [{ $from: "top", items: "posts", tag: { source: "Reddit" } }, { $from: "mail", items: "items", tag: { source: "Mail" }, carry: ["folder"] }],
      where: [{ any: [{ field: "title", matches: "^Re:", flags: "i" }, { not: { field: "score", below: 10 } }] }, { field: "at", after: "now", days: -1 }],
      group: { by: "at", per: "day" }, totals: { score: { sum: "score" }, n: { count: true } }, orderBy: { field: "key", dir: "desc" }, limit: 7,
    } }] },
  },
  QUESTION,
  AGENT,
  {
    ...FIXED, name: "new mail", accounts: [MAIL, REDDIT], on: false,
    what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails" }, read] },
    check: { read: { account: MAIL, operation: "newest-mails" }, items: "items", id: "id", wake: ["new", "changed", "matches"], watch: ["subject"], where: { field: "from", contains: "bank" } },
    limits: { turns: 5, seconds: 86400, harnessRunsPerDay: "off" },
  },
  { ...QUESTION, name: "big mail", check: { read: { account: REDDIT, operation: "subreddit-top", input: { subreddit: "nederland" } }, items: "data.posts", id: "id", wake: ["matches"], where: { field: "score", above: 100 } }, limits: { harnessRunsPerDay: 3 } },
  {
    ...QUESTION, name: "busy threads", accounts: [MAIL, REDDIT],
    what: {
      ...QUESTION.what,
      steps: [read, {
        id: "comments", account: REDDIT, operation: "comments", input: { post: { $item: "id" }, sub: { $from: "top", path: "subreddit" } },
        each: { $from: "top", items: "posts", limit: 3, where: { field: "nsfw", equals: false }, orderBy: { field: "comments", dir: "desc" } },
      }, { id: "send", account: MAIL, operation: "send-mail", input: { to: "me@example.org", body: { $from: "top", path: "title" } } }],
    },
  },
];

test("propose_task's task is the task schema, with no $ref, definitions, if-then or a field a vendor will not take as a name, and fits every task the schema accepts", () => {
  const task = (PROPOSE_TASK.inputSchema.properties as Record<string, any>).task;
  const keys = (node: unknown): string[] => (node && typeof node === "object" ? Object.entries(node).flatMap(([k, v]) => [k, ...keys(v)]) : []);
  assert.deepEqual(keys(task).filter((k) => ["$ref", "definitions", "if", "then", "else", "allOf"].includes(k)), []);
  const fields = (node: any): string[] => (node && typeof node === "object" ? [...Object.keys(node.properties ?? {}), ...Object.values(node).flatMap(fields)] : []);
  assert.deepEqual(fields(task).filter((name) => !/^[a-zA-Z0-9_.-]{1,64}$/.test(name)), [], "Claude's API refuses a tool whose input has such a field");
  const [list, step] = task.properties.what.properties.steps.items.anyOf;
  assert.deepEqual(Object.keys(step.properties), ["id", "account", "operation", "input", "each"]);
  assert.match(step.properties.each.description, /^\{ "\$from": /, "each keeps the words that name its fields");
  assert.deepEqual(Object.keys(list.properties.list.properties), ["from", "where", "group", "totals", "orderBy", "limit", "ai"]);
  assert.match(list.properties.list.properties.from.items.description, /^\{ "\$from": /, "a list's source keeps the words that name its fields");
  const condition = list.properties.list.properties.where.items;
  assert.deepEqual(Object.keys(condition.properties), ["field", "equals", "in", "above", "below", "contains", "matches", "flags", "after", "before", "days", "day", "weekday", "all", "any", "not"]);
  assert.equal(condition.properties.not.description, TASK_SCHEMA.definitions.condition.description);
  assert.equal(task.properties.kind.description, TASK_SCHEMA.properties.kind.description);
  assert.equal(task.properties.what.description, TASK_SCHEMA.properties.what.description);
  for (const kind of ["fixed run", "one question", "agent run"]) assert.ok(TASK_SCHEMA.properties.kind.description.includes(`"${kind}"`), kind);
  // And in the tool's own words: Codex declares the tool without the schema's descriptions, and gives `when` as unknown
  // once a schema is over 5,000 bytes.
  for (const field of ["kind", "what", "when"] as const) assert.ok(PROPOSE_TASK.description.includes(TASK_SCHEMA.properties[field].description), field);
  const fits = new Ajv({ strict: false }).compile(task);
  for (const given of VALID) {
    const saved = parseTask(given, Date.parse("2026-11-23T08:00:00Z"));
    for (const each of [given, saved]) assert.ok(fits(each), `${given.name}: ${JSON.stringify(fits.errors)}`);
  }
});

const tool = (name: string, args: object) => ({ tool: "assistant-engine", name, arguments: args });
const answers = (run: Parameters<typeof toolResults>[0]) => toolResults(run).map((r) => (r.isError ? { refused: r.text } : JSON.parse(r.text)));

test("a task proposal of each kind is kept; a wrong one is refused with a sentence that names the field", async (t) => {
  const e = await withAgentTask(t);
  e.starter.script = [
    ...[FIXED, QUESTION, AGENT].map((task) => tool("propose_task", { change: "new", task })),
    tool("propose_task", { change: "new", task: { ...QUESTION, what: { steps: [read] } } }),
    tool("propose_task", { change: "new", task: { ...FIXED, what: { steps: [read], prompt: "Summarise it." } } }),
    { turn: "Proposed." },
  ];
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  assert.deepEqual(answers(e.starter.runs[0]).map((a) => a.refused ?? a.proposal), [
    1, 2, 3,
    'This task cannot be saved. what needs "prompt".',
    'This task cannot be saved. what has "prompt", which it does not have.',
  ]);
});

test("the roles that offer propose_task are told the three kinds and when each fits", () => {
  for (const role of ["assistant", "conversation"] as const) {
    const said = instructions(role).replaceAll(/\s+/g, " ");
    assert.match(said, /a fixed run when the person wants what was read as it is, or combined, filtered, grouped, counted, added up, sorted or cut to the first few: a list step does that with no AI/, role);
    assert.match(said, /one question when they want a summary, a selection or a judgement of it that no condition can make/, role);
    assert.match(said, /A list step, \{ "id", "list": \{ "from", "where"\?, "group"\?, "totals"\?, "orderBy"\?, "limit" \} \}/, role);
    assert.match(said, /an agent run only when what to do next needs a judgement of what was read/, role);
    assert.match(said, /Steps chain: a value in a step's input may be \{ "\$from": .* \{ "\$item": .* or per text of a list setting, \{ "\$item": "value" \}\. An action as a step waits for the person's approval each time, unless they put it on "Without asking"\. Name what goes from one account to another: the person accepts it\./, role);
    assert.match(said, /Never name the kind, the harness, the model or MCP to the person: the app's card says whether a task uses AI\./, role);
    assert.doesNotMatch(said, /Say in your answer which kind|each run uses|cost money/, role, "no jargon, and no cost");
    assert.match(said, /uses AI\. Say nothing of cost\./, role, "whatever the person's AI, the assistant never speaks of cost");
    assert.doesNotMatch(said, /subscription/, role);
  }
});

test("a task's agent run keeps the items it left out of a list in a hidden list of its result, and both roles read before they state a fact and draft a reply", () => {
  const run = instructions("assistant").replaceAll(/\s+/g, " ");
  assert.match(run, /Items you leave out of a list there go in a `hidden` list beside it in the JSON, so its widget can show what was left out\./);
  for (const role of ["assistant", "conversation"] as const) {
    const said = instructions(role).replaceAll(/\s+/g, " ");
    assert.match(said, /Read before you state a fact/, role);
    assert.match(said, /A reply is a draft/, role);
  }
});
