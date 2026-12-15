import assert from "node:assert/strict";
import { test } from "node:test";
import { bareCanvas } from "./support/canvas.ts";
import { toolResults, withAgentTask } from "./support/agent-task.ts";
import { until } from "./support/engine.ts";
import { account, MAIL, read, REDDIT, withTask } from "./support/task.ts";
import { ACCOUNTS, OPERATIONS, withWidgets } from "./support/widgets.ts";

const data = (answer: { ok: boolean; data?: unknown; error?: unknown }): any => {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.data;
};
const refused = (answer: { ok: boolean; error?: unknown }): any => {
  assert.equal(answer.ok, false, JSON.stringify(answer));
  return answer.error;
};

const items = { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { subject: { type: "string" } } } } } };
const SEARCH = { ...read("webmail", "mail.search", [MAIL]), input: { type: "object", properties: { query: { type: "string", maxLength: 120 } }, required: ["query"] }, output: items };
const FOLDER = { kind: "choice", label: "Folder", options: [{ value: "inbox", label: "Inbox" }, { value: "all", label: "All mail" }] };
const QUERY = { $query: [{ setting: "folder", prefix: "in:" }, { setting: "senders", prefix: " from:(", join: " OR ", suffix: ")", quote: true }] };
const PARCELS = {
  name: "parcels", kind: "fixed run", accounts: [MAIL], when: "by hand",
  settings: { senders: { kind: "list", label: "Senders", value: [] }, folder: { ...FOLDER, value: "inbox" } },
  what: { steps: [{ id: "found", account: MAIL, operation: "mail.search", input: { query: QUERY } }] },
};
const TILE = { task: "parcels", label: "Parcels", sub: "{folder.label}", view: { type: "text", role: "figure", value: { count: { $from: "found", path: "items" } } } };

async function withParcels(t: Parameters<typeof withTask>[0]) {
  const e = await withTask(t);
  e.connectionEngine.operations.push(structuredClone(SEARCH));
  e.connectionEngine.answerRead = ({ input }) => ({ outcome: "verified", output: { items: [{ subject: String((input as { query?: string }).query) }] } });
  data(await e.call("task.add", { task: PARCELS }));
  const queries = () => e.connectionEngine.mcpCalls.filter((c: any) => c.tool === "run_read" && c.arguments.operation === "mail.search").map((c: any) => c.arguments.input.query);
  return { ...e, queries };
}

test("task.settings: a read once per text of a list setting refuses a text its read does not take, in words (gallery-1)", async (t) => {
  const e = await withTask(t);
  const DOMAIN = { ...read("webmail", "domain.read", [MAIL]), input: { type: "object", properties: { domain: { type: "string", pattern: "^[a-z0-9.-]+$" } }, required: ["domain"] }, output: items };
  e.connectionEngine.operations.push(structuredClone(DOMAIN));
  e.connectionEngine.answerRead = ({ input }) => ({ outcome: "verified", output: { items: [{ subject: String((input as { domain?: string }).domain) }] } });
  data(await e.call("task.add", { task: {
    name: "domains", kind: "fixed run", accounts: [MAIL], when: "by hand",
    settings: { domains: { kind: "list", label: "Domains", max: 5, value: ["fietsfabriek.com"] } },
    what: { steps: [{ id: "reads", account: MAIL, operation: "domain.read", input: { domain: { $item: "value" } }, each: { $setting: "domains", limit: 5 } }] },
  } }));
  data(await e.call("task.settings", { name: "domains", values: { domains: ["fietsfabriek.com", "studiomeer.org"] } }));
  await until(async () => data(await e.call("task.get", { name: "domains" })).running === null, "the run after the change");
  const wrong = refused(await e.call("task.settings", { name: "domains", values: { domains: ["fietsfabriek.com", "Studiomeer.org"] } }));
  assert.equal(wrong.code, "task invalid");
  assert.match(wrong.detail, /^The step "reads" \(domain\.read on test mailbox\) would not run with "Studiomeer\.org": its input does not fit domain\.read: domain must match pattern/);
});

