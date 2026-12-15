import { PROTOCOL } from "@yourcanvas/protocol/signing";
import assert from "node:assert/strict";
import { createPublicKey } from "node:crypto";
import { readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { startEngine } from "../src/engine.ts";
import { standInImage, standInStarter } from "./stand-ins/starter.ts";
import { testClock } from "./support/clock.ts";
import { tempHome, testEngine } from "./support/engine.ts";

const everything = (dir: string): string[] =>
  [dir, ...readdirSync(dir, { recursive: true, encoding: "utf8" }).map((f) => path.join(dir, f))].filter((f) => !statSync(f).isSocket());

test("key.get gives the engine's own key, made once and kept in the home; a new one only once its file is gone", async (t) => {
  const e = await testEngine(t);
  const own = async () => {
    const answer = await e.call("key.get");
    assert.ok(answer.ok);
    return answer.data as { id: string; publicKey: string };
  };
  const first = await own();
  assert.equal(first.id, "assistant-engine");
  assert.equal((first as { protocol?: number }).protocol, PROTOCOL, "with the protocol number it speaks");
  assert.equal(createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: first.publicKey }, format: "jwk" }).asymmetricKeyType, "ed25519");
  assert.deepEqual(await own(), first);
  await e.restart();
  assert.deepEqual(await own(), first);
  assert.deepEqual(e.connectionEngine.requests, [], "giving the key reaches nothing");
  rmSync(path.join(e.home, "device-key.json"));
  await e.restart();
  const second = await own();
  assert.notEqual(second.publicKey, first.publicKey);
});

test("the home, with the engine's key in it, is readable by its owner only", async (t) => {
  const e = await testEngine(t);
  await e.listed();
  for (const file of everything(e.home)) {
    assert.equal(statSync(file).mode & 0o077, 0, `${path.relative(e.home, file) || "the home"} is open to others`);
  }
});

test("a command the engine does not know is refused with the list of commands", async (t) => {
  const e = await testEngine(t);
  assert.deepEqual(await e.command("fly"), { ok: false, output: 'There is no command "fly". The commands are: task, proposal, result, notes, log, run, queue, settings, sign-in, health, events.' });
});

test("the engine stops once: a second stop does nothing", async (t) => {
  const home = tempHome(t);
  const nowhere = "http://127.0.0.1:9";
  const engine = await startEngine({
    home, clock: testClock(), log: () => {},
    addresses: { connectionEngine: nowhere, vendors: { anthropic: nowhere, openai: nowhere, openrouter: nowhere, go: nowhere, free: nowhere, own: nowhere }, refresh: { anthropic: nowhere, openai: nowhere }, agentVm: { starter: standInStarter(), image: standInImage() } },
  });
  await engine.stop();
  await engine.stop();
});
