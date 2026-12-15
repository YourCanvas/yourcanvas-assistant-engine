import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { REFUSED_COMMANDS } from "./refused.ts";

const root = mkdtempSync(path.join(tmpdir(), "yae-test-home-"));
const bin = path.join(root, "bin");
mkdirSync(bin);
for (const name of REFUSED_COMMANDS) {
  const file = path.join(bin, name);
  writeFileSync(file, `#!/bin/sh\necho "a test ran ${name}; tests never reach the host's ${name}" >&2\nexit 97\n`);
  chmodSync(file, 0o755);
}
const home = path.join(root, "home");
mkdirSync(home);
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = path.join(home, ".config");
process.env.XDG_DATA_HOME = path.join(home, ".local/share");
process.env.XDG_STATE_HOME = path.join(home, ".local/state");
process.env.XDG_CACHE_HOME = path.join(home, ".cache");
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

const isThisComputer = (ip: string) => {
  const bare = ip.replace(/^::ffff:/, "").replace(/%.*$/, "");
  return /^127\./.test(bare) || bare === "::1" || Object.values(networkInterfaces()).flat().some((face) => face?.address === bare);
};
const outside = (to: string) => new Error(`a test reaches only this computer; ${to} is outside it (use a stand-in)`);
const hostOf = (args: unknown[]): string | undefined => {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof first === "object" && first !== null) {
    const options = first as { path?: string; host?: string };
    return options.path ? undefined : (options.host ?? "localhost");
  }
  if (typeof first === "string" && Number.isNaN(Number(first))) return undefined;
  return typeof args[1] === "string" ? args[1] : "localhost";
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const host = hostOf(args);
  if (host !== undefined && net.isIP(host) && !isThisComputer(host)) throw outside(host);
  if (host !== undefined && !net.isIP(host)) {
    // Node emits `lookup` once per address before it dials any; destroying the socket stops the dial.
    this.on("lookup", (error: Error | null, address?: string) => {
      if (!error && address && !isThisComputer(address)) this.destroy(outside(`${host} (${address})`));
    });
  }
  return connect.apply(this, args as never);
} as typeof connect;
