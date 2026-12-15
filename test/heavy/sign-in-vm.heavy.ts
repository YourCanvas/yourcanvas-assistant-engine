import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Asked } from "../../src/filter.ts";
import { signInVms, startSignInVm } from "../../src/harness-sign-in.ts";
import { systemClock } from "../../src/clock.ts";
import { agentVmIn } from "../../src/krun-starter.ts";
import type { AgentVmEvent } from "../../src/starter.ts";

const ONLY = [{ host: "127.0.0.1", port: 9 }];

async function signIn(t: test.TestContext, harness: "claude code" | "codex") {
  const dir = mkdtempSync(path.join(homedir(), ".cache", "yct-sivm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const f of ["folder", "work"]) mkdirSync(path.join(dir, f));
  const asked: Asked[] = [];
  const events: AgentVmEvent[] = [];
  const vm = await startSignInVm({ agentVm: agentVmIn(undefined, path.join(dir, "work")), harness, folder: path.join(dir, "folder"), work: path.join(dir, "work"), asked: (a) => asked.push(a), allow: ONLY });
  const timer = setTimeout(() => void vm.stop(), 90_000);
  const done = (async () => {
    for await (const e of vm.events) events.push(e);
    clearTimeout(timer);
    return vm.exit;
  })();
  const until = async (test: () => boolean) => {
    for (let i = 0; i < 1200 && !test(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(test(), JSON.stringify(events.map((e) => e.line.replace(/https:\/\/\S+/g, "<link>"))));
  };
  const plain = () => events.map((e) => e.line).join("\n").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  return { dir, vm, asked, events, done, until, text: plain };
}

const notAllowedAnything = (asked: Asked[]) => assert.deepEqual(asked.filter((a) => a.allowed), []);

test("Claude Code's sign-in in an agent VM: its link, the pasted code on its live input, the token address asked of the filter", { timeout: 180_000 }, async (t) => {
  const s = await signIn(t, "claude code");
  await s.until(() => /https:\/\/claude\.com\/cai\/oauth\/authorize\S*/.test(s.text()));
  const state = new URL(/https:\/\/claude\.com\/cai\/oauth\/authorize\S*/.exec(s.text())![0]).searchParams.get("state");
  assert.ok(state);
  s.vm.input.write(`not-a-real-code#${state}\n`);
  const exit = await s.done;
  t.diagnostic(`exit ${JSON.stringify(exit)}; asked ${JSON.stringify(s.asked)}`);
  assert.ok(s.asked.some((a) => a.host === "platform.claude.com" && a.port === 443 && !a.allowed), "it asks for its token address");
  notAllowedAnything(s.asked);
  assert.notEqual(exit.code, 0);
  assert.equal(exit.stopped, false, "it ended by itself");
  assert.equal(existsSync(path.join(s.dir, "folder", ".credentials.json")), false);
  assert.deepEqual(readdirSync(path.join(s.dir, "work")), []);
});

test("Codex's sign-in in an agent VM: it asks the filter for its sign-in address and, refused, ends by itself", { timeout: 180_000 }, async (t) => {
  const s = await signIn(t, "codex");
  const exit = await s.done;
  t.diagnostic(`exit ${JSON.stringify(exit)}; asked ${JSON.stringify(s.asked)}`);
  assert.ok(s.asked.some((a) => a.host === "auth.openai.com" && a.port === 443 && !a.allowed), "it asks for its sign-in address");
  notAllowedAnything(s.asked);
  assert.equal(exit.stopped, false, "it ended by itself");
  assert.notEqual(exit.code, 0);
  assert.equal(existsSync(path.join(s.dir, "folder", "auth.json")), false);
  assert.deepEqual(readdirSync(path.join(s.dir, "work")), []);
});

/**
 * Plain HTTP on one of the host's own addresses that is no loopback: the guest's OpenCode goes past its proxy for a
 * loopback one, so it would never ask the filter.
 */
async function standInConsole(t: test.TestContext) {
  const asked: string[] = [];
  let polls = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c));
    req.on("end", () => {
      asked.push(`${req.method} ${req.url}`);
      const json = (status: number, value: object) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      const given = body ? JSON.parse(body) : {};
      if (req.url === "/auth/device/code" && given.client_id === "opencode-cli") {
        return json(200, { device_code: "dev-stand-in", user_code: "OCST-7KQ2", verification_uri_complete: "https://console.stand-in.invalid/device?user_code=OCST-7KQ2", expires_in: 600, interval: 1 });
      }
      if (req.url === "/auth/device/token" && given.device_code === "dev-stand-in") {
        if (polls++ === 0) return json(400, { error: "authorization_pending" });
        return json(200, { access_token: "oca_STANDINSECRET_access", refresh_token: "ocr_STANDINSECRET_refresh", expires_in: 3600, org_id: "org_stand_in" });
      }
      if (req.url === "/api/user") return json(200, { id: "acc_stand_in", email: "stand-in@stand-in.invalid" });
      if (req.url === "/api/orgs") return json(200, [{ id: "org_stand_in", name: "Stand-in" }]);
      json(404, { error: "not_found" });
    });
  });
  const host = Object.values(networkInterfaces()).flat().find((a) => a?.family === "IPv4" && !a.internal)?.address;
  assert.ok(host, "the host has an address that is no loopback");
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  t.after(() => server.close());
  return { host, port: (server.address() as AddressInfo).port, asked };
}

