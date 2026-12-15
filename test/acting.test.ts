import { bareCanvas } from "./support/canvas.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { PROPOSE_TASK } from "../src/engine-tools.ts";
import { WAIT_LOOK_MS } from "../src/actions.ts";
import { until } from "./support/engine.ts";
import { object, withSteps } from "./support/steps.ts";
import { MAIL, read } from "./support/task.ts";

const SEND = {
  ...read("webmail", "mail.send", []), effect: "action", title: "Send a mail",
  input: object({ to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } }, ["to", "subject", "body"]),
  output: object({ id: { type: "string" } }, ["id"]),
};
const OPEN = { id: "open", account: MAIL, operation: "mail.open", input: { id: "m1" } };
const REPLY = { id: "reply", account: MAIL, operation: "mail.send", input: { to: { $from: "open", path: "from" }, subject: "Re: your mail", body: "Thank you." } };
const REPLYING = { name: "reply", kind: "fixed run", what: { steps: [OPEN, REPLY] }, accounts: [MAIL], when: "by hand", limits: { seconds: 300 } };
const READING = { name: "inbox", kind: "fixed run", what: { steps: [OPEN] }, accounts: [MAIL], when: "by hand" };
const BUTTON = { task: "reply", view: { type: "col", gap: "sm", children: [{ type: "text", role: "head", value: "The newest mail", key: "text", lines: 3 }, { type: "button", text: "Reply" }] } };
const STRIP = { task: "reply", view: { type: "col", gap: "md", children: [{ type: "text", role: "head", value: "Mail", key: "text", lines: 3, grow: true }, { type: "ask", value: "Your reply waits" }] } };
const blocks = (node: any, type: string): any[] => [...(node.type === type ? [node] : []), ...(node.children ?? []).flatMap((c: any) => blocks(c, type))];

const data = (answer: { ok: boolean; data?: unknown; error?: unknown }): any => {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.data;
};

const refusedKind = (answer: { ok: boolean; error?: any }) => (answer.ok ? undefined : answer.error.kind);

async function withButton(t: Parameters<typeof withSteps>[0]) {
  const e = await withSteps(t);
  e.connectionEngine.operations.push(structuredClone(SEND));
  for (const task of [REPLYING, READING]) assert.equal((await e.save(task)).ok, true);
  const canvas = (await bareCanvas(e.call, "Ochtend"));
  return { ...e, canvas };
}

test("an action's button and a strip are kept; the button is drawn, the strip only while the run waits, and the drawn tile names the action to approve", async (t) => {
  const e = await withButton(t);
  const button = data(await e.call("tile.add", { tile: BUTTON })).tile;
  const strip = data(await e.call("tile.add", { tile: STRIP })).tile;
  assert.deepEqual([blocks(button.view, "button"), blocks(button.view, "ask"), blocks(strip.view, "ask"), blocks(strip.view, "button")],
    [[{ type: "button", text: "Reply" }], [], [{ type: "ask", value: "Your reply waits" }], []]);
  for (const tile of [button, strip]) data(await e.call("placement.add", { tile: tile.id, canvases: [e.canvas.id] }));
  const drawnNow = async () => data(await e.call("canvas.get", { id: e.canvas.id })).placements.map((p: any) => p.tile);
  const [b, s] = await drawnNow();
  assert.deepEqual([blocks(b.view, "button"), blocks(b.view, "text")[0].parts, b.waiting], [[{ type: "button", text: "Reply" }], [{ text: "The newest mail" }], null]);
  assert.deepEqual([blocks(s.view, "ask"), s.waiting, s.approval], [[], null, null], "no strip while no approval waits");
  assert.equal(e.connectionEngine.actions.length, 0, "drawing asks for nothing");

  const running = e.command("task", "run", "reply").catch(() => undefined);
  await until(() => e.connectionEngine.actions.length === 1, "the action asked");
  const [action] = e.connectionEngine.actions;
  await until(async () => (await drawnNow()).every((tile: any) => tile.waiting?.for === "approval"), "the tiles to wait");
  for (const tile of await drawnNow()) {
    assert.equal(tile.waiting.action, action.id);
    assert.deepEqual(tile.approval, { action: action.id, run: tile.waiting.run, trigger: "person" });
    assert.equal(tile.running, true);
  }
  assert.deepEqual(blocks((await drawnNow())[1].view, "ask"), [{ type: "ask", parts: [{ text: "Your reply waits" }] }], "the strip while its approval waits");
  assert.equal(action.status, "pending", "the engine never approves");
  await e.stop();
  await running;
});

test("a press names its own run at once: task.run with started answers with the run's id before it waits for an approval, and quiet goes to its run finished", async (t) => {
  const e = await withButton(t);
  const stream = await e.events();
  const answer = data(await e.call("task.run", { name: "reply", started: true, quiet: true }));
  assert.deepEqual(Object.keys(answer), ["run"], "its id only");
  await until(() => stream.events.some((ev) => ev.type === "action waiting"), "the approval to wait");
  assert.equal(stream.events.find((ev) => ev.type === "action waiting")!.data.run, answer.run, "the approval that waits is this press's run");
  e.connectionEngine.actions[0]!.status = "denied";
  await until(async () => {
    e.clock.advance(WAIT_LOOK_MS);
    return stream.events.some((ev) => ev.type === "run finished");
  }, "the run's end");
  const { outcome } = data(await e.call("run.get", { id: answer.run })).run;
  assert.deepEqual(stream.events.find((ev) => ev.type === "run finished")!.data, { run: answer.run, task: "reply", outcome, quiet: true });
  assert.equal(refusedKind(await e.call("task.run", { name: "nothing", started: true })), "not found", "a refusal before its start still comes back");
});

test("a button or a strip on a task that never asks for an action is refused; propose_task's tile takes them", async (t) => {
  const e = await withButton(t);
  const never = "This widget's task never asks for an action: a button or an approval strip would do nothing. Give the task an action step, or show it without them.";
  for (const tile of [{ ...BUTTON, task: "inbox" }, { ...STRIP, task: "inbox" }]) {
    const answer = await e.call("tile.add", { tile }) as any;
    assert.deepEqual([answer.ok, answer.error.code, answer.error.detail], [false, "tile invalid", never]);
  }
  const mimic = await e.call("tile.add", { tile: { ...BUTTON, view: { ...BUTTON.view, children: [BUTTON.view.children[0], { type: "button", text: "Approve" }] } } }) as any;
  assert.match(JSON.stringify(mimic.error), /never approves/);
  const view = (PROPOSE_TASK.inputSchema as any).properties.tile.properties.view.properties;
  assert.deepEqual([view.type.enum.includes("button"), view.type.enum.includes("ask"), view.tap.anyOf[0].enum.includes("run"), view.text.anyOf.some((t: any) => t.type === "string" && t.maxLength === 20)], [true, true, true, true], "a button's words beside thread's value");
});

test("a tile without a button or a strip, on a task that only reads, is kept and drawn without them", async (t) => {
  const e = await withButton(t);
  const kept = data(await e.call("tile.add", { tile: { task: "inbox", label: "Mail", view: { type: "text", role: "head", value: "Mail" } } })).tile;
  assert.deepEqual(Object.keys(kept).sort(), ["id", "label", "task", "view"]);
  data(await e.call("placement.add", { tile: kept.id, canvases: [e.canvas.id] }));
  const [drawn] = data(await e.call("canvas.get", { id: e.canvas.id })).placements;
  assert.deepEqual(drawn.tile.view, { type: "text", role: "head", parts: [{ text: "Mail" }] });
});
