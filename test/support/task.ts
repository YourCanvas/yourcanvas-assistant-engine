import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { testEngine } from "./engine.ts";

export const MAIL = "8d0c2f4e-1b9a-4c3d-9e7f-0a1b2c3d4e5f";
export const REDDIT = "1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9";
export const OTHER = "0a0a0a0a-0000-4000-8000-000000000000";

export const account = (id: string, source: string, name: string) => ({ id, source, name, settings: {}, addedAt: "2026-11-20T10:00:00.000Z" });
export const read = (source: string, id: string, on: string[]) => ({
  source, id, title: id, description: `The ${id} read.`, effect: "read", digest: `digest-of-${id}`, input: { type: "object" }, output: { type: "object" }, on,
});

export const TASK = {
  name: "morning",
  kind: "fixed run",
  what: {
    steps: [
      { id: "mail", account: MAIL, operation: "newest-mails", input: { count: 3 } },
      { id: "reddit", account: REDDIT, operation: "subreddit-top", input: { subreddit: "nederland" } },
    ],
  },
  accounts: [MAIL, REDDIT],
  when: "by hand",
};

export async function withTask(t: TestContext, task: object = TASK, options?: Parameters<typeof testEngine>[1]) {
  const e = await testEngine(t, options);
  const ce = e.connectionEngine;
  ce.accounts.push(account(MAIL, "webmail", "test mailbox"), account(REDDIT, "reddit", "u/tester"), account(OTHER, "x", "@other"));
  ce.operations.push(read("webmail", "newest-mails", [MAIL]), read("reddit", "subreddit-top", [REDDIT]), read("x", "timeline", [OTHER]));
  ce.answerRead = ({ operation, input }) => ({ outcome: "verified", output: { from: operation, said: `CONTENT-${operation}-${Object.values(input).join("-")}` } });
  await e.listed();
  const file = path.join(e.home, "task.json");
  writeFileSync(file, JSON.stringify(task));
  const added = await e.command("task", "add", file);
  assert.equal(added.ok, true, added.output);
  return e;
}

