import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { startStandInVendor } from "./stand-ins/vendor.ts";
import { withAgentTask } from "./support/agent-task.ts";

const settingsOf = (run: { files: Record<string, string> }) => JSON.parse(run.files["/project/settings.json"]);
const lineOf = (run: string, label: string) => run.split("\n").find((l) => l.startsWith(`  ${label}:`));
const out = (run: { events: { stream: string; line: string }[] }) => run.events.filter((e) => e.stream === "stdout").map((e) => JSON.parse(e.line));

test("Claude Code's settings of the person go over the generated ones, and a run that touches the shielding is less shielded", async (t) => {
  const e = await withAgentTask(t);
  const file = path.join(e.home, "claude-settings.json");
  writeFileSync(file, JSON.stringify({
    model: "claude-opus-stand-in",
    autoMemoryEnabled: true,
    mcpServers: { extra: { type: "http", url: "http://127.0.0.1:9/mcp" } },
    env: { CLAUDE_CODE_DISABLE_CRON: "0", MAX_THINKING_TOKENS: "1024" },
  }));
  const taken = await e.command("settings", "take", "claude code", file);
  assert.equal(taken.ok, true, taken.output);
  assert.match(taken.output, /less shielded by: autoMemoryEnabled, mcpServers\.extra, env\.CLAUDE_CODE_DISABLE_CRON/);
  e.starter.script = [{ turn: "Done." }];

  assert.equal((await e.command("task", "run", "morning")).ok, true);

  const settings = settingsOf(e.starter.runs[0]);
  assert.equal(settings.model, "claude-opus-stand-in");
  assert.equal(settings.autoMemoryEnabled, true, "the person's setting wins");
  assert.equal(settings.disableClaudeAiConnectors, true, "a generated setting the person left alone stays");
  assert.deepEqual(settings.enabledPlugins, { "plugin-authoring@builtin": false });
  assert.deepEqual(settings.env, { CLAUDE_CODE_DISABLE_CRON: "0", MAX_THINKING_TOKENS: "1024" });
  assert.equal(e.starter.runs[0].run.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, undefined, "no generated switch outranks the person's autoMemoryEnabled");
  const [run] = await e.log();
  assert.equal(lineOf(run, "less shielded"), "  less shielded: autoMemoryEnabled, mcpServers.extra, env.CLAUDE_CODE_DISABLE_CRON");
});

test("settings off the shielding list leave the run as shielded as it was", async (t) => {
  const e = await withAgentTask(t);
  const file = path.join(e.home, "claude-settings.json");
  writeFileSync(file, JSON.stringify({ model: "claude-opus-stand-in", env: { MAX_THINKING_TOKENS: "1024" } }));
  const taken = await e.command("settings", "take", "claude", "code", file);
  assert.equal(taken.ok, true, taken.output);
  assert.doesNotMatch(taken.output, /less shielded/);
  e.starter.script = [{ turn: "Done." }];

  assert.equal((await e.command("task", "run", "morning")).ok, true);

  assert.equal(settingsOf(e.starter.runs[0]).model, "claude-opus-stand-in");
  const [run] = await e.log();
  assert.equal(lineOf(run, "less shielded"), undefined);
});

test("the person's CLAUDE_CODE_EFFORT_LEVEL is left out of a run, so the effort chosen in Settings holds; the operator's log says so and the run stays as shielded", async (t) => {
  const e = await withAgentTask(t);
  const file = path.join(e.home, "claude-settings.json");
  writeFileSync(file, JSON.stringify({ env: { CLAUDE_CODE_EFFORT_LEVEL: "low", MAX_THINKING_TOKENS: "1024" } }));
  const taken = await e.command("settings", "take", "claude code", file);
  assert.equal(taken.ok, true, taken.output);
  assert.doesNotMatch(taken.output, /less shielded/);
  e.starter.script = [{ turn: "Done." }];

  assert.equal((await e.command("task", "run", "morning")).ok, true);

  assert.deepEqual(settingsOf(e.starter.runs[0]).env, { MAX_THINKING_TOKENS: "1024" });
  assert.equal(e.starter.runs[0].run.env.CLAUDE_CODE_EFFORT_LEVEL, undefined);
  assert.ok(e.operatorLog.some((l) => l.includes("left out the person's setting env.CLAUDE_CODE_EFFORT_LEVEL")), e.operatorLog.join("\n"));
  const [run] = await e.log();
  assert.equal(lineOf(run, "less shielded"), undefined);
});

