import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { krunStarter } from "../../src/krun-starter.ts";
import type { Harness } from "../../src/tasks.ts";
import { testEngine } from "../support/engine.ts";
import { account, MAIL, read } from "../support/task.ts";
import { watching } from "../support/watched-vm.ts";

const CACHE = process.env.YCE_AGENTVM ?? path.join(homedir(), ".cache/yce-agentvm");
const gone = (harness: "claude code" | "codex") => ({ kind: "session lost", harness });

for (const harness of ["claude code", "codex"] as const satisfies Harness[]) {
  test(`${harness}: a lost session ends the message in a sentence, never a new session`, { timeout: 600_000 }, async (t) => {
    const work = mkdtempSync("/tmp/yce-lost-");
    t.after(() => rmSync(work, { recursive: true, force: true }));
    const starter = watching(krunStarter({ binary: path.join(CACHE, "bin/yce-starter"), workRoot: work, keep: true }));
    const e = await testEngine(t, { agentVm: { starter, image: path.join(CACHE, "agent-root.img") } });
    e.connectionEngine.accounts.push(account(MAIL, "webmail", "test mailbox"));
    e.connectionEngine.operations.push(read("webmail", "newest-mails", [MAIL]));
    await e.listed();
    const file = path.join(e.home, "sign-in.json");
    writeFileSync(file, JSON.stringify(harness === "codex" ? e.vendor.codexSignIn() : e.vendor.claudeSignIn()));
    assert.equal((await e.command("sign-in", "take", harness, file)).ok, true);
    rmSync(file);
    await e.useHarness(harness);
    e.vendor.claudeReply = () => "Noted.";
    e.vendor.codexReply = () => "Noted.";
    const modelCalls = () => e.vendor.calls.filter((c) => c.method === "POST" && c.body !== undefined).length;

    const send = async (id: number, text: string) => {
      const sent = (await e.call("conversation.send", { id, text })) as any;
      assert.equal(sent.ok, true, JSON.stringify(sent));
      const asked = Date.now();
      let run: any;
      while ((run = ((await e.call("run.get", { id: sent.data.run })) as any).data.run).outcome === null) {
        if (Date.now() - asked > 240_000) throw new Error(`no answer in 240 s: ${JSON.stringify({ log: e.operatorLog, vms: starter.runs.length })}`);
        await new Promise((r) => setTimeout(r, 500));
      }
      t.diagnostic(`${id} "${text}": ${JSON.stringify(run.outcome)} in ${Date.now() - asked} ms`);
      return run.outcome as object;
    };
    const session = (id: number) => path.join(e.home, "conversations", String(id), "session");

    assert.equal(((await e.call("conversation.start", {})) as any).data.conversation.id, 1);
    assert.deepEqual(await send(1, "Remember the word heron."), { kind: "done" });
    const calls = modelCalls();
    const files = readdirSync(session(1), { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1, JSON.stringify(files));
    writeFileSync(path.join(session(1), files[0]), "");
    assert.deepEqual(await send(1, "Which word?"), gone(harness));
    const two = starter.runs[1];
    assert.match(two.run.command.join(" "), /resume/);
    assert.equal(two.exit?.code, 1);
    t.diagnostic(`stderr: ${JSON.stringify(two.events.filter((l) => l.stream === "stderr").map((l) => l.line.slice(0, 160)))}`);
    assert.equal(modelCalls(), calls, "nothing reached the vendor");
    assert.equal(existsSync(path.join(session(1), harness === "codex" ? "codex" : "claude")), false, "the session's files went");
    assert.deepEqual(await send(1, "Hello?"), gone(harness));
    assert.equal(starter.runs.length, 2, "no agent VM for the third message");

    assert.equal(((await e.call("conversation.start", {})) as any).data.conversation.id, 2);
    assert.deepEqual(await send(2, "Remember the word heron."), { kind: "done" });
    rmSync(session(2), { recursive: true, force: true });
    assert.deepEqual(await send(2, "Which word?"), gone(harness));
    assert.equal(starter.runs.length, 3, "no agent VM, no new session");
  });
}
