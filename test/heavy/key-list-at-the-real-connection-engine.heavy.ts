import assert from "node:assert/strict";
import { test } from "node:test";
import { systemClock } from "../../src/clock.ts";
import { connectionEngine, Refused } from "../../src/connection-engine.ts";
import { startEngine } from "../../src/engine.ts";
import { standInImage, standInStarter } from "../stand-ins/starter.ts";
import { tempHome } from "../support/engine.ts";
import { listKeys, startRealConnectionEngine } from "../support/real-connection-engine.ts";

test("on the host's key list, the engine is an engine device at the real connection engine: it reads its tokens and is refused an approve; off it, refused", { timeout: 120_000 }, async (t) => {
  const ce = await startRealConnectionEngine(t, "keys");
  const home = tempHome(t);
  const nowhere = "http://127.0.0.1:9";
  const agentVm = { starter: standInStarter(), image: standInImage() };
  const engine = await startEngine({ home, clock: systemClock, addresses: { connectionEngine: ce.url, vendors: { anthropic: nowhere, openai: nowhere, openrouter: nowhere, go: nowhere, free: nowhere, own: nowhere }, refresh: { anthropic: nowhere, openai: nowhere }, agentVm } });
  t.after(() => engine.stop());
  await listKeys(ce, home);
  await engine.stop();

  const client = connectionEngine({ home, clock: systemClock, address: ce.url });
  assert.deepEqual(await client.request("GET", "/tokens"), []);
  await assert.rejects(client.request("POST", "/actions/none/approve", {}), (error: unknown) => {
    assert.ok(error instanceof Refused);
    assert.equal(error.status, 403);
    return true;
  });

  await ce.host.json("PUT", "/host/devices", [ce.person.entry]);
  await assert.rejects(client.request("GET", "/tokens"), (error: unknown) => error instanceof Refused && error.status === 401);
});