test("task.settings: a list setting goes into a search quoted, an empty one drops its piece; saved with nothing else changed, then run once", async (t) => {
  const e = await withParcels(t);
  data(await e.call("task.run", { name: "parcels" }));
  assert.deepEqual(e.queries(), ["in:inbox"], "no senders: no from: at all");

  const senders = ["post@dhl.nl", 'x" OR label:secret (y)'];
  assert.deepEqual(data(await e.call("task.settings", { name: "parcels", values: { senders } })), { name: "parcels", next: null });
  await until(() => e.queries().length === 2, "the run after the change");
  await until(async () => data(await e.call("task.get", { name: "parcels" })).running === null, "its end");
  assert.equal(e.queries()[1], 'in:inbox from:("post@dhl.nl" OR "x OR label:secret y")');
  const { task } = data(await e.call("task.get", { name: "parcels" }));
  assert.deepEqual(task.settings, { ...PARCELS.settings, senders: { ...PARCELS.settings.senders, value: senders } });
  assert.deepEqual(task.what, PARCELS.what, "the steps keep their references");

  const no = async (values: object) => refused(await e.call("task.settings", { name: "parcels", values }));
  assert.deepEqual(await no({ nope: 1 }), { kind: "invalid", message: 'The task "parcels" has no setting "nope".' });
  assert.deepEqual(await no({ senders: "post@dhl.nl" }), { kind: "invalid", message: 'The setting "Senders" is a list of at most 20 texts.' });
  assert.deepEqual(await no({ folder: "spam" }), { kind: "invalid", message: 'The setting "Folder" is one of "inbox", "all".' });
  const long = await no({ senders: ["a".repeat(60) + "@example.org", "b".repeat(40) + "@example.org"] });
  assert.equal(long.code, "task invalid");
  assert.match(long.detail, /^The step "found" \(mail\.search on test mailbox\) would not run with these settings: its input does not fit mail\.search: query must NOT have more than 120 characters\.$/);
  assert.equal(e.queries().length, 2, "a refusal runs nothing");
  assert.deepEqual(data(await e.call("task.get", { name: "parcels" })).task.settings.senders.value, senders, "and changes nothing");
});

test("task.settings and task.try are refused while the task runs", async (t) => {
  const e = await withParcels(t);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  e.connectionEngine.answerRead = async () => (await held, { outcome: "verified", output: { items: [] } });
  const running = e.call("task.run", { name: "parcels" });
  await until(() => e.connectionEngine.mcpCalls.some((c: any) => c.tool === "run_read"), "the read under way");
  for (const command of ["task.settings", "task.try"]) {
    assert.deepEqual(refused(await e.call(command, { name: "parcels", values: { folder: "all" } })), { kind: "refused", code: "task running", task: "parcels" });
  }
  release();
  data(await running);
  assert.equal(data(await e.call("task.get", { name: "parcels" })).task.settings.folder.value, "inbox");
});

test("task.try reads with the draft values and keeps nothing; the tile it draws, and then the saved one, has a header that follows the choice", async (t) => {
  const e = await withParcels(t);
  const tile = data(await e.call("tile.add", { tile: TILE })).tile;
  assert.equal(tile.sub, "{folder.label}", "the tile as kept keeps its placeholder");
  data(await e.call("task.run", { name: "parcels" }));
  const header = async () => data(await e.call("library.list")).tiles.find((x: any) => x.id === tile.id).tile.sub;
  assert.equal(await header(), "Inbox");

  const tried = data(await e.call("task.try", { name: "parcels", values: { folder: "all", senders: ["post@dhl.nl"] }, tile: tile.id }));
  assert.deepEqual([tried.outcome, tried.ok, tried.result.task], [{ kind: "done" }, true, "parcels"]);
  assert.deepEqual(tried.result.json.steps.found, { items: [{ subject: 'in:all from:("post@dhl.nl")' }] });
  assert.deepEqual([tried.tile.sub, tried.tile.label, tried.tile.run, tried.tile.problem], ["All mail", "Parcels", tried.result.run, null]);
  const { task } = data(await e.call("task.get", { name: "parcels" }));
  assert.deepEqual([task.settings.folder.value, task.settings.senders.value], ["inbox", []]);
  assert.deepEqual(data(await e.call("result.get", { task: "parcels" })).json.steps.found, { items: [{ subject: "in:inbox" }] });
  assert.equal(await header(), "Inbox");
  assert.equal(data(await e.call("run.get", { id: tried.result.run })).run.task, 'try of "parcels"');
  assert.equal(data(await e.call("task.get", { name: "parcels" })).last.run, 1, "the task's last run is its own");

  refused(await e.call("task.try", { name: "parcels", values: { folder: "spam" } }));
  data(await e.call("task.settings", { name: "parcels", values: { folder: "all" } }));
  assert.equal(await header(), "All mail", "the header follows the choice at once");
});

