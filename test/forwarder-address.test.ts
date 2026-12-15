import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { startForwarder } from "../src/forwarder.ts";
import { modelAddressGuard } from "../src/model-address.ts";
import { PROVIDERS } from "../src/providers/provider.ts";

const OWN = "That model address is one of Your Canvas's own. Choose the address of your model.";
const REDIRECT = "The model address answered with a redirect, which the engine never follows. Set the address it redirects to.";

async function forwarder(t: TestContext, { model, own, provider = "own" }: { model: string; own: string[]; provider?: "own" | "openai" }) {
  const dir = mkdtempSync(path.join(tmpdir(), "yct-fw-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socket = path.join(dir, "f.sock");
  const refused: string[] = [];
  const f = await startForwarder({
    socket, provider: PROVIDERS[provider], vendor: "https://vendor.invalid", model, guard: modelAddressGuard({ own }),
    addressRefused: (why) => refused.push(why),
    standIn: { authorization: "Bearer stand-in" }, real: () => (provider === "own" ? {} : { authorization: "Bearer real" }),
    limit: { backAt: () => undefined, reached: () => {}, nearly: () => {} }, vendorTools: [], effort: () => {}, notPassed: (why) => refused.push(`not passed: ${why}`),
  });
  t.after(() => f.close());
  return { socket, refused };
}

async function server(t: TestContext, host: string, answer: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
  const seen: Array<{ path: string; authorization?: string }> = [];
  const s = http.createServer((req, res) => (seen.push({ path: req.url ?? "", ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) }), answer(req, res)));
  s.on("upgrade", (req, socket) => (seen.push({ path: req.url ?? "" }), socket.end("HTTP/1.1 302 Found\r\nlocation: http://169.254.169.254/\r\ncontent-length: 0\r\n\r\n")));
  await new Promise<void>((resolve) => s.listen(0, host, resolve));
  t.after(() => s.close());
  return { port: (s.address() as AddressInfo).port, seen };
}

const post = (socket: string, at: string, body: object) => new Promise<{ status: number; body: string }>((resolve, reject) => {
  const req = http.request({ socketPath: socket, method: "POST", path: at, headers: { authorization: "Bearer stand-in", "content-type": "application/json" } }, (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
  });
  req.on("error", reject);
  req.end(JSON.stringify(body));
});

test("an allowed IPv6 literal, http://[::1]:port/v1, is dialled without its brackets and the call reaches it with no key", async (t) => {
  const local = await server(t, "::1", (req, res) => (req.resume(), res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}')));
  const f = await forwarder(t, { model: `http://[::1]:${local.port}/v1`, own: [] });
  const answer = await post(f.socket, "/own/chat/completions", { model: "qwen3:8b" });
  assert.deepEqual(answer, { status: 200, body: '{"ok":true}' });
  assert.deepEqual(local.seen, [{ path: "/v1/chat/completions" }], "no key, neither the stand-in nor another");
  assert.deepEqual(f.refused, []);
});

test("one of this host's own IPv4 addresses mapped into IPv6 is still one of Your Canvas's own ports: refused before it is dialled, the run told why", async (t) => {
  const mine = Object.values(networkInterfaces()).flat().find((a) => a && !a.internal && a.family === "IPv4")?.address;
  if (!mine) return t.skip("this host has no IPv4 address but loopback");
  const ours = await server(t, "0.0.0.0", (req, res) => (req.resume(), res.end("ours")));
  const [a, b, c, d] = mine.split(".").map(Number) as [number, number, number, number];
  const hex = `::ffff:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  for (const spelled of [`::ffff:${mine}`, hex, "::ffff:127.0.0.1"]) {
    const f = await forwarder(t, { model: `https://[${spelled}]:${ours.port}/v1`, own: [`http://127.0.0.1:${ours.port}`] });
    const answer = await post(f.socket, "/own/chat/completions", { model: "m" });
    assert.equal(answer.status, 502, spelled);
    assert.deepEqual(f.refused, [OWN], spelled);
  }
  assert.deepEqual(ours.seen, [], "nothing reached our own port");
});

test("a redirect on the WebSocket path of the person's model address is refused as on HTTP, and the run is told", async (t) => {
  const local = await server(t, "127.0.0.1", (req, res) => (req.resume(), res.writeHead(302, { location: "http://169.254.169.254/" }).end()));
  const f = await forwarder(t, { model: `http://127.0.0.1:${local.port}/backend-api/codex`, own: [], provider: "openai" });
  const answer = await new Promise<string>((resolve, reject) => {
    const req = http.request({ socketPath: f.socket, method: "GET", path: "/backend-api/codex/responses", headers: { authorization: "Bearer stand-in", connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve(`${res.statusCode} ${res.headers.location ?? ""}${Buffer.concat(chunks).toString("utf8")}`));
    });
    req.on("upgrade", () => resolve("upgraded"));
    req.on("error", reject);
    req.end();
  });
  assert.match(answer, /^502 \{/, "no redirect and no Location reach the guest");
  assert.ok(answer.includes(REDIRECT));
  assert.deepEqual(f.refused, [REDIRECT]);
});
