import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { ConnectionLost, connectionEngine, Refused } from "../src/connection-engine.ts";
import { startStandInConnectionEngine } from "./stand-ins/connection-engine.ts";
import { testClock } from "./support/clock.ts";
import { tempHome } from "./support/engine.ts";

const ACCOUNT = { id: "acc-mail", source: "webmail", name: "Test mail", settings: {}, addedAt: "2026-11-21T10:00:00.000Z" };
const ENGINE_REFUSED = "An engine device may not do this. It may only issue and revoke tokens, and read operations, accounts, actions, events, devices and the catalogue.";

async function paired(t: TestContext) {
  const clock = testClock();
  const standIn = await startStandInConnectionEngine({ now: clock.now });
  t.after(() => standIn.close());
  standIn.accounts.push(ACCOUNT);
  const client = connectionEngine({ home: tempHome(t), clock, address: standIn.url });
  standIn.keys = [{ ...client.ownKey(), role: "engine" }];
  return { standIn, client };
}

test("the engine issues a run token for a task's accounts and revokes it", async (t) => {
  const { standIn, client } = await paired(t);
  const issued = await client.request("POST", "/tokens", { kind: "run", accounts: [ACCOUNT.id] });
  assert.equal(issued.state, "unused");
  assert.deepEqual(standIn.tokens.map((x) => [x.id, x.kind, x.accounts, x.issuedBy]), [[issued.id, "run", [ACCOUNT.id], "assistant-engine"]]);
  assert.deepEqual((await client.request("GET", "/tokens")).map((x: { id: string }) => x.id), [issued.id]);

  const revoked = await client.request("DELETE", `/tokens/${issued.id}`);
  assert.deepEqual([revoked.state, revoked.endedWhy], ["ended", "revoked"]);
  assert.equal(standIn.tokens[0].endedWhy, "revoked");
});

test("the engine is refused an approve, in the connection engine's words", async (t) => {
  const { standIn, client } = await paired(t);
  await assert.rejects(client.request("POST", "/actions/act-1/approve", { fields: "{}", signature: "x" }), (error: unknown) => {
    assert.ok(error instanceof Refused);
    assert.deepEqual([error.status, error.message], [403, ENGINE_REFUSED]);
    return true;
  });
  assert.equal(standIn.requests.at(-1)?.status, 403);
});

test("the engine reads operations, accounts and actions", async (t) => {
  const { client } = await paired(t);
  assert.deepEqual(await client.request("GET", "/accounts"), [ACCOUNT]);
  assert.deepEqual(await client.request("GET", "/operations"), []);
  assert.deepEqual(await client.request("GET", "/actions"), []);
  await assert.rejects(client.request("GET", "/actions/none"), /There is no action with this id/);
});

test("the engine signs as assistant-engine with its own key: refused until the host gave a key list, and while its key is not on it", async (t) => {
  const clock = testClock();
  const standIn = await startStandInConnectionEngine({ now: clock.now });
  t.after(() => standIn.close());
  const client = connectionEngine({ home: tempHome(t), clock, address: standIn.url });
  const status = async () => client.request("GET", "/tokens").then(() => 200, (error: unknown) => (error instanceof Refused ? error.status : error));
  assert.equal(await status(), 503);
  standIn.keys = [{ id: "assistant-engine", publicKey: connectionEngine({ home: tempHome(t), clock, address: standIn.url }).ownKey().publicKey, role: "engine" }];
  assert.equal(await status(), 401, "another key under its id");
  standIn.keys = [{ ...client.ownKey(), role: "engine" }];
  assert.equal(await status(), 200);
  assert.deepEqual(standIn.requests.map((r) => [r.device, r.status]), [[undefined, 503], [undefined, 401], ["assistant-engine", 200]]);
});

test("a connection engine that does not answer, or stops halfway through its answer, ends the request at its clock: a short one for every route, a longer one for /render", async (t) => {
  const asked: string[] = [];
  const server = http.createServer((req) => {
    asked.push(req.url!);
    if (req.url === "/accounts") return;
    req.socket.write("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n[");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  const client = connectionEngine({ home: tempHome(t), clock: testClock(), address: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, waits: { request: 150, render: 600 } });
  const ends = async (pathWithQuery: string, method: "GET" | "POST" = "GET") => {
    const started = Date.now();
    await assert.rejects(client.request(method, pathWithQuery, method === "POST" ? {} : undefined), (error: unknown) => {
      assert.ok(error instanceof ConnectionLost);
      assert.match(error.message, /did not answer in time/);
      return true;
    });
    return Date.now() - started;
  };
  const silent = await ends("/accounts");
  assert.ok(silent >= 140 && silent < 500, `no answer: ${silent} ms`);
  const halfway = await ends("/operations");
  assert.ok(halfway >= 140 && halfway < 500, `half an answer: ${halfway} ms`);
  const render = await ends("/render", "POST");
  assert.ok(render >= 590 && render < 1200, `/render: ${render} ms`);
  assert.deepEqual(asked, ["/accounts", "/operations", "/render"]);
});
