import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { WAIT_LOOK_MS } from "../src/actions.ts";
import { until } from "./support/engine.ts";
import { object, withSteps } from "./support/steps.ts";
import { MAIL, read } from "./support/task.ts";
const SEND = {
  ...read("webmail", "mail.send", []), effect: "action", title: "Send a mail",
  input: object({ to: { type: "string", minLength: 3 }, cc: { type: "string", minLength: 3 }, subject: { type: "string" }, body: { type: "string" } }, ["to", "subject", "body"]),
  output: object({ id: { type: "string" }, to: { type: "string" }, subject: { type: "string" }, sentAt: { type: "string" } }, ["id", "to", "subject", "sentAt"]),
};
const SENT = { ...read("webmail", "sent.get", [MAIL]), title: "Show a sent mail", input: object({ id: { type: "string" } }, ["id"]) };
const OPEN = { id: "open", account: MAIL, operation: "mail.open", input: { id: "m1" } };
const REPLY = { id: "reply", account: MAIL, operation: "mail.send", input: { to: { $from: "open", path: "from" }, subject: "Re: your mail", body: "Thank you, I will look at it." } };
const CHECK = { id: "check", account: MAIL, operation: "sent.get", input: { id: { $from: "reply", path: "id" } } };
const TASK = { name: "reply", kind: "fixed run", what: { steps: [OPEN, REPLY, CHECK] }, accounts: [MAIL], when: "by hand", limits: { seconds: 300 } };

async function withAction(t: Parameters<typeof withSteps>[0], task: object = TASK) {
  const e = await withSteps(t);
  const ce = e.connectionEngine;
  ce.operations.push(structuredClone(SEND), structuredClone(SENT));
  const answer = ce.answerRead;
  ce.answerRead = (call) => (call.operation === "sent.get" ? { outcome: "verified", output: { id: (call.input as any).id, folder: "sent" } } : answer(call));
  assert.equal((await e.save(task)).ok, true);
  const run = (name = "reply") => e.command("task", "run", name);
  const asked = (n: number) => until(() => ce.actions.length === n, `action ${n}`);
  const decide = async (index: number, status: "done" | "denied", receipt?: object) => {
    const action = ce.actions[index];
    Object.assign(action, { status, ...(receipt ? { receipt } : {}) });
    if (status === "done") ce.emit("run finished", { kind: "action", action: action.id, account: action.account, operation: action.operation, outcome: "done" });
    await until(async () => {
      const listed = (await e.call("run.list", { limit: 5 })) as any;
      const seen = listed.data.runs.some((r: any) => r.approvals.some((a: any) => a.id === action.id && a.status === status));
      if (!seen) e.clock.advance(WAIT_LOOK_MS);
      return seen;
    }, "the engine to see what the person decided");
  };
  const lastRun = async () => (await e.command("log")).output.split("\n\n").at(-1)!;
  return { ...e, run, asked, decide, lastRun };
}

const receipt = (to: string) => ({ id: `sent-${to}`, to, subject: "Re: your mail", sentAt: "2026-11-22T08:05:00.000Z" });

test("an action step waits for the person's approval; approved and done, its receipt feeds the next step", async (t) => {
  const e = await withAction(t);
  const ce = e.connectionEngine;
  const events = await e.events();
  const running = e.run();
  await e.asked(1);
  const [action] = ce.actions;
  assert.deepEqual([action.status, action.operation, JSON.parse(String(action.input))], ["pending", "mail.send", { ...REPLY.input, to: "bank@example.org" }]);
  assert.equal(ce.mcpCalls.filter((c) => c.tool === "ask_action").length, 1);
  await until(() => ce.tokens.every((tk) => tk.endedWhy !== null), "the token ended before the wait");
  await until(() => events.events.some((ev) => ev.type === "action waiting" && ev.data.action === action.id), "the action waiting event");

  e.clock.advance(10 * 60_000);
  await e.decide(0, "done", receipt("m1"));
  assert.deepEqual(await running, { ok: true, output: 'The run of "reply" is done. Its result: result "reply"' });
  assert.deepEqual(e.reads().at(-1), ["sent.get", { id: "sent-m1" }]);
  assert.equal(ce.tokens.length, 2, "a new token after the wait, for the steps after it");
  const { markdown, json } = await e.result("reply");
  assert.equal(markdown, "A fixed run of 3 steps:\n- Open a mail on test mailbox\n- Send a mail on test mailbox\n- Show a sent mail on test mailbox");
  assert.deepEqual(json.steps.reply, receipt("m1"));
  const log = await e.lastRun();
  assert.match(log, new RegExp(`\\n  operations: mail\\.open on ${MAIL} \\(verified\\), mail\\.send on ${MAIL} \\(asked\\), sent\\.get on ${MAIL} \\(verified\\)\\n`));
  assert.match(log, new RegExp(`\\n  approvals: mail\\.send on ${MAIL}, action ${action.id}: done\\n`));
  const engine = "assistant-engine";
  assert.ok(ce.requests.filter((r) => r.device === engine).every((r) => r.method === "GET" || /^(POST|DELETE) \/tokens/.test(`${r.method} ${r.path}`)));
});

