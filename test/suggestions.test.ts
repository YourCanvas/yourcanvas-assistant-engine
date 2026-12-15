import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { toolResults, withAgentTask } from "./support/agent-task.ts";
import { bareCanvas, data } from "./support/canvas.ts";
import { until } from "./support/engine.ts";
import { MAIL } from "./support/task.ts";

const tool = (name: string, args: object = {}) => ({ tool: "assistant-engine", name, arguments: args });
const answers = (run: Parameters<typeof toolResults>[0]) => toolResults(run).map((r) => (r.isError ? { refused: r.text } : JSON.parse(r.text)));

const WAITING = {
  name: "waiting", kind: "fixed run", accounts: [MAIL], when: "by hand",
  what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails", input: { count: 9 } }] },
};
const LIST = { label: "Waiting on you", view: { type: "repeat", items: { $from: "mail", path: "items" }, item: { type: "text", role: "title", value: { $item: "who" } } } };
const WITH_DAYS = { ...LIST, view: { ...LIST.view, item: { type: "row", children: [LIST.view.item, { type: "badge", value: { $item: "days", as: "number", unit: "day" }, tone: { hi: { field: "days", above: 3 } } }] } } };
const HOURLY = { ...WAITING, when: { rrule: "FREQ=HOURLY", timeZone: "Europe/Amsterdam" } };
const THREE = [
  { tile: LIST, why: "The people themselves." },
  { tile: { label: "Waiting on you", view: { type: "text", role: "figure", value: { count: { $from: "mail", path: "items" } } } }, why: "One number." },
  { tile: WITH_DAYS, why: "With the days each waits." },
];

async function withAddedWidget(t: TestContext) {
  const e = await withAgentTask(t);
  e.connectionEngine.answerRead = () => ({ outcome: "verified", output: { items: [{ who: "Eva", days: 4 }, { who: "Daan", days: 1 }] } });
  const c = await bareCanvas(e.call, "Ochtend");
  data(await e.call("conversation.start", {}));
  const send = async (text: string) => {
    const sent = data(await e.call("conversation.send", { id: 1, text }));
    await until(async () => data(await e.call("run.get", { id: sent.run })).run.outcome !== null, `the end of run ${sent.run}`);
    return e.starter.runs.at(-1)!;
  };
  const settled = () => until(async () => data(await e.call("conversation.list")).conversations[0].running === null, "the conversation's turn");
  e.starter.script = [tool("propose_task", { change: "new", task: WAITING, options: THREE }), { turn: "Here it is." }];
  await send("Who is waiting on an answer from me?");
  e.starter.script = [{ turn: "Added Waiting on you to Ochtend." }];
  const yes = data(await e.call("proposal.yes", { id: 1, canvases: [c.id], option: 0 }));
  await until(() => e.starter.runs.length === 2, "the turn after adding");
  await settled();
  return { ...e, send, settled, widget: yes.tile as number, canvas: c.id };
}

