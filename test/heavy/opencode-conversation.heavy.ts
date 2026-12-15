import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { krunStarter } from "../../src/krun-starter.ts";
import { CHAT_PATH } from "../stand-ins/vendor.ts";
import { testEngine } from "../support/engine.ts";
import { account, MAIL, read } from "../support/task.ts";
import { watching } from "../support/watched-vm.ts";

const CACHE = process.env.YCE_AGENTVM ?? path.join(homedir(), ".cache/yce-agentvm");
const GONE = { kind: "session lost", harness: "opencode" };

const said = (body: any): string[] => (body?.messages ?? []).filter((m: any) => m.role === "user").map((m: any) => JSON.stringify(m.content));

test("opencode: a conversation resumes OpenCode's session across messages and a restart, and a lost session ends in a sentence, never a new one", { timeout: 900_000 }, async (t) => {
  const work = mkdtempSync("/tmp/yce-octalk-");
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const starter = watching(krunStarter({ binary: path.join(CACHE, "bin/yce-starter"), workRoot: work, keep: true }));
  const e = await testEngine(t, { agentVm: { starter, image: path.join(CACHE, "agent-root.img") } });
  e.connectionEngine.accounts.push(account(MAIL, "webmail", "test mailbox"));
  e.connectionEngine.operations.push(read("webmail", "newest-mails", [MAIL]));
  await e.listed();
  const file = path.join(e.home, "opencode.json");
  writeFileSync(file, JSON.stringify({ provider: "openrouter", key: e.vendor.chatKey() }));
  assert.equal((await e.command("sign-in", "take", "opencode", file)).ok, true);
  rmSync(file);
  assert.equal((await e.call("harness.choose", { harness: "opencode", model: "stand-in/model", typed: true })).ok, true);
  await e.useHarness("opencode");
  e.vendor.chatReply = (body) => {
    const person = said(body);
    const word = /Remember the word (\w+)/.exec(person.join(" "))?.[1] ?? "lost";
    return `The word is ${word}; you said ${person.length} things.`;
  };
  const chats = () => e.vendor.calls.filter((c) => c.path === CHAT_PATH);

  const send = async (id: number, text: string) => {
    const sent = (await e.call("conversation.send", { id, text })) as any;
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const asked = Date.now();
    let run: any;
    while ((run = ((await e.call("run.get", { id: sent.data.run })) as any).data.run).outcome === null) {
      if (Date.now() - asked > 240_000) throw new Error(`no answer in 240 s: ${JSON.stringify({ log: e.operatorLog, vms: starter.runs.length, events: starter.runs.at(-1)?.events.slice(-12) })}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    const message = ((await e.call("conversation.get", { id })) as any).data.messages.at(-1);
    t.diagnostic(`${id} "${text}": ${JSON.stringify(run.outcome)} in ${Date.now() - asked} ms: ${message.answer}`);
    if (e.operatorLog.length) t.diagnostic(`operator log: ${e.operatorLog.join(" / ")}`);
    return { outcome: run.outcome, answer: message.answer };
  };
  const stream = (n: number) => starter.runs[n]!.events.filter((l) => l.stream === "stdout").flatMap((l) => {
    try {
      return [JSON.parse(l.line)];
    } catch {
      return [];
    }
  });
  const folder = (id: number) => path.join(e.home, "conversations", String(id));

  assert.equal(((await e.call("conversation.start", {})) as any).data.conversation.id, 1);
  assert.deepEqual(await send(1, "Remember the word heron."), { outcome: { kind: "done" }, answer: "The word is heron; you said 1 things." });
  const session = stream(0).find((l) => l.sessionID)?.sessionID;
  assert.match(session ?? "", /^ses_[A-Za-z0-9]{26}$/);
  assert.deepEqual(readdirSync(folder(1)), ["session"], "the rest of the scratch went");
  const files = readdirSync(path.join(folder(1), "session"), { recursive: true }).map(String).sort();
  t.diagnostic(`session files: ${JSON.stringify(files)}`);
  assert.ok(files.includes(path.join("opencode", "opencode", "opencode.db")), JSON.stringify(files));

  await e.restart();
  assert.deepEqual(await send(1, "Which word?"), { outcome: { kind: "done" }, answer: "The word is heron; you said 2 things." });
  assert.ok(starter.runs[1]!.run.command.join(" ").endsWith(`--session ${session}`), starter.runs[1]!.run.command.join(" "));
  assert.equal(stream(1).find((l) => l.sessionID)?.sessionID, session);

  assert.equal((await e.call("harness.choose", { harness: "opencode", model: "stand-in/other", effort: "high", typed: true })).ok, true);
  assert.deepEqual(await send(1, "And again?"), { outcome: { kind: "done" }, answer: "The word is heron; you said 3 things." });
  const third = chats().at(-1)!;
  assert.deepEqual([third.body.model, third.body.reasoning], ["stand-in/other", { effort: "high" }]);
  assert.equal(stream(2).find((l) => l.sessionID)?.sessionID, session);
  assert.equal(chats().length, 3);

  assert.equal(((await e.call("conversation.start", {})) as any).data.conversation.id, 2);
  assert.deepEqual((await send(2, "Remember the word wren.")).outcome, { kind: "done" });
  rmSync(path.join(folder(1), "session"), { recursive: true, force: true });
  cpSync(path.join(folder(2), "session"), path.join(folder(1), "session"), { recursive: true });
  const vms = starter.runs.length;
  assert.deepEqual(await send(1, "Which word now?"), { outcome: GONE, answer: null });
  assert.equal(starter.runs.length, vms + 1, "its agent VM started");
  assert.equal(chats().length, 4, "its first model call was refused: nothing reached the vendor");
  assert.equal(existsSync(path.join(folder(1), "session", "opencode")), false, "the session's files went");
  assert.deepEqual(await send(1, "Still there?"), { outcome: GONE, answer: null });
  assert.equal(starter.runs.length, vms + 1, "no agent VM for a session known to be gone");

  rmSync(path.join(folder(2), "session"), { recursive: true, force: true });
  assert.deepEqual(await send(2, "Which word?"), { outcome: GONE, answer: null });
  assert.equal(starter.runs.length, vms + 1);
  assert.equal(chats().length, 4);
});
