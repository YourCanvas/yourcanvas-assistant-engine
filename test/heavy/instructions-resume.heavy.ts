import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { krunStarter } from "../../src/krun-starter.ts";
import type { Harness } from "../../src/tasks.ts";
import { testEngine } from "../support/engine.ts";
import { account, MAIL, read } from "../support/task.ts";
import { watching } from "../support/watched-vm.ts";

const CACHE = process.env.YCE_AGENTVM ?? path.join(homedir(), ".cache/yce-agentvm");

for (const harness of ["claude code", "codex", "opencode"] as Harness[]) {
  test(`${harness}: instructions changed between two messages reach the resumed session, saying they replace the old (Claude Code and Codex keep the first AGENTS.md)`, { timeout: 600_000 }, async (t) => {
    const work = mkdtempSync("/tmp/yce-own-");
    t.after(() => rmSync(work, { recursive: true, force: true }));
    const starter = watching(krunStarter({ binary: path.join(CACHE, "bin/yce-starter"), workRoot: work, keep: true }));
    const e = await testEngine(t, { agentVm: { starter, image: path.join(CACHE, "agent-root.img") } });
    e.connectionEngine.accounts.push(account(MAIL, "webmail", "test mailbox"));
    e.connectionEngine.operations.push(read("webmail", "newest-mails", [MAIL]));
    await e.listed();
    const file = path.join(e.home, "sign-in.json");
    writeFileSync(file, JSON.stringify(harness === "codex" ? e.vendor.codexSignIn() : harness === "opencode" ? { provider: "openrouter", key: e.vendor.chatKey() } : e.vendor.claudeSignIn()));
    assert.equal((await e.command("sign-in", "take", harness, file)).ok, true);
    rmSync(file);
    if (harness === "opencode") assert.equal((await e.call("harness.choose", { harness: "opencode", model: "stand-in/model", typed: true })).ok, true);
    await e.useHarness(harness);
    e.vendor.claudeReply = () => "Noted.";
    e.vendor.codexReply = () => "Noted.";
    e.vendor.chatReply = () => "Noted.";

    assert.equal((await e.call("instructions.set", { text: "Sign every answer as OWN-ONE.", base: "" })).ok, true);
    assert.equal(((await e.call("conversation.start", {})) as any).data.conversation.id, 1);
    const send = async (text: string) => {
      const sent = (await e.call("conversation.send", { id: 1, text })) as any;
      assert.equal(sent.ok, true, JSON.stringify(sent));
      const asked = Date.now();
      while (((await e.call("run.get", { id: sent.data.run })) as any).data.run.outcome === null) {
        if (Date.now() - asked > 240_000) throw new Error(`no answer in 240 s: ${JSON.stringify(e.operatorLog.slice(-5))}`);
        await new Promise((r) => setTimeout(r, 500));
      }
      const talk = ((await e.call("conversation.get", { id: 1 })) as any).data.messages.at(-1);
      assert.deepEqual(talk.outcome, { kind: "done" }, JSON.stringify(talk));
    };
    await send("Hello.");
    const before = e.vendor.calls.length;
    assert.equal((await e.call("instructions.set", { text: "Sign every answer as OWN-TWO.", base: "Sign every answer as OWN-ONE." })).ok, true);
    await send("Again.");
    const second = e.vendor.calls.slice(before).filter((c) => c.body !== undefined).map((c) => JSON.stringify(c.body));
    const last = second.filter((b) => b.includes("Again.")).at(-1) ?? "";
    t.diagnostic(`${harness}: calls in the second message ${second.length}; OWN-TWO in its last ${last.includes("OWN-TWO")}, OWN-ONE in it ${last.includes("OWN-ONE")}`);
    assert.ok(last.includes("OWN-TWO"), "the changed instructions reach the resumed session");
    assert.ok(!last.includes("OWN-ONE") || last.includes("They replace the ones you were given before."), "where the old ones are still there, the new ones say they replace them");
  });
}