test("an action step on Without asking runs at once: the run goes on once its event says done, with no decision of the person (V17)", async (t) => {
  const e = await withAction(t);
  const ce = e.connectionEngine;
  (ce.operations as Array<{ id: string; free?: string[] }>).find((o) => o.id === "mail.send")!.free = [MAIL];
  const running = e.run();
  await e.asked(1);
  const [action] = ce.actions;
  assert.equal(action.status, "running");
  Object.assign(action, { status: "done", receipt: receipt("m1") });
  ce.emit("run finished", { kind: "action", action: action.id, account: action.account, operation: action.operation, outcome: "done" });
  assert.deepEqual(await running, { ok: true, output: 'The run of "reply" is done. Its result: result "reply"' });
  assert.match(await e.lastRun(), new RegExp(`\\n  approvals: mail\\.send on ${MAIL}, action ${action.id}: done\\n`));
});

test("an action the person denied stops the run there, saying so; the later steps are not called", async (t) => {
  const e = await withAction(t);
  const running = e.run();
  await e.asked(1);
  await e.decide(0, "denied");
  const { id } = e.connectionEngine.actions[0];
  assert.deepEqual(await running, {
    ok: false, output: `The run of "reply" ended: action not done (action ${id}; status denied).`,
  });
  assert.equal(e.reads().some(([op]) => op === "sent.get"), false);
  assert.match(await e.lastRun(), new RegExp(`\\n  approvals: mail\\.send on ${MAIL}, action ${id}: denied\\n`));
});

test("inside each every item is its own approval, for exactly what it sends; one denied is not done, and the run goes on", async (t) => {
  const each = {
    ...TASK, name: "replies", what: {
      steps: [
        { id: "inbox", account: MAIL, operation: "inbox.list" },
        { ...REPLY, input: { ...REPLY.input, to: { $item: "from" } }, each: { $from: "inbox", items: "items", limit: 5, where: { field: "unread", equals: true } } },
      ],
    },
  };
  const e = await withAction(t, each);
  const ce = e.connectionEngine;
  const running = e.run("replies");
  await e.asked(1);
  await e.decide(0, "done", receipt("m1"));
  await e.asked(2);
  assert.deepEqual(ce.actions.map((a) => JSON.parse(String(a.input)).to), ["bank@example.org", "werk@example.org"]);
  await e.decide(1, "denied");
  assert.equal((await running).ok, true);
  const { markdown, json } = await e.result("replies");
  assert.equal(markdown, "A fixed run of 2 steps:\n- List inbox on test mailbox\n- Send a mail on test mailbox, 1 time, 1 skipped");
  assert.deepEqual(json.steps.reply, [{ item: "m1", output: receipt("m1") }]);
  assert.deepEqual(json.skipped, { reply: [{ item: "m3", reason: { kind: "action not done", action: ce.actions[1].id, status: "denied" } }] });
});

