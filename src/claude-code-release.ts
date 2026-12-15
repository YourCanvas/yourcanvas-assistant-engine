// Claude Code's licence keeps it out of a ready-made image, so it is fetched from Anthropic's release address at the
// version and SHA-256 pinned in agentvm/claude-code.json.
import { createHash } from "node:crypto";
import { chmodSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { Plain } from "@yourcanvas/protocol/widget/errors";

export interface ClaudeCodePin {
  version: string;
  releases: string;
  sha256: Record<string, string>;
}

export const CLAUDE_CODE: ClaudeCodePin = JSON.parse(readFileSync(new URL("../agentvm/claude-code.json", import.meta.url), "utf8"));

export const guestPlatform = (arch: string = process.arch) => (arch === "arm64" ? "linux-arm64" : arch === "x64" ? "linux-x64" : undefined);

export const claudeCodeBeside = (image: string, version = CLAUDE_CODE.version) => path.join(path.dirname(image), "claude-code", version, "claude");

export async function fetchClaudeCode({ folder, pin = CLAUDE_CODE, arch = process.arch }: { folder: string; pin?: ClaudeCodePin; arch?: string }): Promise<{ file: string; fetched: boolean }> {
  const platform = guestPlatform(arch);
  const sum = platform && pin.sha256[platform];
  if (!platform || !sum) throw new Plain(`Claude Code runs in the agent VM on arm64 and x64 only, not on ${arch}.`);
  const kept = path.join(folder, "claude-code");
  const file = path.join(kept, pin.version, "claude");
  if (existsSync(file)) return { file, fetched: false };
  mkdirSync(kept, { recursive: true });
  const partial = path.join(kept, `.fetching-${process.pid}`);
  const address = `${pin.releases}/${pin.version}/${platform}/claude`;
  const hash = createHash("sha256");
  try {
    const answer = await fetch(address);
    if (!answer.ok || !answer.body) throw new Error(`the address answered ${answer.status}`);
    const body = Readable.fromWeb(answer.body as ReadableStream<Uint8Array>);
    body.on("data", (chunk: Buffer) => hash.update(chunk));
    await pipeline(body, createWriteStream(partial));
  } catch (error) {
    rmSync(partial, { force: true });
    const why = (error as Error & { cause?: Error }).cause?.message ?? (error as Error).message;
    throw new Plain(`Claude Code ${pin.version} could not be fetched from ${address}: ${why}. Nothing was kept; run prepare again later.`);
  }
  if (hash.digest("hex") !== sum) {
    rmSync(partial, { force: true });
    throw new Plain(`The file fetched for Claude Code ${pin.version} (${platform}) does not match the checksum pinned in agentvm/claude-code.json: it was refused, and nothing was kept.`);
  }
  chmodSync(partial, 0o755);
  mkdirSync(path.dirname(file), { recursive: true });
  renameSync(partial, file);
  for (const other of readdirSync(kept)) if (other !== pin.version) rmSync(path.join(kept, other), { recursive: true, force: true });
  return { file, fetched: true };
}

if (import.meta.main) {
  const [folder] = process.argv.slice(2);
  if (!folder) {
    console.error("Use: node src/claude-code-release.ts <the agent VM's folder>");
    process.exit(2);
  }
  try {
    const began = Date.now();
    const { file, fetched } = await fetchClaudeCode({ folder: path.resolve(folder) });
    console.log(fetched ? `claude code: ${file}, fetched and checked in ${Math.round((Date.now() - began) / 1000)} s` : `claude code: ${file}, there already`);
  } catch (error) {
    console.error(error instanceof Plain ? error.message : error);
    process.exit(1);
  }
}
