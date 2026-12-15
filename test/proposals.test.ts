import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_TASK, stream, toolResults, withAgentTask } from "./support/agent-task.ts";
import { until } from "./support/engine.ts";
import { MAIL } from "./support/task.ts";

const HOUR = 3_600_000;
const EVENING = {
  name: "evening",
  kind: "fixed run",
  what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails", input: { count: 3 } }] },
  accounts: [MAIL],
  when: { rrule: "FREQ=DAILY;BYHOUR=19;BYMINUTE=0", timeZone: "Europe/Amsterdam" },
};

const tool = (name: string, args?: object) => ({ tool: "assistant-engine", name, ...(args ? { arguments: args } : {}) });
const answers = (run: Parameters<typeof toolResults>[0]) => toolResults(run).map((r) => (r.isError ? { refused: r.text } : JSON.parse(r.text)));

test("an assistant sees the person's tasks: name, kind, when, on or off, last outcome, and each task whole with the widgets that show it", async (t) => {
  const e = await withAgentTask(t);
  assert.equal((await e.command("task", "add", e.save(EVENING))).ok, true);
  assert.equal((await e.command("task", "run", "evening")).ok, true);
  assert.equal((await e.command("task", "off", "evening")).ok, true);
  e.starter.script = [tool("list_tasks"), tool("get_task", { name: "evening" }), tool("get_task", { name: "night" }), { turn: "Seen." }];
  assert.equal((await e.command("task", "run", "morning")).ok, true);

  const [run] = e.starter.runs;
  assert.deepEqual(stream(run)[0].tools.filter((name: string) => name.startsWith("mcp__assistant-engine__")), [
    "mcp__assistant-engine__read_notes", "mcp__assistant-engine__write_notes", "mcp__assistant-engine__set_result", "mcp__assistant-engine__last_result",
    "mcp__assistant-engine__list_tasks", "mcp__assistant-engine__get_task", "mcp__assistant-engine__preview_widget", "mcp__assistant-engine__propose_task", "mcp__assistant-engine__search_memory",
  ]);
  const [list, evening, night] = answers(run);
  assert.deepEqual(list, {
    tasks: [
      { name: "evening", kind: "fixed run", when: EVENING.when, on: false, lastOutcome: "done" },
      { name: "morning", kind: "agent run", when: "by hand", on: true, lastOutcome: "still running" },
    ],
  });
  assert.deepEqual(evening, {
    task: { ...EVENING, what: { steps: [{ ...EVENING.what.steps[0] }] }, limits: { turns: 30, seconds: 600, harnessRunsPerDay: 100 }, on: false },
    tiles: [],
  }, "no widget shows it");
  assert.deepEqual(night, { refused: 'There is no task named "night".' });
});

test("a proposed new task stays off: it is listed for the person, never runs by itself, and no tool starts a task", async (t) => {
  const e = await withAgentTask(t);
  assert.deepEqual(await e.command("proposal"), { ok: true, output: "No task proposal." });
  e.starter.script = [tool("propose_task", { change: "new", task: EVENING }), { turn: "Proposed." }];
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  assert.deepEqual(answers(e.starter.runs[0]), [{ proposal: 1, waits: "Task proposal 1 waits for the person's yes; until then no task changes." }]);

  assert.deepEqual(await e.command("proposal"), {
    ok: true,
    output: [
      'Task proposal 1, from run 1 of "morning", 2026-11-22 08:00:00 UTC: a new task "evening".',
      ...JSON.stringify({ ...EVENING, limits: { turns: 30, seconds: 600, harnessRunsPerDay: 100 }, on: true }, null, 2).split("\n").map((l) => `  ${l}`),
      "Run it by hand: proposal run 1. Then: proposal yes 1, or proposal no 1",
    ].join("\n"),
  });
  assert.deepEqual(await e.command("task", "run", "evening"), { ok: false, output: "no such task (task evening)" });
  e.clock.advance(2 * 24 * HOUR);
  assert.equal((await e.log()).length, 1, "only the run that proposed it: the proposal ran neither on its schedule nor by the tool");
  assert.deepEqual(e.connectionEngine.mcpCalls, []);
});

