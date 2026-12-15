// node src/main.ts --home <folder> --connection-engine <address> [--front-door <address>] [--agent-vm <folder>]
//   [--agent-vms <n>] [--sealed]
// --sealed: the supervisor writes the key of the sealed files (32 bytes, base64url, one line) on standard input and
// closes it; never in an argument or the environment.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { systemClock } from "./clock.ts";
import { PROVIDERS, type ProviderId } from "./providers/provider.ts";
import { startEngine } from "./engine.ts";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import { homePaths } from "./home.ts";
import { agentVmIn } from "./krun-starter.ts";

const USAGE = "Start the engine with: node src/main.ts --home <folder> --connection-engine <address> [--front-door <address>] [--agent-vm <folder>] [--agent-vms <n>] [--sealed]";

const VENDORS = Object.fromEntries(Object.entries(PROVIDERS).map(([id, p]) => [id, p.address])) as Record<ProviderId, string>;
const REFRESH = Object.fromEntries(Object.entries(PROVIDERS).flatMap(([id, p]) => ("refreshAddress" in p ? [[id, p.refreshAddress]] : []))) as Partial<Record<ProviderId, string>>;

let values: { home?: string; "connection-engine"?: string; "front-door"?: string; "agent-vm"?: string; "agent-vms"?: string; sealed?: boolean };
try {
  ({ values } = parseArgs({ options: { home: { type: "string" }, "connection-engine": { type: "string" }, "front-door": { type: "string" }, "agent-vm": { type: "string" }, "agent-vms": { type: "string" }, sealed: { type: "boolean" } } }));
} catch (error) {
  console.error(`${(error as Error).message}\n${USAGE}`);
  process.exit(2);
}
const agentVms = Number(values["agent-vms"] ?? 1);
if (!values.home || !values["connection-engine"] || !Number.isInteger(agentVms) || agentVms < 1) {
  console.error(USAGE);
  process.exit(2);
}

async function keyFromInput(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(text)) {
    console.error("The key on standard input is not one of 32 bytes.");
    process.exit(2);
  }
  return Buffer.from(text, "base64url");
}
const key = values.sealed ? await keyFromInput() : undefined;

try {
  const home = path.resolve(values.home);
  const workRoot = homePaths(home).vms;
  const agentVm = agentVmIn(values["agent-vm"], workRoot);
  const engine = await startEngine({ home, clock: systemClock, addresses: { connectionEngine: values["connection-engine"], ...(values["front-door"] ? { frontDoor: values["front-door"] } : {}), vendors: VENDORS, refresh: REFRESH, agentVm }, agentVms, key });
  mkdirSync(workRoot, { recursive: true, mode: 0o700 });
  console.log(`The engine runs; its command line is at ${homePaths(home).socket}.`);
  const stop = async () => {
    await engine.stop();
    process.exit(0);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
} catch (error) {
  console.error(error instanceof Plain ? error.message : error);
  process.exit(1);
}
