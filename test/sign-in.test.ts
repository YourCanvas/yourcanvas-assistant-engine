import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { testEngine } from "./support/engine.ts";

const SECRET = "REALSECRETPART0123456789abcdefREALSECRET";
const claudeFile = (access = `sk-ant-oat01-${SECRET}`) => ({
  claudeAiOauth: { accessToken: access, refreshToken: `sk-ant-ort01-REFRESH${SECRET}`, expiresAt: 1_800_000_000_000, scopes: ["user:inference"], subscriptionType: "max" },
});

const homeFilesBut = (home: string, keep: (name: string) => boolean) =>
  readdirSync(home, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && !keep(e.name))
    .map((e) => readFileSync(path.join(e.parentPath, e.name), "latin1"));

test("sign-in take keeps the file for its harness in the home, readable by its owner only, and shows no token", async (t) => {
  const e = await testEngine(t);
  const file = path.join(e.home, "given.json");
  writeFileSync(file, JSON.stringify(claudeFile()), { mode: 0o644 });

  const answer = await e.command("sign-in", "take", "claude", "code", file);
  assert.equal(answer.ok, true, answer.output);
  assert.match(answer.output, /^Took in the sign-in for Claude Code\./);
  assert.doesNotMatch(answer.output, /REALSECRET|sk-ant/);

  const kept = readdirSync(e.home).filter((n) => n.startsWith("sign-in"));
  assert.deepEqual(kept, ["sign-in-claude-code.json"]);
  const keptFile = path.join(e.home, kept[0]);
  assert.equal(statSync(keptFile).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(keptFile, "utf8")).claudeAiOauth.accessToken, `sk-ant-oat01-${SECRET}`);

  writeFileSync(file, JSON.stringify(claudeFile(`sk-ant-oat01-SECOND${SECRET}`)));
  assert.equal((await e.command("sign-in", "take", "claude code", "given.json")).ok, false, "a file is relative to where the command was typed");
  assert.equal((await e.command("sign-in", "take", "claude code", file)).ok, true);
  assert.match(readFileSync(keptFile, "utf8"), /SECOND/);
  assert.deepEqual(readdirSync(e.home).filter((n) => n.startsWith("sign-in")), ["sign-in-claude-code.json"]);
  assert.equal(statSync(keptFile).mode & 0o777, 0o600);

  for (const text of homeFilesBut(e.home, (n) => n.startsWith("sign-in") || n === "given.json")) assert.ok(!text.includes(SECRET.slice(0, 12)));
  assert.doesNotMatch((await e.command("log")).output, /REALSECRET/);
});

test("sign-in take for Codex keeps its auth.json the same way", async (t) => {
  const e = await testEngine(t);
  const file = path.join(e.home, "auth.json");
  writeFileSync(file, JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: "x.y.z", access_token: `a.${SECRET}.b`, refresh_token: `rt-${SECRET}`, account_id: "acct-1" }, last_refresh: "2026-11-22T08:00:00Z" }));
  const answer = await e.command("sign-in", "take", "codex", file);
  assert.equal(answer.ok, true, answer.output);
  assert.match(answer.output, /^Took in the sign-in for Codex\./);
  assert.equal(statSync(path.join(e.home, "sign-in-codex.json")).mode & 0o777, 0o600);
});

test("sign-in take refuses in plain words, never quoting the file", async (t) => {
  const e = await testEngine(t);
  const file = path.join(e.home, "given.json");
  const refusal = async (content: string, ...harness: string[]) => {
    writeFileSync(file, content);
    const answer = await e.command("sign-in", "take", ...harness, file);
    assert.equal(answer.ok, false);
    assert.doesNotMatch(answer.output, /REALSECRET|sk-ant/);
    return answer.output;
  };
  assert.equal(await refusal(`{"claudeAiOauth": {"accessToken": "sk-ant-oat01-${SECRET}"`, "claude", "code"), `The file ${file} is not a sign-in: it is not JSON.`);
  assert.equal(
    await refusal(JSON.stringify({ claudeAiOauth: { accessToken: `sk-ant-oat01-${SECRET}` } }), "claude", "code"),
    `harness sign-in invalid (harness claude code; detail it needs claudeAiOauth with an access token, a refresh token and an expiry, or a primaryApiKey for another model address)`,
  );
  assert.equal(
    await refusal(JSON.stringify(claudeFile()), "codex"),
    `harness sign-in invalid (harness codex; detail it needs tokens with an access token, a refresh token and an account id, or auth_mode apikey with an OPENAI_API_KEY for another model address)`,
  );
  assert.equal(await refusal(JSON.stringify(claudeFile()), "gemini"), 'There is no harness "gemini". The harnesses are: claude code, codex, opencode.');
  assert.equal((await e.command("sign-in", "take", "codex", path.join(e.home, "missing.json"))).output, `There is no file ${path.join(e.home, "missing.json")}.`);
  assert.equal((await e.command("sign-in", "take", "codex")).output, "Give the harness and the file: sign-in take <harness> <file>");
  assert.equal((await e.command("sign-in")).output, "Use: sign-in take, sign-in status.");
  assert.deepEqual(readdirSync(e.home).filter((n) => n.startsWith("sign-in")), []);
});