test("a task proposal runs by hand under its own name; yes makes it the live task, no drops it", async (t) => {
  const e = await withAgentTask(t);
  e.starter.script = [tool("propose_task", { change: "new", task: EVENING }), tool("propose_task", { change: "new", task: { ...EVENING, name: "night" } })];
  assert.equal((await e.command("task", "run", "morning")).ok, true);

  const tried = await e.command("proposal", "run", "1");
  assert.equal(tried.ok, true);
  assert.match(tried.output, /^The run of task proposal 1 is done\.\n\nRun 2 of "task proposal 1", 2026-11-22 08:00:00 UTC:\n\nA fixed run of 1 step:\n/);
  assert.match((await e.log())[1], /^Run 2 of "task proposal 1", .*\n  started by: the person\n/);

  assert.deepEqual(await e.command("proposal", "yes", "1"), {
    ok: true,
    output: 'Said yes to task proposal 1. Saved the task "evening". It runs next at 2026-11-22 18:00:00 UTC. It starts with the result of its try, run 2. Run it with: task run "evening"',
  });
  assert.match((await e.command("result", "evening")).output, /^Run 2 of "evening", 2026-11-22 08:00:00 UTC:\n\nA fixed run of 1 step:\n/);
  assert.match((await e.log())[1], /^Run 2 of "task proposal 1", /);
  assert.deepEqual(await e.command("proposal", "run", "1"), { ok: false, output: "There is no task proposal 1." });
  assert.deepEqual(await e.command("proposal", "no", "2"), { ok: true, output: 'Said no to task proposal 2; no task changed.' });
  assert.deepEqual(await e.command("proposal"), { ok: true, output: "No task proposal." });
  assert.deepEqual(await e.command("task", "run", "night"), { ok: false, output: "no such task (task night)" });

  e.clock.advance(10 * HOUR + 60_000);
  await until(async () => (await e.log()).length === 3, "the scheduled run");
  assert.match((await e.log()).at(-1)!, /^Run 3 of "evening", 2026-11-22 18:00:00 UTC, .*\n  started by: the schedule\n/);
  assert.deepEqual(await e.command("proposal", "yes", "x"), { ok: false, output: "Give one task proposal by its number: proposal yes <id>" });
});

test("a task cannot take the name of a task proposal's runs", async (t) => {
  const e = await withAgentTask(t);
  assert.deepEqual(await e.command("task", "add", e.save({ ...EVENING, name: "task proposal 7" })), {
    ok: false,
    output: 'task invalid (detail The name "task proposal 7" is how the engine names the runs of a task proposal.)',
  });
  assert.deepEqual(await e.command("task", "add", e.save({ ...EVENING, name: 'try of "evening"' })), {
    ok: false,
    output: 'task invalid (detail The name "try of \\"evening\\"" is how the engine names a try of a task\'s settings.)',
  });
});

