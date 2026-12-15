import { PROTOCOL, PROTOCOL_HEADER } from "@yourcanvas/protocol/signing";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { request } from "../../src/command-socket.ts";

export const docker = async (...args: string[]) => {
  const { stdout, stderr } = await promisify(execFile)("docker", args);
  return `${stdout}${stderr}`.trim();
};

const CE_HOME = "/home/yce/engine-home";

const ADD_WEBMAIL = `node --input-type=module -e 'import { addToHome } from "./src/sources.ts"; import { packageFiles } from "@yourcanvas/protocol/format"; addToHome(process.argv[1], packageFiles("fixtures/catalogue/webmail"))' ${CE_HOME}`;

const freePort = () => new Promise<number>((resolve, reject) => {
  const probe = net.createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as net.AddressInfo;
    probe.close(() => resolve(port));
  });
  probe.on("error", reject);
});

export async function startRealConnectionEngine(t: TestContext, test: string, { webmail = false, webmailPackage = webmail }: { webmail?: boolean; webmailPackage?: boolean } = {}): Promise<{ url: string; name: string; host: ReturnType<typeof signer>; person: ReturnType<typeof personDevice> }> {
  const name = `yae-heavy-${test}-${randomBytes(4).toString("hex")}`;
  const port = await freePort();
  const host = signer(`http://127.0.0.1:${port}`, "host");
  const main = ["node", "src/main.ts", "serve", "--home", CE_HOME, `--host-key=${host.publicKey}`, "--port", "7100", "--host", "0.0.0.0", "--allow-host", `127.0.0.1:${port}`];
  const start = webmailPackage ? ["sh", "-c", `${ADD_WEBMAIL} && exec ${main.join(" ")}`] : main;
  if (webmail) {
    const dir = mkdtempSync(path.join(tmpdir(), "yae-ce-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const seccomp = path.join(dir, "seccomp.json");
    writeFileSync(seccomp, await docker("run", "--rm", "--entrypoint", "cat", "yce-engine:latest", "image/seccomp.json"));
    await docker("run", "-d", "--rm", "--init", "--name", name, "--hostname", name, "--shm-size=1g", "--security-opt", `seccomp=${seccomp}`,
      "-p", `127.0.0.1:${port}:7100`, "yce-engine:latest", "sh", "-c",
      `node fixtures/webmail/serve.ts --port 8080 --host 0.0.0.0 > /tmp/webmail.log 2>&1 & ${ADD_WEBMAIL} && exec ${main.join(" ")}`);
  } else {
    await docker("run", "-d", "--rm", "--init", "--name", name, "-p", `127.0.0.1:${port}:7100`, "yce-engine:latest", ...start);
  }
  t.after(() => docker("rm", "-f", name).catch(() => {}));
  const url = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    up = await fetch(`${url}/health`).then((r) => r.ok, () => false);
    if (!up) await sleep(500);
  }
  assert.ok(up, "the connection engine did not answer GET /health");
  const person = personDevice(url);
  await host.json("PUT", "/host/devices", [person.entry]);
  return { url, name, host, person };
}

export async function listKeys(ce: { host: ReturnType<typeof signer>; person: ReturnType<typeof personDevice> }, home: string): Promise<void> {
  const own = await request(home, "key.get", {});
  assert.ok(own.ok, JSON.stringify(own));
  const { id, publicKey } = own.data as { id: string; publicKey: string };
  await ce.host.json("PUT", "/host/devices", [ce.person.entry, { id, publicKey, role: "engine" }]);
}

export async function signedInAccount(ce: { name: string }, request: { source: string; name: string; settings: Record<string, unknown> }): Promise<{ id: string }> {
  return JSON.parse(await docker("exec", "-e", `REQUEST=${JSON.stringify(request)}`, ce.name, "node", "--input-type=module", "-e", `
    import { signedInAccount } from "./test/support/accounts.ts";
    process.stdout.write(JSON.stringify(signedInAccount(${JSON.stringify(CE_HOME)}, JSON.parse(process.env.REQUEST))));`));
}

export async function webmailAccount(ce: { name: string }, person: ReturnType<typeof personDevice>): Promise<string> {
  const server = `http://${ce.name}:8080`;
  const account = await signedInAccount(ce, { source: "webmail", name: "anna@webmail.test", settings: { server } });
  await docker("exec", "-e", `ACCOUNT=${JSON.stringify(account)}`, "-e", `SERVER=${server}`, ce.name, "node", "--input-type=module", "-e", `
    import { signedIn } from "./test/support/webmail-session.ts";
    import { WEBMAIL_USERS } from "./fixtures/webmail/server.ts";
    await signedIn({ origin: process.env.SERVER }, ${JSON.stringify(CE_HOME)}, JSON.parse(process.env.ACCOUNT), WEBMAIL_USERS[0]);`);
  const operations: Array<{ source: string; id: string; on?: string[] }> = await person.json("GET", "/operations");
  assert.ok(operations.find((o) => o.source === "webmail" && o.id === "inbox.list")?.on?.includes(account.id), "inbox.list is not switched on");
  return account.id;
}

export async function webmailControl(ce: { name: string }, name: string, ...args: unknown[]): Promise<unknown> {
  const answer = JSON.parse(await docker("exec", "-e", `ARGS=${JSON.stringify(args)}`, ce.name, "node", "-e",
    `fetch("http://localhost:8080/__control/${name}", { method: "POST", body: process.env.ARGS }).then((r) => r.text()).then((t) => process.stdout.write(t))`));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.result;
}

function personDevice(url: string) {
  const device = signer(url, "heavy-test-person");
  return {
    ...device,
    entry: { id: "heavy-test-person", publicKey: device.publicKey, role: "person" as const },
    async approve(action: string): Promise<any> {
      const { fields } = await device.json("GET", `/actions/${encodeURIComponent(action)}`);
      return device.json("POST", `/actions/${encodeURIComponent(action)}/approve`, { fields, signature: device.sign(fields) });
    },
  };
}

function signer(url: string, id: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const canonical = (f: Record<string, string | number>) => `{${Object.keys(f).sort().map((k) => `${JSON.stringify(k)}:${JSON.stringify(f[k])}`).join(",")}}`;
  return {
    publicKey: publicKey.export({ format: "jwk" }).x!,
    sign: (text: string) => sign(null, Buffer.from(text, "utf8"), privateKey).toString("base64url"),
    async json(method: string, path: string, body?: unknown): Promise<any> {
      const text = body === undefined ? "" : JSON.stringify(body);
      const time = Date.now();
      const nonce = randomBytes(18).toString("base64url");
      const signature = sign(null, Buffer.from(canonical({ method, path, body: sha(text), time, nonce, device: id })), privateKey).toString("base64url");
      const res = await fetch(`${url}${path}`, {
        method,
        headers: { "yce-device": id, "yce-time": String(time), "yce-nonce": nonce, "yce-signature": signature, [PROTOCOL_HEADER]: String(PROTOCOL), ...(text ? { "content-type": "application/json" } : {}) },
        ...(text ? { body: text } : {}),
      });
      assert.ok(res.ok, `${method} ${path}: ${res.status} ${await res.clone().text()}`);
      return res.json();
    },
  };
}