async function withCodexTask(t: Parameters<typeof withAgentTask>[0]) {
  const e = await withAgentTask(t);
  const file = path.join(e.home, "auth.json");
  writeFileSync(file, JSON.stringify(e.vendor.codexSignIn()));
  assert.equal((await e.command("sign-in", "take", "codex", file)).ok, true);
  await e.useHarness("codex");
  e.vendor.calls.length = 0;
  return e;
}

test("Codex's -c keys of the person come after the generated ones, and those on the shielding list are named", async (t) => {
  const e = await withCodexTask(t);
  const file = path.join(e.home, "codex-settings.json");
  writeFileSync(file, JSON.stringify({
    model: "gpt-stand-in-pro",
    "features.goals": true,
    mcp_servers: { extra: { url: "http://127.0.0.1:9/mcp", enabled_tools: ["a", "b"] } },
    web_search: "live",
    'projects."/project".trust_level': "untrusted",
  }));
  const taken = await e.command("settings", "take", "codex", file);
  assert.equal(taken.ok, true, taken.output);
  e.starter.script = [{ turn: "Done." }];

  assert.equal((await e.command("task", "run", "morning")).ok, true);

  const { command } = e.starter.runs[0].run;
  const switches = command.flatMap((word, i) => (command[i - 1] === "-c" ? [word] : []));
  assert.deepEqual(switches.slice(-5), [
    'model="gpt-stand-in-pro"',
    "features.goals=true",
    'mcp_servers={ extra = { url = "http://127.0.0.1:9/mcp", enabled_tools = ["a", "b"] } }',
    'web_search="live"',
    'projects."/project".trust_level="untrusted"',
  ]);
  assert.ok(switches.indexOf('web_search="disabled"') < switches.indexOf('web_search="live"'), "the person's comes after the generated one, so it wins");
  assert.equal(command.at(-1), "-", "the prompt stays on stdin");
  const [run] = await e.log();
  assert.equal(lineOf(run, "less shielded"), "  less shielded: features.goals, mcp_servers.extra, web_search");
});

test("a whole table of Codex's on the shielding list, even an empty one, is named: it replaces the generated switches in it", async (t) => {
  const e = await withCodexTask(t);
  const file = path.join(e.home, "codex-settings.json");
  writeFileSync(file, JSON.stringify({ features: {}, tools: true }));
  assert.equal((await e.command("settings", "take", "codex", file)).ok, true);
  e.starter.script = [{ turn: "Done." }];

  assert.equal((await e.command("task", "run", "morning")).ok, true);

  const [run] = await e.log();
  assert.equal(lineOf(run, "less shielded"), "  less shielded: features, tools");
});

for (const harness of ["claude code", "codex"] as const) {
  test(`a subscription's sign-in of ${harness} never goes to another model address: the run is refused before its VM starts`, async (t) => {
    const e = harness === "codex" ? await withCodexTask(t) : await withAgentTask(t);
    const other = await startStandInVendor({ now: e.clock.now, https: true });
    t.after(() => other.close());
    const file = path.join(e.home, "settings.json");
    writeFileSync(file, JSON.stringify(harness === "codex" ? { openai_base_url: `${other.url}/backend-api/codex` } : { env: { ANTHROPIC_BASE_URL: other.url } }));
    assert.equal((await e.command("settings", "take", harness, file)).ok, true);
    e.vendor.calls.length = 0;

    assert.equal((await e.command("task", "run", "morning")).ok, false);

    assert.equal(e.starter.runs.length, 0);
    assert.deepEqual(other.calls, [], "nothing went to the other address");
    assert.deepEqual(e.vendor.calls, []);
    const [run] = await e.log();
    assert.equal(lineOf(run, "outcome"), `  outcome: sign-in wrong address (harness ${harness})`);
  });
}

test("another model address on the internet must be https: one over http is refused when the settings are taken in", async (t) => {
  const e = await withAgentTask(t);
  const file = path.join(e.home, "claude-settings.json");
  writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://models.example.com" } }));
  const taken = await e.command("settings", "take", "claude code", file);
  assert.deepEqual(taken, { ok: false, output: "settings invalid (detail The setting env.ANTHROPIC_BASE_URL is refused. A model address with http must be on this computer or your home network. Anywhere else it needs https.)" });
});

