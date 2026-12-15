import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { account, MAIL, read, REDDIT, withTask } from "./support/task.ts";

test("task run issues a run token for the task's accounts, reads over one session, and the token ends with it", async (t) => {
  const e = await withTask(t);
  const ce = e.connectionEngine;
  const answer = await e.command("task", "run", "morning");
  assert.deepEqual(answer, { ok: true, output: 'The run of "morning" is done. Its result: result "morning"' });

  assert.equal(ce.tokens.length, 1);
  const [token] = ce.tokens;
  assert.deepEqual([token.kind, token.accounts, token.issuedBy], ["run", [MAIL, REDDIT], "assistant-engine"]);
  assert.equal(token.endedWhy, "session closed");
  assert.equal(token.expiresAt - token.issuedAt, 600_000, "the token lives no longer than the run may");

  assert.deepEqual(ce.mcpSessions.map((s) => [s.token, s.closed]), [[token.id, true]]);
  assert.deepEqual(ce.mcpCalls.map((c) => [c.token, c.tool, c.arguments]), [
    [token.id, "run_read", { account: MAIL, operation: "newest-mails", input: { count: 3 } }],
    [token.id, "run_read", { account: REDDIT, operation: "subreddit-top", input: { subreddit: "nederland" } }],
  ]);
});

test("the result is kept as the task's latest result, apart from the log, and replaced by the next", async (t) => {
  const e = await withTask(t);
  assert.deepEqual(await e.command("result", "morning"), { ok: false, output: 'The task "morning" has no result yet.' });
  await e.command("task", "run", "morning");
  const first = await e.command("result", "morning");
  assert.equal(first.ok, true);
  assert.match(first.output, /CONTENT-newest-mails-3/);
  assert.match(first.output, /CONTENT-subreddit-top-nederland/);
  assert.match(first.output, /^Run 1 of "morning", 2026-11-22 08:00:00 UTC:/);

  e.connectionEngine.answerRead = () => ({ outcome: "verified", output: { said: "SECOND" } });
  e.clock.advance(60_000);
  await e.command("task", "run", "morning");
  const second = await e.command("result", "morning");
  assert.match(second.output, /^Run 2 of "morning", 2026-11-22 08:01:00 UTC:/);
  assert.match(second.output, /SECOND/);
  assert.doesNotMatch(second.output, /CONTENT-/);
  await e.restart();
  assert.deepEqual(await e.command("result", "morning"), second);
  assert.deepEqual(await e.command("result", "evening"), { ok: false, output: "no such task (task evening)" });
});

test("the result names each read by its title and account name, as the connection engine has them; by their ids where it has not", async (t) => {
  const e = await withTask(t);
  const ce = e.connectionEngine;
  (ce.operations[0] as { title: string }).title = "Newest mails";
  (ce.operations[1] as { title: string }).title = "Top posts of a subreddit";
  await e.command("task", "run", "morning");
  const [, summary, json] = (await e.command("result", "morning")).output.split("\n\n");
  assert.equal(summary, "A fixed run of 2 steps:\n- Newest mails on test mailbox\n- Top posts of a subreddit on u/tester");
  assert.deepEqual(Object.keys(JSON.parse(json).steps), ["mail", "reddit"], "the JSON keeps the steps' ids");

  ce.answerRead = ({ operation }) => {
    if (operation === "subreddit-top") ce.operations.splice(1, 1);
    return { outcome: "verified", output: {} };
  };
  await e.command("task", "run", "morning");
  assert.equal((await e.command("result", "morning")).output.split("\n\n")[1], "A fixed run of 2 steps:\n- Newest mails on test mailbox\n- subreddit-top on u/tester");

  ce.operations.splice(1, 0, read("reddit", "subreddit-top", [REDDIT]));
  ce.answerRead = ({ operation }) => {
    if (operation === "subreddit-top") ce.accounts.length = 0;
    return { outcome: "verified", output: {} };
  };
  await e.command("task", "run", "morning");
  assert.equal((await e.command("result", "morning")).output.split("\n\n")[1], `A fixed run of 2 steps:\n- newest-mails on ${MAIL}\n- subreddit-top on ${REDDIT}`);
});

test("the log shows the run's trigger, kind, operations, outcome and time; never content or the token", async (t) => {
  const e = await withTask(t);
  e.connectionEngine.answerRead = ({ operation }) => {
    e.clock.advance(1500);
    return { outcome: "verified", output: { said: `CONTENT-${operation}` } };
  };
  await e.command("task", "run", "morning");
  const log = await e.command("log");
  assert.deepEqual(log, {
    ok: true,
    output: [
      'Run 1 of "morning", 2026-11-22 08:00:00 UTC, 3.0 seconds',
      "  started by: the person",
      "  kind: fixed run",
      `  operations: newest-mails on ${MAIL} (verified), subreddit-top on ${REDDIT} (verified)`,
      "  approvals: none",
      "  turns: 0",
      "  result: set",
      "  outcome: done",
    ].join("\n"),
  });

  const secret = e.connectionEngine.tokens[0].secret;
  const everything = [log.output, ...readdirSync(e.home, { recursive: true, encoding: "utf8" })
    .map((f) => path.join(e.home, f)).filter((f) => statSync(f).isFile()).map((f) => readFileSync(f, "latin1"))].join("\n");
  assert.equal(everything.includes(secret.slice(0, 12)), false, "the token, or its first twelve characters, is in the home or the log");
  assert.equal(log.output.includes("CONTENT"), false);
});