test("a run the engine's restart cut off while it waited is owed, and takes the action over: it is never asked again", async (t) => {
  const e = await withAction(t);
  const ce = e.connectionEngine;
  const running = e.run().catch(() => undefined);
  await e.asked(1);
  await e.stop();
  await running;
  Object.assign(ce.actions[0], { status: "done", receipt: receipt("m1") });
  e.clock.advance(60_000);
  await e.start();
  await until(async () => /outcome: done$/.test(await e.lastRun()), "the owed run");
  const [cut, again] = (await e.command("log")).output.split("\n\n");
  assert.match(cut, /\n  outcome: cut off by a restart \(of engine\)$/);
  assert.match(again, new RegExp(`\\n  approvals: mail\\.send on ${MAIL}, action ${ce.actions[0].id}: done\\n`), "the run that made up for it has the action");
  assert.equal(ce.actions.length, 1);
  assert.equal(ce.mcpCalls.filter((c) => c.tool === "ask_action").length, 1, "no second ask");
  assert.deepEqual(e.reads().at(-1), ["sent.get", { id: "sent-m1" }]);

  const next = e.run();
  await e.asked(2);
  await e.decide(1, "done", receipt("m1"));
  assert.equal((await next).ok, true);
});

test("a run the engine stopped before the connection engine's answer to its ask came is owed too, and takes that action over", async (t) => {
  const e = await withAction(t);
  const ce = e.connectionEngine;
  ce.answerGate = new Promise(() => {});
  const running = e.run().catch(() => undefined);
  await e.asked(1);
  await e.stop();
  await running;
  ce.answerGate = undefined;
  Object.assign(ce.actions[0], { status: "done", receipt: receipt("m1") });
  e.clock.advance(60_000);
  await e.start();
  await until(async () => /outcome: done$/.test(await e.lastRun()), "the owed run");
  assert.equal(ce.mcpCalls.filter((c) => c.tool === "ask_action").length, 1, "no second ask");
  assert.deepEqual(e.reads().at(-1), ["sent.get", { id: "sent-m1" }]);
});

test("after a restart, the same action asked twice in one run is taken over in the order it was asked, each receipt to its own item", async (t) => {
  const twice = {
    ...TASK, name: "twice", what: {
      steps: [
        { id: "inbox", account: MAIL, operation: "inbox.list" },
        { ...REPLY, input: { ...REPLY.input, to: "me@example.org" }, each: { $from: "inbox", items: "items", limit: 5, where: { field: "unread", equals: true } } },
      ],
    },
  };
  const e = await withAction(t, twice);
  const ce = e.connectionEngine;
  const running = e.run("twice").catch(() => undefined);
  await e.asked(1);
  await e.decide(0, "done", receipt("first"));
  await e.asked(2);
  await e.stop();
  await running;
  Object.assign(ce.actions[1], { status: "done", receipt: receipt("second") });
  e.clock.advance(60_000);
  await e.start();
  await until(async () => /outcome: done$/.test(await e.lastRun()), "the owed run");
  assert.equal(ce.actions.length, 2, "no third ask");
  assert.notEqual(ce.actions[0].key, ce.actions[1].key, "each item's ask has a key of its own");
  assert.deepEqual((await e.result("twice")).json.steps.reply, [{ item: "m1", output: receipt("first") }, { item: "m3", output: receipt("second") }]);
});