test("OpenCode's own sign-in in an agent VM against a stand-in console: its link and one-time code are read, it polls by itself, and the account is read from the database it wrote", { timeout: 240_000 }, async (t) => {
  const console = await standInConsole(t);
  const dir = mkdtempSync(path.join(homedir(), ".cache", "yct-sivm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const asked: Asked[] = [];
  const lines: string[] = [];
  let taken: unknown;
  const vms = signInVms({
    folder: path.join(dir, "home"), clock: systemClock, timeoutMs: 180_000, log: (l) => lines.push(l),
    start: (harness, folder, work) => startSignInVm({
      agentVm: agentVmIn(undefined, work), harness, folder, work, asked: (a) => asked.push(a),
      allow: [{ host: console.host, port: console.port }], more: ["--answer", `server=http://${console.host}:${console.port}`],
    }),
    take: (_, signIn) => void (taken = signIn),
  });
  vms.start("opencode");
  const flow = () => vms.list().find((f) => f.harness === "opencode")!;
  let shown: { code: string | null; link: string | null } | undefined;
  for (let i = 0; i < 3600 && !["done", "refused", "timed out"].includes(flow().state); i++) {
    if (flow().state === "waiting for you") shown ??= { code: flow().code, link: flow().link };
    await new Promise((r) => setTimeout(r, 50));
  }
  t.diagnostic(`state ${flow().state}; reason ${JSON.stringify(flow().reason)}; asked ${JSON.stringify(asked)}; console ${JSON.stringify(console.asked)}; log ${JSON.stringify(lines)}`);
  assert.equal(flow().state, "done");
  assert.deepEqual(shown, { code: "OCST-7KQ2", link: "https://console.stand-in.invalid/device?user_code=OCST-7KQ2" }, "what the person saw, read from what OpenCode printed");
  assert.deepEqual(console.asked.slice(0, 2), ["POST /auth/device/code", "POST /auth/device/token"]);
  assert.ok(console.asked.includes("GET /api/user") && console.asked.includes("GET /api/orgs"));
  const account = taken as Record<string, unknown>;
  assert.deepEqual([account.type, account.access, account.refresh], ["oauth", "oca_STANDINSECRET_access", "ocr_STANDINSECRET_refresh"]);
  assert.ok(typeof account.expires === "number" && account.expires > Date.now());
  assert.deepEqual(asked.filter((a) => !a.allowed), [], "it asked for nothing else");
  assert.deepEqual(readdirSync(path.join(dir, "home")), [], "nothing left");
  for (const line of lines) assert.doesNotMatch(line, /STANDINSECRET|OCST-7KQ2/);
});