test("a read that fails ends the run with its plain reason; the later reads are not called and the result stays", async (t) => {
  const e = await withTask(t);
  const ce = e.connectionEngine;
  await e.command("task", "run", "morning");
  const before = await e.command("result", "morning");

  ce.answerRead = ({ operation }) => operation === "newest-mails"
    ? { outcome: "failed", reason: "signed-out", detail: "step 1: the page shows a sign-in form" }
    : { outcome: "verified", output: {} };
  ce.mcpCalls.length = 0;
  const answer = await e.command("task", "run", "morning");
  assert.deepEqual(answer, { ok: false, output: 'The run of "morning" ended: signed out (account test mailbox).' });
  assert.deepEqual(ce.mcpCalls.filter((c) => c.tool === "run_read").map((c) => c.arguments.operation), ["newest-mails"]);
  assert.equal(ce.tokens[1].endedWhy, "session closed");
  assert.deepEqual(await e.command("result", "morning"), before);
  const log = (await e.command("log")).output;
  assert.match(log, new RegExp(`Run 2 of "morning".*\\n.*\\n.*\\n  operations: newest-mails on ${MAIL} \\(failed\\)\\n  approvals: none\\n  turns: 0\\n  outcome: signed out \\(account test mailbox\\)$`));
});

test("other failures of a read, and a read the connection engine refuses, end the run in plain words", async (t) => {
  const e = await withTask(t);
  const ce = e.connectionEngine;
  const cases: Array<[unknown, string]> = [
    [{ outcome: "failed", reason: "challenge", detail: "step 2" }, "site check (account test mailbox)"],
    [{ outcome: "failed", reason: "other-account", detail: "step 1" }, "other account (account test mailbox)"],
    [{ outcome: "failed", reason: "refused-request", detail: "The page's GET https://mail.example/search?q=SECRET-INPUT was refused." },
      "read failed (operation newest-mails; account test mailbox; reason refused-request)"],
  ];
  for (const [result, words] of cases) {
    ce.answerRead = () => result;
    assert.equal((await e.command("task", "run", "morning")).output, `The run of "morning" ended: ${words}.`);
  }
  assert.equal((await e.command("log")).output.includes("SECRET-INPUT"), false, "a read's detail is not in the log");
  ce.operations[0] = read("webmail", "newest-mails", []);
  assert.equal((await e.command("task", "run", "morning")).output,
    'The run of "morning" ended: connection engine refused (detail newest-mails on test mailbox: This read is switched off for this account. Switch it on under Sources.).');
  assert.ok(ce.tokens.every((t) => t.endedWhy === "session closed"));
});

test("a run that cannot start is in the log with its reason, and its token is revoked", async (t) => {
  const e = await withTask(t);
  const ce = e.connectionEngine;
  ce.accounts.splice(1, 1);
  const answer = await e.command("task", "run", "morning");
  assert.equal(answer.ok, false);
  assert.equal(answer.output, 'The run of "morning" ended: connection engine refused (detail the run\'s token: Give the token a list of accounts, each the id of an account of this engine.).');
  assert.match((await e.command("log")).output, /  operations: none\n  approvals: none\n  turns: 0\n  outcome: connection engine refused \(detail the run's token/);

  ce.accounts.splice(1, 0, account(REDDIT, "reddit", "u/tester"));
  ce.refuseSessions = true;
  const refused = await e.command("task", "run", "morning");
  assert.equal(refused.output, 'The run of "morning" ended: connection engine refused (detail the connection engine refused the run\'s session: The stand-in refuses to open a session.).');
  assert.equal(ce.tokens.at(-1)!.endedWhy, "revoked");
});

test("a read that gets no answer is in the log as used, and the run ends in plain words", async (t) => {
  const e = await withTask(t);
  e.connectionEngine.answerRead = () => {
    throw new Error("the connection engine went away");
  };
  const answer = await e.command("task", "run", "morning");
  assert.equal(answer.output, 'The run of "morning" ended: connection engine refused (detail the connection engine did not answer run_read).');
  assert.match((await e.command("log")).output, new RegExp(`  operations: newest-mails on ${MAIL} \\(no answer\\)\n`));
});

test("task run refuses a task it does not know", async (t) => {
  const e = await withTask(t);
  assert.deepEqual(await e.command("task", "run", "evening"), { ok: false, output: "no such task (task evening)" });
  assert.equal(e.connectionEngine.tokens.length, 0);
});