test("Claude Code signed in against another model address: its key goes there through the forwarder, the guest gets a stand-in key, and the address is on the run's list", async (t) => {
  const e = await withAgentTask(t);
  const other = await startStandInVendor({ now: e.clock.now, https: true });
  t.after(() => other.close());
  const key = other.keySignIn("claude code");
  const credentials = path.join(e.home, "claude.json");
  writeFileSync(credentials, JSON.stringify({ ...key, numStartups: 3 }));
  const taken = await e.command("sign-in", "take", "claude code", credentials);
  assert.equal(taken.ok, true, taken.output);
  const file = path.join(e.home, "claude-settings.json");
  writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_BASE_URL: `${other.url}/`, MAX_THINKING_TOKENS: "1024" } }));
  const took = await e.command("settings", "take", "claude code", file);
  assert.equal(took.ok, true, took.output);
  assert.match(took.output, new RegExp(`go through the engine's forwarder to ${other.url} in place of the vendor`));
  other.claudeReply = () => "From the other address.";
  e.starter.script = [{ turn: "Hello." }];

  const answer = await e.command("task", "run", "morning");
  assert.equal(answer.ok, true, answer.output);

  const [vmRun] = e.starter.runs;
  assert.equal(vmRun.run.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:8317", "the guest's model address stays the forwarder");
  assert.deepEqual(settingsOf(vmRun).env, { MAX_THINKING_TOKENS: "1024" }, "the address itself is not given to the guest");
  const standIn = vmRun.run.env.ANTHROPIC_API_KEY;
  assert.match(standIn, /^sk-ant-api03-[A-Za-z0-9_-]{40,}$/, "a stand-in of the key's own kind");
  assert.notEqual(standIn, key.primaryApiKey);
  assert.ok(!Object.keys(vmRun.files).some((f) => f.endsWith("/.credentials.json")), "no subscription sign-in for the guest");
  assert.ok(!JSON.stringify(vmRun.files).includes(key.primaryApiKey.slice(13, 25)), "the key is nowhere on the guest's folders");
  assert.deepEqual(other.calls.map((c) => [c.method, c.path, c.signedIn]), [["POST", "/v1/messages", true]]);
  assert.deepEqual(e.vendor.calls, [], "nothing went to the vendor");
  const [run] = await e.log();
  assert.equal(lineOf(run, "addresses"), `  addresses: 127.0.0.1:${new URL(other.url).port} through this engine`);
  assert.equal(lineOf(run, "less shielded"), "  less shielded: env.ANTHROPIC_BASE_URL");
});

test("Codex signed in against another model address with a key: the forwarder puts the key on there, and a call the vendor would take is refused", async (t) => {
  const e = await withCodexTask(t);
  const other = await startStandInVendor({ now: e.clock.now, https: true });
  t.after(() => other.close());
  const key = other.keySignIn("codex");
  const auth = path.join(e.home, "auth.json");
  writeFileSync(auth, JSON.stringify(key));
  assert.equal((await e.command("sign-in", "take", "codex", auth)).ok, true);
  const file = path.join(e.home, "codex-settings.json");
  writeFileSync(file, JSON.stringify({ openai_base_url: `${other.url}/backend-api/codex` }));
  assert.equal((await e.command("settings", "take", "codex", file)).ok, true);
  e.vendor.calls.length = 0;
  e.starter.script = [{ turn: "Hello." }, { model: "check", path: "/backend-api/wham/accounts/check", method: "GET" }];

  const answer = await e.command("task", "run", "morning");
  assert.equal(answer.ok, true, answer.output);

  const [vmRun] = e.starter.runs;
  const standIn = JSON.parse(vmRun.files["/project/codex/auth.json"]);
  assert.equal(standIn.auth_mode, "apikey");
  assert.notEqual(standIn.OPENAI_API_KEY, key.OPENAI_API_KEY);
  assert.match(vmRun.files["/project/codex/config.toml"], /^forced_login_method = "api"$/m);
  assert.ok(!vmRun.run.command.some((w) => w.includes(other.url)), "the address itself is not given to the guest");
  assert.deepEqual(out(vmRun).filter((l) => l.step === "model"), [{ step: "model", status: 403 }]);
  assert.deepEqual(e.vendor.calls, [], "nothing went to ChatGPT");
  assert.deepEqual(other.calls.map((c) => [c.method, c.path, c.signedIn, c.upgrade ?? false]), [
    ["GET", "/backend-api/codex/responses", true, true],
    ["POST", "/backend-api/codex/responses", true, false],
  ]);
  const [run] = await e.log();
  assert.equal(lineOf(run, "addresses"), `  addresses: 127.0.0.1:${new URL(other.url).port} through this engine`);
  assert.equal(lineOf(run, "less shielded"), "  less shielded: openai_base_url");
});

