import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { operatorLog } from "../src/operator-log.ts";
import { tempHome, testEngine, until } from "./support/engine.ts";

const T = Date.parse("2026-11-21T09:00:00Z");

test("the operator's lines go to the home's log file as well, with their time, readable by its owner only", async (t) => {
  const e = await testEngine(t);
  e.vendor.refuseRefresh = true;
  const file = path.join(e.home, "credentials.json");
  writeFileSync(file, JSON.stringify(e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", "claude code", file)).ok, true);
  e.clock.advance(8 * 3600_000);
  await until(() => e.operatorLog.some((l) => /refused to refresh/.test(l)), "the operator's line");
  const log = path.join(e.home, "engine.log");
  assert.equal(statSync(log).mode & 0o777, 0o600);
  assert.match(readFileSync(log, "utf8"), /^2026-11-22T\d\d:\d\d:\d\d\.\d{3}Z The vendor refused to refresh the sign-in of Claude Code/m);
});

test("the log file stays within its size: past it, it becomes the one older file", (t) => {
  const home = tempHome(t);
  const write = operatorLog(home, () => T, () => {}, 200);
  for (let i = 0; i < 20; i++) write(`line ${i} ${"x".repeat(20)}`);
  const now = readFileSync(path.join(home, "engine.log"), "utf8");
  const older = readFileSync(path.join(home, "engine.log.1"), "utf8");
  assert.ok(statSync(path.join(home, "engine.log")).size <= 200 && statSync(path.join(home, "engine.log.1")).size <= 200);
  assert.match(now, /line 19 x+\n$/);
  assert.ok(older.length > 0 && !existsSync(path.join(home, "engine.log.2")));
});
