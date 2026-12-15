import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { testEngine } from "./engine.ts";
import { account, MAIL, read, REDDIT } from "./task.ts";

export const AGENT_TASK = {
  name: "morning",
  kind: "agent run",
  what: { prompt: "Summarise my three newest mails." },
  accounts: [MAIL, REDDIT],
  when: "by hand",
};

export async function withAgentTask(t: TestContext, task: object = AGENT_TASK, options?: Parameters<typeof testEngine>[1]) {
  const e = await testEngine(t, options);
  const ce = e.connectionEngine;
  ce.accounts.push(account(MAIL, "webmail", "test mailbox"), account(REDDIT, "reddit", "u/tester"));
  ce.operations.push(read("webmail", "newest-mails", [MAIL]), read("reddit", "subreddit-top", [REDDIT]));
  ce.answerRead = ({ operation }) => ({ outcome: "verified", output: { said: `CONTENT-${operation}` } });
  await e.listed();
  const credentials = path.join(e.home, "credentials.json");
  writeFileSync(credentials, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", credentials)).ok, true);
  const save = (what: object) => {
    const file = path.join(e.home, "task.json");
    writeFileSync(file, JSON.stringify(what));
    return file;
  };
  const added = await e.command("task", "add", save(task));
  assert.equal(added.ok, true, added.output);
  const log = async () => (await e.command("log")).output.split("\n\n");
  const lastRun = async () => (await log()).at(-1)!;
  return { ...e, save, log, lastRun };
}

type Event = { type: string; subtype?: string; [key: string]: any };
type StarterRun = { events: { stream: string; line: string }[] };
export const stream = (run: StarterRun): Event[] =>
  run.events.filter((e) => e.stream === "stdout").map((e) => JSON.parse(e.line)).filter((e) => typeof e.type === "string");
export const toolResults = (run: StarterRun) =>
  stream(run).filter((e) => e.type === "user").flatMap((e) => e.message.content).map((c: any) => Array.isArray(c.content)
    ? { text: c.content.find((p: any) => p.type === "text")?.text as string, isError: c.is_error as boolean, pictures: c.content.filter((p: any) => p.type === "image").length as number }
    : { text: c.content as string, isError: c.is_error as boolean });
