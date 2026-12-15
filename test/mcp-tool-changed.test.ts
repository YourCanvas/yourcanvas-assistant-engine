import assert from "node:assert/strict";
import { test } from "node:test";
import { problemOf } from "../src/tiles.ts";
import { data } from "./support/canvas.ts";
import { account, MAIL, read, REDDIT, withTask } from "./support/task.ts";

const server = (state: string) => ({
  account: REDDIT, url: "https://notes.example/mcp", name: "Notes", addedAt: "2026-12-10T08:00:00.000Z", listedAt: "2026-12-10T08:00:00.000Z", problem: null, keyed: false,
  tools: [{ name: "subreddit-top", title: "Top posts", description: "", input: { type: "object" }, hints: {}, state, on: state !== "changed", mode: "ask" }],
});

async function withMcpTask(t: Parameters<typeof withTask>[0]) {
  const e = await withTask(t);
  const ce = e.connectionEngine;
  ce.accounts[1] = { ...account(REDDIT, `mcp:${REDDIT}`, "Notes"), kind: "mcp" };
  ce.operations[1] = { ...read(`mcp:${REDDIT}`, "subreddit-top", [REDDIT]), effect: "read" };
  return { e, ce };
}

test("a run with a step on a tool its MCP server changed calls nothing and waits for the person: not a failure", async (t) => {
  const { e, ce } = await withMcpTask(t);
  ce.mcpServers = [server("changed")];
  const answer = await e.command("task", "run", "morning");
  assert.match(answer.output, /tool changed \(account 1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9; operation subreddit-top\)/);
  assert.deepEqual(ce.mcpCalls.filter((c) => c.tool === "run_read"), [], "no read ran, not even the one before it");
  const morning = data(await e.call("task.list")).tasks.find((x: any) => x.name === "morning");
  assert.deepEqual([morning.last.outcome.kind, morning.last.ok], ["tool changed", true]);

  ce.mcpServers = [server("active")];
  assert.equal((await e.command("task", "run", "morning")).ok, true, "once the person looked, the next run reads");
});

test("the first run after the server changed a tool learns it at the call: that read ends the run the same way", async (t) => {
  const { e, ce } = await withMcpTask(t);
  ce.answerRead = ({ operation }) => (operation === "subreddit-top" ? { outcome: "failed", reason: "changed", detail: "The server changed this tool." } : { outcome: "verified", output: {} });
  assert.match((await e.command("task", "run", "morning")).output, /tool changed \(account [^;]+; operation subreddit-top\)/);
});



test("a tile reads a tool that changed as its own problem, before the fine runs", () => {
  const run = (outcome: object) => ({ outcome }) as unknown as Parameters<typeof problemOf>[0];
  const changed = { kind: "tool changed", account: REDDIT, operation: "search" };
  assert.deepEqual(problemOf(run(changed)), { kind: "a tool changed", outcome: changed });
  assert.equal(problemOf(run({ kind: "signed out", account: "Notes" }))?.kind, "sign in again");
  assert.equal(problemOf(run({ kind: "read failed", operation: "x", account: MAIL, reason: "missing-value" }))?.kind, "the site changed");
});

test("a tool the server changed while the run went on, found by an earlier step's call, ends that run the same way when its step is refused (review S1)", async (t) => {
  const { e, ce } = await withMcpTask(t);
  ce.mcpServers = [server("active")];
  const answer = ce.answerRead;
  ce.answerRead = (call) => {
    if (call.operation === "newest-mails") {
      ce.mcpServers = [server("changed")];
      ce.operations[1] = { ...read(`mcp:${REDDIT}`, "subreddit-top", []), effect: "read" };
    }
    return answer(call);
  };
  assert.match((await e.command("task", "run", "morning")).output, /tool changed \(account [^;]+; operation subreddit-top\)/);
});

test("inside each, a tool the server changed stops the run instead of skipping item after item (review S2)", async (t) => {
  const EACH = {
    name: "each", kind: "fixed run", accounts: [REDDIT], when: "by hand",
    settings: { subs: { kind: "list", label: "Subs", max: 5, value: ["a", "b"] } },
    what: { steps: [{ id: "r", account: REDDIT, operation: "subreddit-top", input: { subreddit: { $item: "value" } }, each: { $setting: "subs", limit: 5 } }] },
  };
  const { e, ce } = await withMcpTask(t);
  const file = `${e.home}/each.json`;
  (await import("node:fs")).writeFileSync(file, JSON.stringify(EACH));
  const added = await e.command("task", "add", file);
  assert.equal(added.ok, true, added.output);
  ce.answerRead = () => ({ outcome: "failed", reason: "changed", detail: "x" });
  ce.mcpCalls.length = 0;
  assert.match((await e.command("task", "run", "each")).output, /tool changed/);
  assert.equal(ce.mcpCalls.filter((c) => c.tool === "run_read" && c.arguments.operation === "subreddit-top").length, 1, "the second item is not read");
});