test("right after the yes the engine starts one turn in the conversation, told once of the widget; ideas are task proposals on that widget, each with a title and why, none applied before a yes", async (t) => {
  const e = await withAddedWidget(t);
  const after = e.starter.runs[1]!;
  assert.match(after.run.stdin!, /^The person said yes: the widget you proposed stands on their canvas now\./);
  assert.match(after.run.stdin!, new RegExp(`\\n## Widgets the person added since\\n\\n- widget ${e.widget} \\("Waiting on you"\\), of the task "waiting", from your task proposal: it stands on their canvas now\\.\\n\\nYou may offer`));
  const messages = data(await e.call("conversation.get", { id: 1 })).messages;
  assert.deepEqual(messages.map((m: any) => [m.suggests, m.outcome?.kind]), [[null, "done"], [e.widget, "done"]]);
  const ideas = [
    { title: "Show how many days each waits", why: "The days beside each name, in the accent from 3 days.", task: WAITING, tile: { ...WITH_DAYS, size: "wide" } },
    { title: "Read every hour", why: "Fresher, still without AI.", task: HOURLY, tile: LIST },
  ];
  e.starter.script = [tool("suggest_changes", { widget: e.widget, suggestions: ideas }), { turn: "Added. A few ideas:" }];
  const told = await e.send("Any ideas?");
  assert.doesNotMatch(told.run.stdin!, /Widgets the person added/, "told once");
  assert.deepEqual(answers(told), [{ proposals: [2, 3], waits: "The 2 ideas are shown to the person with a Try each; nothing changes before their yes." }]);

  const listed = data(await e.call("proposal.list")).proposals;
  assert.deepEqual(listed.map((p: any) => [p.id, p.change, p.widget, p.suggestion]), [
    [2, "change", e.widget, { title: ideas[0]!.title, why: ideas[0]!.why }],
    [3, "change", e.widget, { title: ideas[1]!.title, why: ideas[1]!.why }],
  ]);
  assert.deepEqual(listed[1].changedFields, ["when"]);
  assert.deepEqual(listed[0].tile, { label: WITH_DAYS.label, view: WITH_DAYS.view }, "its size left out");
  const parts = data(await e.call("conversation.get", { id: 1 })).messages[2].parts.filter((p: any) => p.part.kind === "proposal");
  assert.deepEqual(parts.map((p: any) => [p.part.proposal, p.now.suggestion?.title, p.now.canvases]), [[2, ideas[0]!.title, []], [3, ideas[1]!.title, []]]);

  const tile = async () => data(await e.call("tile.list")).tiles.find((x: any) => x.id === e.widget);
  assert.deepEqual((await tile()).view, LIST.view);
  assert.equal(data(await e.call("task.get", { name: "waiting" })).task.when, "by hand");
  const tried = data(await e.call("proposal.run", { id: 2 }));
  assert.deepEqual(tried.tile.view.items[0].block.children[1].parts, [{ value: { as: "number", value: 4, unit: "day" } }]);
  assert.deepEqual((await tile()).view, LIST.view, "a try changes nothing");
  data(await e.call("proposal.yes", { id: 2 }));
  assert.deepEqual((await tile()).view, WITH_DAYS.view);
  await e.settled();
  assert.equal(e.starter.runs.length, 3);
});

test("one answer offers at most three ideas for a widget, however many calls; the turn after adding one widget is told of that one only", async (t) => {
  const e = await withAddedWidget(t);
  const idea = (title: string, label: string) => ({ title, why: "Better.", task: WAITING, tile: { ...WITH_DAYS, label } });
  e.starter.script = [
    tool("suggest_changes", { widget: e.widget, suggestions: [idea("One", "A"), idea("Two", "B")] }),
    tool("suggest_changes", { widget: e.widget, suggestions: [idea("Three", "C"), idea("Four", "D")] }),
    tool("suggest_changes", { widget: e.widget, suggestions: [idea("Three", "C")] }),
    { turn: "Ideas." },
  ];
  assert.deepEqual(answers(await e.send("Ideas?")).map((a: any) => a.refused ?? a.proposals), [[2, 3], "At most 3 ideas for a widget in one answer: 2 are offered already.", [4]]);
});

test("a conversation answering a message when the person adds its widget starts no second turn: its next message is told", async (t) => {
  const e = await withAgentTask(t);
  e.connectionEngine.answerRead = () => ({ outcome: "verified", output: { items: [] } });
  const c = await bareCanvas(e.call, "Ochtend");
  data(await e.call("conversation.start", {}));
  e.starter.script = [tool("propose_task", { change: "new", task: WAITING, options: THREE }), { hang: true }];
  const busy = data(await e.call("conversation.send", { id: 1, text: "Who is waiting?" }));
  await until(async () => data(await e.call("proposal.list")).proposals.length === 1, "the proposal");
  const yes = data(await e.call("proposal.yes", { id: 1, canvases: [c.id], option: 0 }));
  data(await e.call("conversation.cancel", { id: 1 }));
  assert.equal(e.starter.runs.length, 1, "no turn while it answered");
  e.starter.script = [{ turn: "Nice." }];
  const sent = data(await e.call("conversation.send", { id: 1, text: "Done." }));
  await until(async () => data(await e.call("run.get", { id: sent.run })).run.outcome !== null, "the answer");
  assert.match(e.starter.runs[1]!.run.stdin!, new RegExp(`## Widgets the person added since\\n\\n- widget ${yes.tile} `));
  void busy;
});

