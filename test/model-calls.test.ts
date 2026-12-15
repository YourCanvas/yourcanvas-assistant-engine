import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AGENT_TASK, withAgentTask } from "./support/agent-task.ts";

type Line = { step?: string; status?: number; [key: string]: unknown };
const steps = (run: { events: { stream: string; line: string }[] }): Line[] =>
  run.events.filter((e) => e.stream === "stdout").map((e) => JSON.parse(e.line) as Line).filter((l) => l.step !== undefined);

test("Claude Code's model calls are counted: past the run's turns and one, a call is refused as a used-up limit and the run stops at its limit; count_tokens costs nothing and is not counted", async (t) => {
  const e = await withAgentTask(t, { ...AGENT_TASK, limits: { turns: 2 } });
  e.starter.script = [{ model: "1" }, { model: "t", path: "/v1/messages/count_tokens" }, { model: "2" }, { model: "t", path: "/v1/messages/count_tokens" }, { model: "3" }, { model: "4" }];
  assert.deepEqual(await e.command("task", "run", "morning"), { ok: false, output: 'The run of "morning" ended: at limit.' });
  assert.deepEqual(steps(e.starter.runs[0]).map((s) => s.status), [200, 200, 200, 200, 200, 429]);
  assert.equal(e.vendor.calls.filter((c) => c.path === "/v1/messages").length, 3, "the vendor got the turns and one more");
  e.starter.script = [{ model: "1" }];
  assert.equal((await e.command("task", "run", "morning")).ok, true, "the harness's own limit is not marked used up");
});

async function withCodexTask(t: TestContext, task: object) {
  const e = await withAgentTask(t, task);
  const file = path.join(e.home, "auth.json");
  writeFileSync(file, JSON.stringify(e.vendor.codexSignIn()));
  assert.equal((await e.command("sign-in", "take", "codex", file)).ok, true);
  await e.useHarness("codex");
  return e;
}

test("Codex's model calls are counted over SSE, and each response.create in its WebSocket that asks for an answer: past the most, refused as its used-up limit", async (t) => {
  const e = await withCodexTask(t, { ...AGENT_TASK, limits: { turns: 1 } });
  e.starter.script = [{ model: "1" }, { model: "2" }, { model: "3" }];
  assert.deepEqual(await e.command("task", "run", "morning"), { ok: false, output: 'The run of "morning" ended: at limit.' });
  assert.deepEqual(steps(e.starter.runs[0]).filter((s) => s.step === "model").map((s) => s.status), [200, 200, 429]);

  e.vendor.webSocket = "echo";
  const responses = "/backend-api/codex/responses";
  e.starter.script = [{ webSocket: responses }, { webSocket: responses }];
  await e.command("task", "run", "morning");
  assert.deepEqual(steps(e.starter.runs[1]).filter((s) => s.step === "websocket").map((s) => [s.echoed, s.refused]),
    [[true, undefined], [true, undefined], [false, "The engine waits for the limit to be back."]]);
});
