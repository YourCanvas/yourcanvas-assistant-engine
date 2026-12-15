import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Ajv } from "ajv";
import { testEngine } from "./support/engine.ts";
import { account, read } from "./support/task.ts";

const FILE = path.join(import.meta.dirname, "../examples/morning-summary.json");
const MAIL = "your-gmail-account-id";
const X = "your-x-account-id";
const REDDIT = "your-reddit-account-id";

const INPUTS: Record<string, object> = {
  "inbox.list": { type: "object", properties: {}, additionalProperties: false },
  "home.list": { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100 } }, required: ["limit"], additionalProperties: false },
  "feed.list": {
    type: "object",
    properties: { subreddit: { type: "string", pattern: "^[A-Za-z0-9_]{2,21}$" }, sort: { enum: ["hot", "new", "top", "rising"] }, limit: { type: "integer", minimum: 1, maximum: 100 } },
    required: ["limit"], additionalProperties: false,
  },
};

test("the example saves as a one question task that runs every morning, and reads mail, X and r/nederland", async (t) => {
  const e = await testEngine(t);
  const ce = e.connectionEngine;
  ce.accounts.push(account(MAIL, "gmail", "my mail"), account(X, "x", "@me"), account(REDDIT, "reddit", "u/me"));
  ce.operations.push(read("gmail", "inbox.list", [MAIL]), read("x", "home.list", [X]), read("reddit", "feed.list", [REDDIT]));
  ce.answerRead = ({ operation }) => ({ outcome: "verified", output: { items: [`CONTENT-${operation}`] } });
  await e.listed();
  const signIn = path.join(e.home, "credentials.json");
  writeFileSync(signIn, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", signIn)).ok, true);

  assert.deepEqual(await e.command("task", "add", FILE), {
    ok: true,
    output: 'Saved the task "morning summary". It runs next at 2026-11-23 06:00:00 UTC. Run it with: task run "morning summary"',
  });

  e.vendor.claudeReply = () => "ANSWER-the morning.";
  e.starter.script = [{ turn: "Answer." }];
  assert.equal((await e.command("task", "run", "morning summary")).ok, true);
  const reads = ce.mcpCalls.filter((c) => c.tool === "run_read").map((c) => c.arguments as { account: string; operation: string; input: object });
  assert.deepEqual(reads.map((r) => [r.operation, r.account]), [["inbox.list", MAIL], ["home.list", X], ["feed.list", REDDIT]]);
  assert.equal((reads[2].input as { subreddit: string }).subreddit, "nederland");
  const ajv = new Ajv();
  for (const r of reads) assert.equal(ajv.validate(INPUTS[r.operation], r.input), true, `${r.operation}: ${ajv.errorsText()}`);
  const [run] = e.starter.runs;
  assert.equal(run.harness, "claude code");
  assert.match(run.run.stdin ?? "", /my three newest mails, my X timeline and r\/nederland/);
  const [logged] = (await e.command("log")).output.split("\n\n");
  assert.match(logged, /\n {2}kind: one question\n/);
  assert.match(logged, /\n {2}turns: 1\n[^]*\n {2}outcome: done$/);
});
