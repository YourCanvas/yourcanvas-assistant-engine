import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { assistantSocket, makeSocketFolder, socketFolder, socketFolderIs } from "@yourcanvas/protocol/socket-folder";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import type { Harness } from "./tasks.ts";

interface HomePaths {
  socket: string;
  deviceKey: string;
  database: string;
  logFile: string;
  signIn(harness: Harness): string;
  settings(harness: Harness): string;
  runs: string;
  vms: string;
  signInVms: string;
  conversations: string;
  opened: string;
  memory: string;
}

export const homePaths = (home: string): HomePaths => ({
  socket: assistantSocket(home),
  deviceKey: path.join(home, "device-key.json"),
  database: path.join(home, "engine.db"),
  logFile: path.join(home, "engine.log"),
  signIn: (harness) => path.join(home, `sign-in-${harness.replace(/ /g, "-")}.json`),
  settings: (harness) => path.join(home, `settings-${harness.replace(/ /g, "-")}.json`),
  runs: path.join(home, "runs"),
  vms: path.join(home, "vms"),
  signInVms: path.join(home, "sign-in-vms"),
  conversations: path.join(home, "conversations"),
  opened: path.join(home, "opened"),
  memory: path.join(home, "memory.json"),
});

/** The socket's folder must be this user's own, closed to everyone else: anyone may make one in /tmp first. */
export function prepareHome(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  if (!makeSocketFolder(socketFolder("assistant engine", home))) notOwn(home);
}

const notOwn = (home: string): never => {
  throw new Plain(`The folder for the engine's socket, ${socketFolder("assistant engine", home)}, is not a folder of this user's own that only they can enter: remove it, then start the engine again.`);
};

export function ownSocketFolder(home: string): boolean {
  const found = socketFolderIs(socketFolder("assistant engine", home));
  return found === "missing" ? false : found === "own" || notOwn(home);
}