test("the live task keeps running unchanged until the yes to a change; off and remove are task proposals too", async (t) => {
  const e = await withAgentTask(t);
  assert.equal((await e.command("task", "add", e.save(EVENING))).ok, true);
  const changed = { ...EVENING, what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails", input: { count: 5 } }] }, when: { ...EVENING.when, rrule: "FREQ=DAILY;BYHOUR=7;BYMINUTE=0" } };
  e.starter.script = [
    tool("propose_task", { change: "change", task: changed }),
    tool("propose_task", { change: "remove", name: "evening" }),
    tool("propose_task", { change: "off", name: "morning" }),
  ];
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  const listed = (await e.command("proposal")).output.split("\n\n");
  assert.match(listed[0], /^Task proposal 1, from run 1 of "morning", 2026-11-22 08:00:00 UTC: a change to the task "evening" \(changes what, when\)\.\n  \{\n/);
  assert.deepEqual(listed.slice(1), [
    'Task proposal 2, from run 1 of "morning", 2026-11-22 08:00:00 UTC: remove the task "evening".\nThen: proposal yes 2, or proposal no 2',
    'Task proposal 3, from run 1 of "morning", 2026-11-22 08:00:00 UTC: turn the task "morning" off.\nThen: proposal yes 3, or proposal no 3',
  ]);
  assert.deepEqual(await e.command("proposal", "run", "2"), { ok: false, output: 'Task proposal 2 removes the task "evening": there is nothing to run.' });

  const counts = () => e.connectionEngine.mcpCalls.filter((c) => c.tool === "run_read").map((c) => c.arguments.input.count);
  const ended = async (run: number) => until(async () => /^Run .*, \d+\.\d seconds\n/.test((await e.log())[run - 1] ?? ""), `run ${run}`);
  e.clock.advance(10 * HOUR + 60_000);
  await ended(2);
  assert.match((await e.log()).at(-1)!, /^Run 2 of "evening", 2026-11-22 18:00:00 UTC/);
  assert.deepEqual(counts(), [3], "the live task as it was");
  assert.equal((await e.command("proposal", "run", "1")).ok, true);
  assert.deepEqual(counts(), [3, 5]);
  assert.match((await e.command("result", "evening")).output, /^Run 2 of "evening"/, "the proposal's run leaves the live task's result alone");

  assert.deepEqual(await e.command("proposal", "yes", "1"), { ok: true, output: 'Said yes to task proposal 1. Changed the task "evening". It runs next at 2026-11-23 06:00:00 UTC.' });
  e.clock.advance(12 * HOUR);
  await ended(4);
  assert.match((await e.log()).at(-1)!, /^Run 4 of "evening", 2026-11-23 06:00:00 UTC/);
  assert.deepEqual(counts(), [3, 5, 5]);
  assert.deepEqual(await e.command("proposal", "yes", "3"), { ok: true, output: 'Said yes to task proposal 3. The task "morning" is off: it runs only by hand, until: task on "morning"' });
  assert.deepEqual(await e.command("proposal", "yes", "2"), { ok: true, output: 'Said yes to task proposal 2. Removed the task "evening". Its runs stay in the log.' });
  assert.deepEqual(await e.command("task", "run", "evening"), { ok: false, output: "no such task (task evening)" });
});

test("propose_task refuses in plain words what cannot become a task proposal, and keeps none of it", async (t) => {
  const e = await withAgentTask(t);
  e.starter.script = [
    tool("propose_task", { change: "new", task: AGENT_TASK }),
    tool("propose_task", { change: "change", task: EVENING }),
    tool("propose_task", { change: "change", task: AGENT_TASK }),
    tool("propose_task", { change: "new", task: { ...EVENING, kind: "a script" } }),
    tool("propose_task", { change: "new" }),
    tool("propose_task", { change: "off", name: "evening" }),
    tool("propose_task", { change: "run", name: "morning" }),
  ];
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  assert.deepEqual(answers(e.starter.runs[0]), [
    { refused: 'There is already a task named "morning": propose a change to it.' },
    { refused: 'There is no task named "evening": propose a new task.' },
    { refused: 'This is the task "morning" as it is.' },
    { refused: 'This task cannot be saved. kind must be one of: "fixed run", "one question", "agent run".' },
    { refused: 'Give the whole task: { "change": "new", "task": { ... } }, as the task schema describes it.' },
    { refused: 'There is no task named "evening".' },
    { refused: 'Say which change: "change" is one of "new", "change", "settings", "off", "remove".' },
  ]);
  assert.deepEqual(await e.command("proposal"), { ok: true, output: "No task proposal." });
});

test("a yes or a no waits for the task proposal's own run to end", async (t) => {
  const e = await withAgentTask(t);
  e.starter.script = [tool("propose_task", { change: "new", task: EVENING })];
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  e.connectionEngine.answerRead = async () => (await held, { outcome: "verified", output: { said: "CONTENT" } });
  const run = e.command("proposal", "run", "1");
  await until(() => e.connectionEngine.mcpCalls.some((c) => c.tool === "run_read"), "the proposal's read");
  assert.deepEqual(await e.command("proposal", "yes", "1"), { ok: false, output: "proposal running" });
  assert.deepEqual(await e.command("proposal", "run", "1"), { ok: false, output: "proposal running" });
  release();
  assert.equal((await run).ok, true);
  assert.equal((await e.command("proposal", "yes", "1")).ok, true);
});

test("a yes that waits for the connection engine holds its task proposal: a no, a run or another yes meanwhile is refused", async (t) => {
  const e = await withAgentTask(t);
  e.starter.script = [tool("propose_task", { change: "new", task: EVENING })];
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  const ce = e.connectionEngine;
  ce.down = true;
  ce.holdCuts = true;
  await ce.restart();
  const yes = e.command("proposal", "yes", "1");
  await until(() => ce.held.size >= 1, "the yes waiting");
  const held = { ok: false, output: "Task proposal 1 is being answered already." };
  assert.deepEqual(await e.command("proposal", "no", "1"), held);
  assert.deepEqual(await e.command("proposal", "run", "1"), held);
  assert.deepEqual(await e.command("proposal", "yes", "1"), held);
  ce.down = false;
  ce.cutHeld();
  assert.equal((await yes).ok, true);
  assert.deepEqual(await e.command("proposal"), { ok: true, output: "No task proposal." });
  await until(async () => (await e.command("task", "run", "evening")).ok, "the yes saved the task");
});

test("a yes runs a new task once, an AI task too, unless a try of exactly this proposal ended within a quarter of an hour", async (t) => {
  const e = await withAgentTask(t);
  const SUMMARY = { ...AGENT_TASK, name: "summary", when: EVENING.when };
  e.starter.script = [
    tool("propose_task", { change: "new", task: EVENING }),
    tool("propose_task", { change: "new", task: SUMMARY }),
    tool("propose_task", { change: "new", task: { ...EVENING, name: "night" } }),
  ];
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  const runsOf = async (name: string) => (await e.log()).filter((r) => r.startsWith("Run ") && r.includes(` of "${name}"`));
  const ended = async (name: string, n: number) => until(async () => (await runsOf(name)).filter((r) => /\d+\.\d seconds\n/.test(r)).length === n, `${n} run(s) of ${name}`);

  assert.equal((await e.command("proposal", "yes", "1")).ok, true);
  await ended("evening", 1);
  assert.match((await runsOf("evening"))[0]!, /started by: the person\n/, "run once on the yes, though it is due only at 19:00");

  e.starter.script = [{ turn: "Two new mails." }];
  assert.equal((await e.command("proposal", "yes", "2")).ok, true);
  await ended("summary", 1);
  assert.equal(e.starter.runs.length, 2, "the AI task ran in an agent VM of its own");

  assert.equal((await e.command("proposal", "run", "3")).ok, true);
  e.clock.advance(15 * 60_000 + 1);
  assert.equal((await e.command("proposal", "yes", "3")).ok, true);
  await ended("night", 1);
  assert.match((await e.command("result", "night")).output, /^Run \d+ of "night"/, "a try older than a quarter of an hour stands in until the run ends");
});

test("a yes to a change runs the changed task once", async (t) => {
  const e = await withAgentTask(t);
  assert.equal((await e.command("task", "add", e.save(EVENING))).ok, true);
  const changed = { ...EVENING, what: { steps: [{ id: "mail", account: MAIL, operation: "newest-mails", input: { count: 5 } }] } };
  e.starter.script = [tool("propose_task", { change: "change", task: changed })];
  assert.equal((await e.command("task", "run", "morning")).ok, true);
  const counts = () => e.connectionEngine.mcpCalls.filter((c) => c.tool === "run_read").map((c) => c.arguments.input.count);
  assert.equal((await e.command("proposal", "yes", "1")).ok, true);
  await until(() => counts().length === 1, "the changed task's run");
  assert.deepEqual(counts(), [5]);
});
