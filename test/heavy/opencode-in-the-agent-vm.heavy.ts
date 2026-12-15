import assert from "node:assert/strict";
import { test } from "node:test";
import { CHAT_PATH, FREE_CHAT_PATH } from "../stand-ins/vendor.ts";
import { baseConfig, openCodeVm, type OpenCodeVm } from "../support/opencode-vm.ts";
import { guest } from "../../src/starter.ts";

const MODEL = "stand-in/model";
const ENGINE_TOOLS = ["connection-engine_ask_action", "connection-engine_get_action", "connection-engine_list_operations", "connection-engine_run_read"];
const names = (body: any): string[] => (body.tools ?? []).map((x: any) => x.function.name).sort();

async function oneToolCall(vm: OpenCodeVm, mcpDelayMs = 0) {
  const settings = baseConfig({
    model: `openrouter/${MODEL}`,
    // The model declared: a model the catalog does not know is silently replaced by another.
    providers: { openrouter: { settings: { baseURL: `${guest.model}/api/v1` }, models: { [MODEL]: { name: "Stand-in" } } } },
    mcp: { servers: { "connection-engine": { type: "remote", url: `${guest.model}/mcp/connection-engine`, oauth: false, codemode: false } } },
    permissions: [{ action: "*", resource: "*", effect: "deny" }, { action: "connection-engine_*", resource: "*", effect: "allow" }],
    // No title: OpenCode asks another model of the provider for one.
    agents: { title: { disabled: true } },
  });
  vm.vendor.chatReply = (body) => {
    if (!names(body).includes("connection-engine_list_operations")) {
      return { status: 503, body: { error: { code: "api_error", message: "The engine's tools are not connected yet." } }, headers: { "retry-after": "1" } };
    }
    return body.messages.some((m: any) => m.role === "tool") ? "DONE" : { tool: "connection-engine_list_operations", input: {} };
  };
  return vm.run({
    args: ["run", "--standalone", "--format", "json", "List the operations."],
    files: { "opencode.json": JSON.stringify(settings) },
    // Without it OpenCode asks models.opencode.ai for its catalog at every start.
    env: { OPENCODE_DISABLE_MODELS_FETCH: "1" },
    mcpDelayMs,
  });
}

test("OpenCode in the agent VM runs one prompt, calls an engine's tool, ends with exit code 0 and asks the filter for nothing", { timeout: 300_000 }, async (t) => {
  const vm = await openCodeVm();
  t.after(() => vm.close());
  const run = await oneToolCall(vm);
  t.diagnostic(`first output ${run.firstOutputMs} ms, end ${run.totalMs} ms; ${run.forwarded.map((f) => `${f.method} ${f.path}`).join(", ")}`);
  for (const e of run.events) t.diagnostic(`${e.stream}: ${e.line.slice(0, 300)}`);

  assert.deepEqual(run.exit, { code: 0, stopped: false });
  assert.deepEqual(run.asked, [], "the filter was asked for nothing");

  const calls = vm.vendor.calls.filter((c) => c.path === CHAT_PATH && names(c.body).length > 1);
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.equal(c.signedIn, true);
    assert.equal(c.body.model, MODEL);
    assert.deepEqual(names(c.body), [...ENGINE_TOOLS, "skill"]);
  }
  assert.ok(vm.vendor.calls.every((c) => c.signedIn), "no call reached the vendor without the issued key");

  const token = vm.connectionEngine.tokens.find((x) => x.secret === vm.runTokens[0]);
  assert.deepEqual(vm.connectionEngine.mcpCalls.map((c) => [c.tool, c.token]), [["list_operations", token?.id]]);
  const lines = run.lines.filter((l) => l.type !== "retry");
  assert.ok(run.lines.every((l) => l.sessionID === lines[0].sessionID && /^ses_/.test(l.sessionID)));
  assert.deepEqual(lines.map((l) => l.type), ["step_start", "tool_use", "step_finish", "step_start", "text", "step_finish"]);
  assert.equal(lines[1].part.tool, "connection-engine_list_operations");
  assert.equal(lines[1].part.state.status, "completed");
  assert.equal(lines[4].part.text, "DONE");
  assert.deepEqual(lines.filter((l) => l.type === "step_finish").map((l) => l.part.reason), ["tool-calls", "stop"]);
});

test("OpenCode whose engine's tools take longer than its two seconds calls its model without them, and called again after a 503 offers them", { timeout: 300_000 }, async (t) => {
  const vm = await openCodeVm();
  t.after(() => vm.close());
  // Four or five requests before its tools are listed: well past its two seconds.
  const run = await oneToolCall(vm, 1_000);
  for (const e of run.events) t.diagnostic(`${e.stream}: ${e.line.slice(0, 300)}`);

  assert.deepEqual(run.exit, { code: 0, stopped: false });
  const offered = vm.vendor.calls.filter((c) => c.path === CHAT_PATH).map((c) => names(c.body));
  assert.deepEqual(offered[0], ["skill"], "its first call came before its engine's tools");
  assert.deepEqual(offered.at(-1), [...ENGINE_TOOLS, "skill"]);
  const retries = run.lines.filter((l) => l.type === "retry");
  assert.ok(retries.length >= 1 && retries.every((l) => l.error.status === 503), "each held call is a `retry` line");
  assert.deepEqual(run.lines.filter((l) => l.type !== "retry").map((l) => l.type), ["step_start", "tool_use", "step_finish", "step_start", "text", "step_finish"]);
  assert.equal(run.lines.findLast((l) => l.type === "text").part.text, "DONE");
});

test("OpenCode on its own free models, as the driver sets it (provider opencode, no switch that removes them), calls the free models' chat address with the stand-in key and asks the filter for nothing", { timeout: 300_000 }, async (t) => {
  const vm = await openCodeVm();
  t.after(() => vm.close());
  const settings = baseConfig({
    model: "opencode/big-pickle",
    providers: { opencode: { settings: { baseURL: `${guest.model}/inference/openai/v1`, apiKey: "{env:OPENCODE_FREE_KEY}" }, models: { "big-pickle": { name: "big-pickle" } } } },
    mcp: { servers: {} },
    permissions: [{ action: "*", resource: "*", effect: "deny" }],
    policies: [{ action: "provider.use", resource: "*", effect: "deny" }, { action: "provider.use", resource: "opencode", effect: "allow" }],
    agents: { title: { disabled: true } },
  });
  vm.vendor.chatReply = () => "FREE";
  const run = await vm.run({
    args: ["run", "--standalone", "--format", "json", "--model", "opencode/big-pickle", "Say FREE."],
    files: { "opencode.json": JSON.stringify(settings) },
    env: { OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_CONFIG: `${guest.project}/opencode.json`, OPENROUTER_API_KEY: "", OPENCODE_FREE_KEY: vm.standIn },
  });
  t.diagnostic(`${run.forwarded.map((f) => `${f.method} ${f.path}`).join(", ")}`);
  for (const e of run.events) t.diagnostic(`${e.stream}: ${e.line.slice(0, 300)}`);
  assert.deepEqual(run.exit, { code: 0, stopped: false });
  assert.deepEqual(run.asked, [], "the filter was asked for nothing: not OpenCode's Console, not its catalog");
  const calls = vm.vendor.calls.filter((c) => c.path === FREE_CHAT_PATH);
  assert.ok(calls.length >= 1);
  for (const c of calls) assert.equal(c.body.model, "big-pickle");
  assert.ok(vm.vendor.calls.every((c) => c.signedIn), "every call with the key the forwarder put on");
  assert.equal(run.lines.findLast((l) => l.type === "text")?.part.text, "FREE");
});
