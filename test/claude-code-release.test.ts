import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { CLAUDE_CODE, claudeCodeBeside, fetchClaudeCode, guestPlatform, type ClaudeCodePin } from "../src/claude-code-release.ts";

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");

async function standInReleases(t: TestContext, files: Record<string, string>) {
  const asked: string[] = [];
  const server: Server = createServer((req, res) => {
    asked.push(req.url!);
    const [, version, platform, name] = req.url!.split("/");
    const body = name === "claude" ? files[`${version}/${platform}`] : undefined;
    if (body === undefined) return res.writeHead(404).end();
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, asked };
}

const folder = (t: TestContext) => {
  const dir = mkdtempSync(path.join(tmpdir(), "yce-claude-code-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const pinOf = (url: string, version: string, program: string): ClaudeCodePin =>
  ({ version, releases: url, sha256: { "linux-arm64": sha256(program), "linux-x64": sha256(`${program} x64`) } });

test("the pin names a version and a checksum for the guest's two platforms, at Anthropic's release address", () => {
  assert.match(CLAUDE_CODE.version, /^\d+\.\d+\.\d+$/);
  assert.equal(CLAUDE_CODE.releases, "https://downloads.claude.ai/claude-code-releases");
  assert.deepEqual(Object.keys(CLAUDE_CODE.sha256).sort(), ["linux-arm64", "linux-x64"]);
  for (const sum of Object.values(CLAUDE_CODE.sha256)) assert.match(sum, /^[0-9a-f]{64}$/);
  assert.equal(guestPlatform("arm64"), "linux-arm64");
  assert.equal(guestPlatform("x64"), "linux-x64");
  assert.equal(guestPlatform("riscv64"), undefined);
});

test("the right checksum: the file for the guest's platform is kept beside the guest image, executable; fetched once", async (t) => {
  const releases = await standInReleases(t, { "9.1.0/linux-arm64": "#!claude 9.1.0", "9.1.0/linux-x64": "#!claude 9.1.0 x64" });
  const dir = folder(t);
  const pin = pinOf(releases.url, "9.1.0", "#!claude 9.1.0");
  const kept = await fetchClaudeCode({ folder: dir, pin, arch: "arm64" });
  assert.deepEqual(kept, { file: path.join(dir, "claude-code", "9.1.0", "claude"), fetched: true });
  assert.equal(kept.file, claudeCodeBeside(path.join(dir, "agent-root.img"), "9.1.0"));
  assert.equal(readFileSync(kept.file, "utf8"), "#!claude 9.1.0");
  assert.equal(statSync(kept.file).mode & 0o777, 0o755);
  assert.deepEqual(releases.asked, ["/9.1.0/linux-arm64/claude"]);
  assert.deepEqual(await fetchClaudeCode({ folder: dir, pin, arch: "arm64" }), { file: kept.file, fetched: false });
  assert.deepEqual(releases.asked, ["/9.1.0/linux-arm64/claude"]);
  const other = folder(t);
  await fetchClaudeCode({ folder: other, pin: pinOf(releases.url, "9.1.0", "#!claude 9.1.0"), arch: "x64" });
  assert.equal(readFileSync(path.join(other, "claude-code", "9.1.0", "claude"), "utf8"), "#!claude 9.1.0 x64");
});

test("a wrong checksum is refused in a sentence, and nothing is kept", async (t) => {
  const releases = await standInReleases(t, { "9.1.0/linux-arm64": "#!something else" });
  const dir = folder(t);
  await assert.rejects(fetchClaudeCode({ folder: dir, pin: pinOf(releases.url, "9.1.0", "#!claude 9.1.0"), arch: "arm64" }), {
    message: "The file fetched for Claude Code 9.1.0 (linux-arm64) does not match the checksum pinned in agentvm/claude-code.json: it was refused, and nothing was kept.",
  });
  assert.deepEqual(readdirSync(path.join(dir, "claude-code")), []);
});

test("the address down, or without the file: a sentence, and nothing is kept", async (t) => {
  const releases = await standInReleases(t, {});
  const dir = folder(t);
  await assert.rejects(fetchClaudeCode({ folder: dir, pin: pinOf(releases.url, "9.1.0", "x"), arch: "arm64" }), {
    message: `Claude Code 9.1.0 could not be fetched from ${releases.url}/9.1.0/linux-arm64/claude: the address answered 404. Nothing was kept; run prepare again later.`,
  });
  const down = "http://127.0.0.1:9";
  await assert.rejects(fetchClaudeCode({ folder: dir, pin: pinOf(down, "9.1.0", "x"), arch: "arm64" }), (error: Error) => {
    assert.match(error.message, /^Claude Code 9\.1\.0 could not be fetched from http:\/\/127\.0\.0\.1:9\/9\.1\.0\/linux-arm64\/claude: .+\. Nothing was kept; run prepare again later\.$/);
    return true;
  });
  assert.deepEqual(readdirSync(path.join(dir, "claude-code")), []);
  await assert.rejects(fetchClaudeCode({ folder: dir, pin: pinOf(down, "9.1.0", "x"), arch: "riscv64" }), {
    message: "Claude Code runs in the agent VM on arm64 and x64 only, not on riscv64.",
  });
});

test("the pinned version changed: the new one is fetched and the one it replaces is removed", async (t) => {
  const releases = await standInReleases(t, { "9.1.0/linux-arm64": "#!claude 9.1.0", "9.2.0/linux-arm64": "#!claude 9.2.0" });
  const dir = folder(t);
  await fetchClaudeCode({ folder: dir, pin: pinOf(releases.url, "9.1.0", "#!claude 9.1.0"), arch: "arm64" });
  await assert.rejects(fetchClaudeCode({ folder: dir, pin: pinOf(releases.url, "9.2.0", "#!not it"), arch: "arm64" }));
  assert.deepEqual(readdirSync(path.join(dir, "claude-code")), ["9.1.0"]);
  const kept = await fetchClaudeCode({ folder: dir, pin: pinOf(releases.url, "9.2.0", "#!claude 9.2.0"), arch: "arm64" });
  assert.equal(readFileSync(kept.file, "utf8"), "#!claude 9.2.0");
  assert.deepEqual(readdirSync(path.join(dir, "claude-code")), ["9.2.0"]);
  assert.equal(existsSync(path.join(dir, "claude-code", "9.1.0")), false);
});