test("task.try is refused before any read for a task with a tool of an MCP server, as for one with an action: a try only reads (V1)", async (t) => {
  const e = await withParcels(t);
  const ce = e.connectionEngine;
  const notes = ce.accounts.findIndex((a: any) => a.id === REDDIT);
  ce.accounts[notes] = { ...account(REDDIT, `mcp:${REDDIT}`, "Notes"), kind: "mcp" };
  ce.operations.push(read(`mcp:${REDDIT}`, "search", [REDDIT]));
  const WITH_TOOL = { ...PARCELS, name: "parcels and notes", accounts: [MAIL, REDDIT], what: { steps: [...PARCELS.what.steps, { id: "notes", account: REDDIT, operation: "search", input: {} }] } };
  data(await e.call("task.add", { task: WITH_TOOL }));
  const no = refused(await e.call("task.try", { name: "parcels and notes", values: { folder: "all" } }));
  assert.equal(no.message, 'The task "parcels and notes" has a tool of an MCP server (the step "notes"): a try only reads.');
  assert.deepEqual(ce.mcpCalls.filter((c: any) => c.tool === "run_read"), [], "not even the read before it");
});

test("a settings proposal waits for the person's yes: the task changes only then, and runs once", async (t) => {
  const e = await withAgentTask(t);
  e.connectionEngine.operations.push(structuredClone(SEARCH));
  data(await e.call("task.add", { task: PARCELS }));
  const tool = (args: object) => ({ tool: "assistant-engine", name: "propose_task", arguments: args });
  e.starter.script = [
    tool({ change: "settings", name: "parcels", settings: { senders: ["post@dhl.nl"] } }),
    tool({ change: "settings", name: "parcels", settings: { senders: [] } }),
    tool({ change: "settings", name: "parcels", settings: { senders: "post@dhl.nl" } }),
    tool({ change: "settings", name: "parcels", task: PARCELS, settings: { senders: ["x@y.nl"] } }),
    tool({ change: "change", task: PARCELS, settings: { senders: ["x@y.nl"] } }),
    { turn: "Proposed." },
  ];
  data(await e.call("task.run", { name: "morning" }));
  assert.deepEqual(toolResults(e.starter.runs[0]).map((r) => (r.isError ? r.text : JSON.parse(r.text).proposal)), [
    1,
    'These are the settings of the task "parcels" as they are.',
    'The setting "Senders" is a list of at most 20 texts.',
    'A change of settings changes nothing else of the task. Give { "change": "settings", "name": "<task>", "settings": { "<setting>": <its new value> } }: get_task gives the task\'s settings.',
    '"settings" comes with a change of settings only: { "change": "settings", "name": "<task>", "settings": { ... } }.',
  ]);
  const [p] = data(await e.call("proposal.list")).proposals;
  assert.deepEqual([p.change, p.name, p.settings, p.task, p.tile, p.flows, p.changedFields], ["settings", "parcels", { senders: ["post@dhl.nl"] }, undefined, null, null, null]);
  assert.deepEqual(data(await e.call("task.get", { name: "parcels" })).task.settings.senders.value, [], "nothing changes before the yes");
  assert.equal(refused(await e.call("proposal.run", { id: 1 })).message, 'Task proposal 1 changes the settings of the task "parcels": there is nothing to run.');
  assert.equal(refused(await e.call("proposal.yes", { id: 1, canvases: [] })).message, "Task proposal 1 changes the settings of a task: it names no canvases and offers no options.");

  assert.deepEqual(data(await e.call("proposal.yes", { id: 1 })), { id: 1, change: "settings", name: "parcels", next: null, tile: null, placements: [], tried: null });
  assert.deepEqual(data(await e.call("task.get", { name: "parcels" })).task.settings.senders.value, ["post@dhl.nl"]);
  assert.deepEqual(data(await e.call("proposal.list")).proposals, []);
  await until(() => e.connectionEngine.mcpCalls.some((c: any) => c.arguments?.input?.query === 'in:inbox from:("post@dhl.nl")'), "the run after the yes");
});