test("a widget added while its conversation was busy is not swept into the turn after the next widget: that turn tells its own, the next message the other", async (t) => {
  const e = await withAgentTask(t);
  e.connectionEngine.answerRead = () => ({ outcome: "verified", output: { items: [] } });
  const c = await bareCanvas(e.call, "Ochtend");
  data(await e.call("conversation.start", {}));
  const OTHER_TASK = { ...WAITING, name: "second" };
  e.starter.script = [tool("propose_task", { change: "new", task: WAITING, options: THREE }), tool("propose_task", { change: "new", task: OTHER_TASK, options: THREE }), { hang: true }];
  data(await e.call("conversation.send", { id: 1, text: "Two widgets, please." }));
  await until(async () => data(await e.call("proposal.list")).proposals.length === 2, "the proposals");
  const first = data(await e.call("proposal.yes", { id: 1, canvases: [c.id], option: 0 })).tile;
  data(await e.call("conversation.cancel", { id: 1 }));
  e.starter.script = [{ turn: "Added." }];
  const second = data(await e.call("proposal.yes", { id: 2, canvases: [c.id], option: 0 })).tile;
  await until(() => e.starter.runs.length === 2, "the turn after adding");
  await until(async () => data(await e.call("conversation.list")).conversations[0].running === null, "its end");
  const after = e.starter.runs[1]!.run.stdin!;
  assert.match(after, new RegExp(`- widget ${second} `));
  assert.doesNotMatch(after, new RegExp(`- widget ${first} `));
  e.starter.script = [{ turn: "Sure." }];
  const sent = data(await e.call("conversation.send", { id: 1, text: "Thanks." }));
  await until(async () => data(await e.call("run.get", { id: sent.run })).run.outcome !== null, "the answer");
  assert.match(e.starter.runs[2]!.run.stdin!, new RegExp(`- widget ${first} `));
  assert.doesNotMatch(e.starter.runs[2]!.run.stdin!, new RegExp(`- widget ${second} `));
});

test("suggest_changes refuses what is no idea for a widget on a canvas: another task, no change, the same twice, more than three, words too long, a widget on no canvas", async (t) => {
  const e = await withAddedWidget(t);
  const idea = { title: "Show the days", why: "Who waits longest.", task: WAITING, tile: WITH_DAYS };
  const loose = data(await e.call("tile.add", { tile: { task: "waiting", view: LIST.view } })).tile.id;
  e.starter.script = [
    tool("suggest_changes", { widget: e.widget, suggestions: [{ ...idea, task: { ...WAITING, name: "other" } }] }),
    tool("suggest_changes", { widget: e.widget, suggestions: [{ ...idea, tile: LIST }] }),
    tool("suggest_changes", { widget: e.widget, suggestions: [idea, { ...idea, title: "Again" }] }),
    tool("suggest_changes", { widget: e.widget, suggestions: [idea, idea, idea, idea] }),
    tool("suggest_changes", { widget: e.widget, suggestions: [{ ...idea, title: "x".repeat(61) }] }),
    tool("suggest_changes", { widget: e.widget, suggestions: [{ ...idea, why: "two\nlines" }] }),
    tool("suggest_changes", { widget: loose, suggestions: [idea] }),
    tool("suggest_changes", { widget: e.widget, suggestions: [idea, { ...idea, tile: { ...WITH_DAYS, label: "Clients" } }] }),
    { turn: "Ideas." },
  ];
  const run = await e.send("Thanks!");
  assert.deepEqual(answers(run), [
    { refused: 'suggestions[0].task is the task the widget shows, "waiting", whole: changed, or as it is.' },
    { refused: "suggestions[0] changes nothing: an idea is something the widget does not do yet." },
    { refused: "suggestions[1] is the same change as another idea." },
    { refused: '"suggestions" is one to 3 ideas, each { "title", "why", "task", "tile" }.' },
    { refused: "suggestions[0].title is the idea in a few words on one line, at most 60 characters." },
    { refused: "suggestions[0].why is one line on what it changes, at most 120 characters." },
    { refused: `Widget ${loose} stands on no canvas: ideas are for a widget the person has on a canvas.` },
    { proposals: [2, 3], waits: "The 2 ideas are shown to the person with a Try each; nothing changes before their yes." },
  ]);
  assert.deepEqual(data(await e.call("proposal.list")).proposals.map((p: any) => p.id), [2, 3]);
});

test("an idea that only leaves out the parts the person turned off changes nothing: the yes keeps them off (P44)", async (t) => {
  const e = await withAddedWidget(t);
  const named = { task: "waiting", label: "Waiting", view: { type: "col", children: [{ type: "text", value: "Wie wacht", slot: "Title" }, LIST.view] } };
  data(await e.call("tile.edit", { id: e.widget, tile: { ...named, hidden: ["Title"] } }));
  const { task: _t, ...tile } = named;
  e.starter.script = [
    tool("suggest_changes", { widget: e.widget, suggestions: [{ title: "Same", why: "Nothing new.", task: WAITING, tile }] }),
    { turn: "Ideas." },
  ];
  const run = await e.send("Thanks!");
  assert.deepEqual(answers(run), [{ refused: "suggestions[0] changes nothing: an idea is something the widget does not do yet." }]);
});
