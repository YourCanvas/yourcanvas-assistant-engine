import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { until } from "./engine.ts";
import { object, withSteps } from "./steps.ts";
import { MAIL, read } from "./task.ts";

export const data = (answer: { ok: boolean; data?: unknown; error?: unknown }): any => {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.data;
};
export const refused = (answer: { ok: boolean; error?: any }) => {
  assert.equal(answer.ok, false, JSON.stringify(answer));
  return answer.error as { kind: string; message?: string; code?: string; [value: string]: any };
};

export const COUNT = { ...read("webmail", "inbox.count", [MAIL]), title: "Count unread mail", output: object({ unread: { type: "integer" }, newest: { type: "string" }, balance: { type: "number" } }) };
export const MAIL_TASK = {
  name: "mail", kind: "fixed run", accounts: [MAIL], when: "by hand",
  what: { steps: [{ id: "count", account: MAIL, operation: "inbox.count" }, { id: "inbox", account: MAIL, operation: "inbox.list" }] },
};
export const FIGURE = {
  task: "mail",
  view: { type: "col", gap: "sm", children: [{ type: "text", role: "figure", value: { $from: "count", path: "unread", as: "number" }, key: "value" }, { type: "text", role: "meta", value: "mails die ertoe doen", key: "label", lines: 2 }] },
};
export const ROWS = {
  task: "mail",
  view: { type: "repeat", items: { $from: "inbox", path: "items" }, limit: 2, fill: true, divide: true, item: { type: "row", gap: "sm", children: [{ type: "text", role: "title", value: { $item: "from", as: "text" }, key: "lead" }, { type: "text", role: "title", value: { $item: "subject", as: "text" }, key: "text", lines: 2, grow: true }] } },
};
export const PHOTO = { task: null, view: { type: "col", gap: "sm", children: [{ type: "image", photo: "denali", fit: "fill", grow: true }, { type: "text", role: "meta", value: "Denali", key: "caption", lines: 2 }] } };

type Call = (name: string, input?: object) => Promise<{ ok: boolean; data?: unknown; error?: unknown }>;

export async function removing(call: Call, command: "canvas.remove" | "canvas.clear" | "placement.remove", id: number) {
  const state = async () => JSON.stringify(await Promise.all(["canvas.list", "tile.list", "task.list"].map(async (c) => data(await call(c)))));
  const before = await state();
  const dry = data(await call(command, { id, dryRun: true }));
  assert.equal(await state(), before, `${command}'s dry run changes nothing`);
  const done = data(await call(command, { id }));
  assert.deepEqual(dry, done, `${command}'s dry run answers as it does`);
  return done;
}

export async function bareCanvas(call: (name: string, input?: object) => Promise<{ ok: boolean; data?: unknown; error?: unknown }>, name = "Ochtend", more: object = {}) {
  const canvas = data(await call("canvas.add", { name, ...more })).canvas;
  for (const p of data(await call("canvas.get", { id: canvas.id })).placements) if (p.tile.kind === "text") data(await call("tile.remove", { id: p.tile.id }));
  return canvas;
}

export async function withCanvas(t: TestContext, options?: Parameters<typeof withSteps>[1]) {
  const e = await withSteps(t, options);
  const ce = e.connectionEngine;
  ce.operations.push(structuredClone(COUNT));
  const answer = ce.answerRead;
  ce.answerRead = (call) => (call.operation === "inbox.count" ? { outcome: "verified", output: { unread: 3, newest: "2026-11-22T07:40:00.000Z", balance: 18420.5 } } : answer(call));
  assert.equal((await e.save(MAIL_TASK)).ok, true);
  const canvas = async (name = "Ochtend", more: object = {}) => bareCanvas(e.call, name, more);
  const tile = async (given: object = FIGURE) => data(await e.call("tile.add", { tile: given })).tile;
  const settled = () => until(async () => data(await e.call("run.list", {})).runs.every((r: any) => r.outcome !== null), "the runs to end");
  const place = async (c: number, tl: number, more: object = {}) => {
    const runs = data(await e.call("run.list", {})).runs.length;
    const added = data(await e.call("placement.add", { tile: tl, canvases: [c], ...more }));
    if (added.taskOn && data(await e.call("task.get", { name: added.taskOn })).task.kind === "fixed run") {
      await until(async () => data(await e.call("run.list", {})).runs.length > runs, "the read at placing");
      await settled();
    }
    return added.placements[0];
  };
  const drawn = async (c: number) => data(await e.call("canvas.get", { id: c })).placements.map((p: any) => p.tile);
  return { ...e, canvas, tile, place, drawn };
}