test("a run on a key whose sign-in became a subscription meanwhile: the subscription never goes to the other address", async (t) => {
  const e = await withAgentTask(t);
  const other = await startStandInVendor({ now: e.clock.now, https: true });
  t.after(() => other.close());
  const credentials = path.join(e.home, "claude.json");
  writeFileSync(credentials, JSON.stringify(other.keySignIn("claude code")));
  assert.equal((await e.command("sign-in", "take", "claude code", credentials)).ok, true);
  const file = path.join(e.home, "claude-settings.json");
  writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_BASE_URL: other.url } }));
  assert.equal((await e.command("settings", "take", "claude code", file)).ok, true);
  const subscription = other.claudeSignIn();
  const original = e.starter.start;
  e.starter.start = async (run) => {
    writeFileSync(credentials, JSON.stringify(subscription));
    assert.equal((await e.command("sign-in", "take", "claude code", credentials)).ok, true);
    return original(run);
  };
  e.starter.script = [{ model: "Hello." }];

  assert.equal((await e.command("task", "run", "morning")).ok, true);

  assert.deepEqual(out(e.starter.runs[0]).filter((l) => l.step === "model"), [{ step: "model", status: 401 }]);
  assert.deepEqual(other.calls, [], "nothing reached the other address");
});

test("a key for another model address with no model address set: the run is refused before its VM starts", async (t) => {
  const e = await withAgentTask(t);
  const credentials = path.join(e.home, "claude.json");
  writeFileSync(credentials, JSON.stringify(e.vendor.keySignIn("claude code")));
  assert.equal((await e.command("sign-in", "take", "claude code", credentials)).ok, true);

  assert.equal((await e.command("task", "run", "morning")).ok, false);

  assert.equal(e.starter.runs.length, 0);
  const [run] = await e.log();
  assert.equal(lineOf(run, "outcome"), "  outcome: sign-in wrong address (harness claude code)");
});

test("settings that would give the agent VM a sign-in are refused, naming the setting only", async (t) => {
  const e = await withAgentTask(t);
  const file = path.join(e.home, "claude-settings.json");
  for (const [settings, name] of [
    [{ env: { ANTHROPIC_AUTH_TOKEN: "sk-ant-oat01-HIDDEN1" } }, "env.ANTHROPIC_AUTH_TOKEN"],
    [{ apiKeyHelper: "echo HIDDEN1" }, "apiKeyHelper"],
    [{ mcpServers: { x: { type: "http", url: "http://h/mcp", headers: { Authorization: "Bearer HIDDEN1" } } } }, "mcpServers.x.headers"],
    [{ env: { ANTHROPIC_BASE_URL: "https://user:HIDDEN1@proxy.example" } }, "env.ANTHROPIC_BASE_URL"],
    [{ env: { AWS_SECRET_ACCESS_KEY: "HIDDEN1" } }, "env.AWS_SECRET_ACCESS_KEY"],
    [{ mcpServers: { x: { type: "http", url: "\thttps://user:HIDDEN1@h/mcp" } } }, "mcpServers.x.url"],
    [{ hooks: { PreToolUse: [{ hooks: [{ type: "http", url: "http://h", headers: { Authorization: "HIDDEN1" } }] }] } }, "hooks.PreToolUse.0.hooks.0.headers"],
  ] as const) {
    writeFileSync(file, JSON.stringify(settings));
    const taken = await e.command("settings", "take", "claude code", file);
    assert.equal(taken.ok, false);
    assert.ok(taken.output.includes(name), taken.output);
    assert.doesNotMatch(taken.output, /HIDDEN1/);
  }
  for (const [settings, name] of [
    [{ openai_base_url: "http://h", experimental_bearer_token: "HIDDEN1" }, "experimental_bearer_token"],
    [{ "mcp_servers.x.url": "https://user:HIDDEN1@h/mcp" }, "mcp_servers.x.url"],
    [{ "mcp_servers.x.url": " \thttps://user:HIDDEN1@h/mcp" }, "mcp_servers.x.url"],
  ] as const) {
    writeFileSync(file, JSON.stringify(settings));
    const codex = await e.command("settings", "take", "codex", file);
    assert.equal(codex.ok, false);
    assert.ok(codex.output.includes(name), codex.output);
    assert.doesNotMatch(codex.output, /HIDDEN1/);
  }
});