test("a one question that did its action and then waited for the limit takes that done action over when it runs again: it is never asked again", async (t) => {
  const e = await withAction(t, { ...TASK, name: "ask", kind: "one question", what: { steps: [OPEN, REPLY], prompt: "Say what was sent." } });
  const ce = e.connectionEngine;
  const credentials = path.join(e.home, "credentials.json");
  writeFileSync(credentials, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", credentials)).ok, true);
  e.vendor.limited["claude code"] = { resetsAt: e.clock.now() + 3_600_000 };
  e.starter.script = [{ turn: "Sent it." }];
  const running = e.run("ask");
  await e.asked(1);
  await e.decide(0, "done", receipt("m1"));
  assert.match((await running).output, /ended: waiting for limit/);
  delete e.vendor.limited["claude code"];
  e.clock.advance(3_600_000);
  await until(async () => /outcome: done$/.test(await e.lastRun()), "the owed run");
  assert.equal(ce.actions.length, 1);
  assert.equal(ce.mcpCalls.filter((c) => c.tool === "ask_action").length, 1, "no second ask");
  assert.match(await e.lastRun(), new RegExp(`\\n  approvals: mail\\.send on ${MAIL}, action ${ce.actions[0].id}: done\\n`), "the run that made up for it has the action");
});

test("a fixed run waiting for the person holds up no other run, and a cancelled one leaves its action to the person", async (t) => {
  const e = await withAction(t);
  const ce = e.connectionEngine;
  assert.equal((await e.save({ name: "inbox", kind: "fixed run", what: { steps: [{ id: "inbox", account: MAIL, operation: "inbox.list" }] }, accounts: [MAIL], when: "by hand" })).ok, true);
  const running = e.run();
  await e.asked(1);
  assert.equal((await e.command("task", "run", "inbox")).ok, true);
  const id = Number(/Run (\d+) of "reply"/.exec((await e.command("log")).output)![1]);
  assert.equal((await e.command("run", "cancel", String(id))).ok, true);
  assert.match((await running).output, /ended: cancelled\.$/);
  assert.equal(ce.actions[0].status, "pending", "the action stays with the person");
});

test("an action on an MCP server's tool that failed for its sign-in ends the run signed out; one whose tool the server changed waits for the person", async (t) => {
  for (const [reason, outcome] of [["mcp needs sign-in", "signed out (account test mailbox)"], ["changed", `tool changed (account ${MAIL}; operation mail.send)`]]) {
    const e = await withAction(t);
    const ce = e.connectionEngine;
    for (const a of ce.accounts as any[]) if (a.id === MAIL) a.source = `mcp:${MAIL}`;
    for (const o of ce.operations as any[]) if (o.source === "webmail") o.source = `mcp:${MAIL}`;
    const running = e.run();
    await e.asked(1);
    const [action] = ce.actions;
    Object.assign(action, { status: "failed", reason, detail: "x" });
    ce.emit("run finished", { kind: "action", action: action.id, account: action.account, operation: action.operation, outcome: "failed" });
    let ended: { ok: boolean; output: string } | undefined;
    void running.then((r) => (ended = r));
    await until(() => {
      if (ended === undefined) e.clock.advance(WAIT_LOOK_MS);
      return ended !== undefined;
    }, "the run to end");
    assert.match(ended!.output, new RegExp(`ended: ${outcome.replace(/[()]/g, "\\$&")}`));
  }
});

test("a run that waits for the person's approval does not keep a restart waiting: runs.hold does not count it", async (t) => {
  const e = await withAction(t);
  const running = e.run();
  await e.asked(1);
  await until(async () => ((await e.call("run.list", { limit: 5 })) as any).data.runs.length === 1, "the run");
  await until(async () => ((await e.call("runs.hold", { on: true })) as any).data.running === 0, "the run to park on its approval");
  await e.call("runs.hold", { on: false });
  await e.decide(0, "done", receipt("m1"));
  assert.equal((await running).ok, true);
});

test("an action or read refused with only via browser ends the run with a structured only via browser outcome, not English step stopped or the site changed", async (t) => {
  const e = await withAction(t);
  const ce = e.connectionEngine;
  ce.refuseTool = (tool) => (tool === "ask_action" ? { text: "This account runs Via MCP, and this works only Via browser.", coded: { code: "only via browser" } } : undefined);
  await e.run();
  const [first] = ((await e.call("run.list", { limit: 1 })) as any).data.runs;
  assert.deepEqual(first.outcome, { kind: "only via browser", account: MAIL, operation: "mail.send" });
  ce.refuseTool = undefined;
  ce.answerRead = () => ({ outcome: "failed", reason: "only via browser", detail: "The account runs Via MCP." });
  await e.run();
  const [second] = ((await e.call("run.list", { limit: 1 })) as any).data.runs;
  assert.deepEqual(second.outcome, { kind: "only via browser", account: MAIL, operation: "mail.open" });
  const tile = ((await e.call("tile.add", { tile: { task: "reply", view: { type: "text", value: "ok" } } })) as any).data.tile;
  const shown = ((await e.call("library.list")) as any).data.tiles.find((x: any) => x.tile.id === tile.id);
  assert.deepEqual(shown.tile.problem, { kind: "only via browser", outcome: { kind: "only via browser", account: MAIL, operation: "mail.open" } });
});