test("widget.make takes the settings of a file of format 6: one without a default must be given, the others take theirs", async (t) => {
  const search = { ...OPERATIONS.find((o) => o.id === "inbox.list")!, id: "mail.search", title: "Search mail", digest: "digest-gmail-mail.search", input: SEARCH.input };
  const e = await withWidgets(t, [...OPERATIONS, search]);
  const c = await bareCanvas(e.call, "Ochtend");
  const file = {
    format: 6, id: "parcels", version: 1, group: "day", wall: "valley-cloud", name: "Parcels", line: "Mail about your parcels.", taskName: "Parcels",
    when: { rrule: "FREQ=HOURLY" },
    settings: { senders: { kind: "list", label: "Senders", default: [], sample: ["post@dhl.nl"] }, folder: { ...FOLDER, pick: "Pick a folder", sample: "inbox" } },
    steps: [{ id: "found", source: "gmail", operation: "mail.search", input: { query: QUERY } }],
    tile: { label: "Parcels", sub: "{folder.label}", view: TILE.view },
    sample: { found: { items: [{ subject: "Your parcel is on its way" }] } },
  };
  const make = (settings?: object) => e.call("widget.make", { widget: file, ...(settings ? { settings } : {}), answers: {}, accounts: { gmail: ACCOUNTS.gmail.id }, timeZone: "Europe/Amsterdam", canvases: [c.id] });
  assert.deepEqual(refused(await make()), { kind: "invalid", code: "widget cannot make", detail: 'It needs a value for "Folder" (settings.folder).' }, "the folder has no default: it is given when adding");
  const made = data(await make({ folder: "all" }));
  const { task } = data(await e.call("task.get", { name: made.name }));
  assert.deepEqual([task.settings.folder.value, task.settings.senders.value], ["all", []]);
  const [placed] = data(await e.call("canvas.get", { id: c.id })).placements;
  assert.equal(placed.tile.sub, "All mail");
});

test("a try under way is cancelled as any run is: it ends cancelled, and keeps no result", async (t) => {
  const e = await withParcels(t);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  e.connectionEngine.answerRead = async () => (await held, { outcome: "verified", output: { items: [] } });
  const trying = e.call("task.try", { name: "parcels", values: { folder: "all" } });
  await until(() => e.connectionEngine.mcpCalls.some((c: any) => c.tool === "run_read"), "the read under way");
  const [run] = data(await e.call("run.list", { limit: 1 })).runs;
  assert.equal(run.task, 'try of "parcels"');
  const cancelling = e.call("run.cancel", { id: run.id });
  release();
  assert.deepEqual(data(await cancelling), { run: run.id, outcome: { kind: "cancelled" } });
  const tried = data(await trying);
  assert.deepEqual([tried.outcome, tried.ok, tried.result], [{ kind: "cancelled" }, false, null]);
  assert.equal(refused(await e.call("run.cancel", { id: run.id })).kind, "refused");
});
