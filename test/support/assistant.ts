import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { homePaths } from "../../src/home.ts";
import type { Harness } from "../../src/tasks.ts";
import { testEngine } from "./engine.ts";
import { TASK as FIXED, withTask } from "./task.ts";

export const data = (answer: { ok: boolean; data?: unknown; error?: unknown }): any => {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.data;
};
export const refusal = (answer: { ok: boolean; error?: { kind: string; message?: string; code?: string; [value: string]: any } }) => {
  assert.equal(answer.ok, false, JSON.stringify(answer));
  return answer.error!;
};

export const QUESTION = { ...FIXED, name: "summary", kind: "one question", what: { steps: FIXED.what.steps, prompt: "Summarise." } };

export type E = Awaited<ReturnType<typeof testEngine>>;

export async function signIn(e: E, harness: Harness) {
  const file = path.join(e.home, "sign-in.json");
  writeFileSync(file, JSON.stringify(harness === "codex" ? e.vendor.codexSignIn() : e.vendor.claudeSignIn()));
  const taken = await e.command("sign-in", "take", harness, file);
  assert.equal(taken.ok, true, taken.output);
}

export async function withTasks(t: TestContext, harnesses: Harness[], { atStart = false, image, fetch }: { atStart?: boolean; image?: string; fetch?: (harness: Harness) => Promise<void> } = {}) {
  const e = await withTask(t, FIXED, {
    ...(atStart ? { before: (home, vendor) => harnesses.forEach((h) => signedIn(home, h, h === "codex" ? vendor.codexSignIn() : vendor.claudeSignIn())) } : {}),
    ...(image ? { image } : {}),
    ...(fetch ? { fetch } : {}),
  });
  data(await e.call("task.add", { task: QUESTION }));
  if (!atStart) for (const h of harnesses) await signIn(e, h);
  e.starter.script = [{ turn: "Answer." }];
  const run = async (name = "summary") => {
    const ended = await e.call("task.run", { name });
    const id = ended.ok ? (ended.data as any).run : undefined;
    return id === undefined ? { ended } : { ended, run: data(await e.call("run.get", { id })).run };
  };
  return { ...e, run };
}

export function refuse(e: E, harness: Harness) {
  const file = homePaths(e.home).signIn(harness);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), refused: new Date(e.clock.now()).toISOString() }));
}

export function signedIn(home: string, harness: Harness, signIn: object) {
  writeFileSync(homePaths(home).signIn(harness), JSON.stringify(signIn), { mode: 0o600 });
}

