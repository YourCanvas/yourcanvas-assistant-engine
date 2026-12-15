import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { INTERFACE } from "../src/command-socket.ts";
import { DRIVERS, HARNESSES } from "../src/driver.ts";
import { PROVIDERS } from "../src/providers/provider.ts";
import { TASK_SCHEMA } from "@yourcanvas/protocol/widget/tasks";
import { CLAUDE_CODE } from "../src/claude-code-release.ts";
import { guest } from "../src/starter.ts";

test("the interface names exactly the drivers' harnesses; the task schema names none", () => {
  assert.doesNotMatch(JSON.stringify(TASK_SCHEMA), /"harness"/, "a task follows the default assistant");
  assert.deepEqual([...INTERFACE.$defs.harness.enum].sort(), [...HARNESSES].sort());
});

test("a provider that takes a subscription declares its refresh; one of keys only needs none", () => {
  assert.equal("refresh" in PROVIDERS.openrouter, false);
  const subscriptions = Object.entries(PROVIDERS).filter(([, provider]) => "subscription" in provider && provider.subscription === true);
  assert.ok(subscriptions.length > 0);
  for (const [id, provider] of subscriptions) {
    const { refreshAddress, refresh } = provider as { refreshAddress?: unknown; refresh?: unknown };
    assert.equal(typeof refreshAddress, "string", `${id} declares a refresh address`);
    assert.equal(typeof refresh, "object", `${id} declares a refresh`);
  }
});

test("each driver's pinned version is the one the guest image installs; Claude Code's, kept outside it, is its own pin's", () => {
  const dockerfile = readFileSync(new URL("../agentvm/image/Dockerfile", import.meta.url), "utf8");
  const pinned = (name: string) => new RegExp(`^ARG ${name}=(.+)$`, "m").exec(dockerfile)?.[1];
  assert.deepEqual(HARNESSES, ["claude code", "codex", "opencode"]);
  assert.equal(DRIVERS["claude code"].version, CLAUDE_CODE.version);
  assert.doesNotMatch(dockerfile.replace(/^#.*$/gm, ""), /claude/i, "the guest image's build fetches no Claude Code");
  assert.equal(DRIVERS.codex.version, pinned("CODEX_VERSION"));
  assert.equal(DRIVERS.opencode.version, pinned("OPENCODE_VERSION"));
  assert.deepEqual(guest.versions, { claudeCode: CLAUDE_CODE.version, codex: pinned("CODEX_VERSION"), opencode: pinned("OPENCODE_VERSION") });
  assert.deepEqual(HARNESSES.filter((h) => DRIVERS[h].program), ["claude code"], "only Claude Code is kept outside the image");
});

test("each driver loads first on its own: the registry does not read a driver before it exists", () => {
  for (const file of ["codex.ts", "claude-code.ts", "opencode.ts"]) {
    const address = new URL(`../src/${file}`, import.meta.url).href;
    execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(address)})`], { stdio: "pipe" });
  }
});
