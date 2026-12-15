import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { testEngine } from "./support/engine.ts";
import { REFUSED_COMMANDS } from "./support/refused.ts";

const inTemp = (folder: string | undefined) => folder !== undefined && path.resolve(folder).startsWith(path.resolve(tmpdir()) + path.sep);

test("a test process runs in a temporary home and XDG folders, never the person's own", () => {
  assert.notEqual(homedir(), userInfo().homedir, "pnpm test loads test/support/preload.ts with --import");
  assert.ok(inTemp(homedir()), homedir());
  for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) assert.ok(inTemp(process.env[name]), name);
});

test("launchctl, systemctl, security and docker fail in a test, with a sentence naming the command", () => {
  for (const name of REFUSED_COMMANDS) {
    const ran = spawnSync(name, ["--version"], { encoding: "utf8" });
    assert.equal(ran.status, 97, name);
    assert.match(ran.stderr, new RegExp(`a test ran ${name}`));
  }
});

test("a test reaches only this computer: a request to another machine fails before it is sent", async () => {
  await assert.rejects(fetch("https://example.com/"), (error: Error) => {
    assert.match(String((error.cause as Error | undefined)?.message), /example\.com \(.+\) is outside it \(use a stand-in\)/);
    return true;
  });
});

test("testEngine stops the engine and stand-ins before removing its temp home", async (t) => {
  let home = "";
  let existedAtClose = false;
  await t.test("inner", async (sub) => {
    const e = await testEngine(sub);
    home = e.home;
    const close = e.connectionEngine.close.bind(e.connectionEngine);
    e.connectionEngine.close = async () => {
      existedAtClose = existsSync(home);
      return close();
    };
  });
  assert.equal(existedAtClose, true, "temp home stays until engine and stand-ins have stopped");
  assert.equal(existsSync(home), false, "temp home is removed after teardown");
});
