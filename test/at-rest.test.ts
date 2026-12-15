import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { seal } from "@yourcanvas/protocol/sealed";
import { keepAtRest, openSession, sealSession, SEALED_COLUMNS } from "../src/at-rest.ts";
import { hashOf } from "../src/memory.ts";
import { openStore } from "../src/store.ts";
import type { Harness } from "../src/tasks.ts";
import { tempHome, testEngine, until } from "./support/engine.ts";
import { account, MAIL, read } from "./support/task.ts";

const SRC = path.join(import.meta.dirname, "..", "src");
const MARKS = ["FACT-ADA-7", "NAME-ZOE", "CITY-HAARLEM", "TITLE-WEEK", "PROMPT-MARK"];

const data = (answer: { ok: boolean; data?: unknown }): any => {
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return answer.data;
};

function holding(dir: string, text: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .filter((file) => readFileSync(file).includes(text));
}

async function convert(home: string, way: "--seal" | "--open", key: Buffer): Promise<{ code: number | null; said: string }> {
  const child = spawn(process.execPath, [path.join(SRC, "convert.ts"), "--home", home, way], { stdio: ["pipe", "ignore", "pipe"] });
  let said = "";
  child.stderr.on("data", (d) => (said += d));
  child.stdin.end(`${key.toString("base64url")}\n`);
  const [code] = await once(child, "exit");
  return { code, said };
}

async function sealedConversation(t: TestContext, harness: Harness) {
  const key = randomBytes(32);
  const e = await testEngine(t, { key });
  e.connectionEngine.accounts.push(account(MAIL, "webmail", "test mailbox"));
  e.connectionEngine.operations.push(read("webmail", "newest-mails", [MAIL]));
  await e.listed();
  const file = path.join(path.dirname(e.home), `${path.basename(e.home)}-sign-in.json`);
  writeFileSync(file, JSON.stringify(harness === "codex" ? e.vendor.codexSignIn() : e.vendor.claudeSignIn()));
  assert.equal((await e.command("sign-in", "take", harness, file)).ok, true);
  const heard = (body: any) => `Heard: ${(body?.messages ?? body?.input ?? []).filter((m: any) => m.role === "user")
    .map((m: any) => (typeof m.content === "string" ? m.content : m.content.map((c: any) => c.text ?? "").join("")).split("\n")[0]).join(" | ")}`;
  e.vendor.claudeReply = heard;
  e.vendor.codexReply = heard;
  data(await e.call("name.set", { name: "NAME-ZOE" }));
  data(await e.call("city.set", { city: "CITY-HAARLEM" }));
  data(await e.call("conversation.start", { title: "TITLE-WEEK" }));
  const send = async (text: string) => {
    const sent = data(await e.call("conversation.send", { id: 1, text }));
    let outcome: unknown = null;
    await until(async () => (outcome = data(await e.call("run.get", { id: sent.run })).run.outcome) !== null, `the end of run ${sent.run}`);
    assert.deepEqual(outcome, { kind: "done" });
  };
  return { ...e, key, send, folder: path.join(e.home, "conversations", "1") };
}

for (const harness of ["claude code", "codex"] as Harness[]) {
  test(`${harness} on a sealed home: the session is sealed between turns and resumes, and no file of the home holds what was said, a proposal, the name or the city`, async (t) => {
    const e = await sealedConversation(t, harness);
    e.starter.script = [{ turn: "answer" }];
    await e.send("My sister is FACT-ADA-7.");
    assert.deepEqual(readdirSync(e.folder).sort(), ["session.sealed"], "between turns only the sealed session");
    e.starter.script = [
      { tool: "assistant-engine", name: "propose_task", arguments: { change: "new", task: { name: "evening", kind: "agent run", what: { prompt: "PROMPT-MARK of my mail." }, accounts: [MAIL], when: "by hand" } } },
      { turn: "answer" },
    ];
    await e.send("Who is my sister?");
    const { messages } = data(await e.call("conversation.get", { id: 1 }));
    assert.equal(messages[1].answer, "Heard: My sister is FACT-ADA-7. | Who is my sister?", "the second turn resumed the first's session");
    assert.equal(data(await e.call("proposal.list", {})).proposals[0].task.what.prompt, "PROMPT-MARK of my mail.");
    assert.equal(data(await e.call("name.get", {})).name, "NAME-ZOE");

    await e.restart();
    assert.equal(data(await e.call("conversation.get", { id: 1 })).conversation.title, "TITLE-WEEK");
    for (const mark of MARKS) assert.deepEqual(holding(e.home, mark), [], mark);
    for (const secret of ["NAME-ZOE", "CITY-HAARLEM"]) assert.deepEqual(holding(e.home, hashOf(secret)), [], `no unsalted digest of ${secret}`);
    const [{ state }] = (() => {
      const db = openStore(e.home);
      try {
        return db.prepare("select state from at_rest").all() as Array<{ state: string }>;
      } finally {
        db.close();
      }
    })();
    assert.equal(state, "sealed");
  });
}

test("encrypt off and on again: the converter opens and seals the sessions and the store, runs twice the same, and the conversation resumes after", async (t) => {
  const e = await sealedConversation(t, "claude code");
  e.starter.script = [{ turn: "answer" }];
  await e.send("My sister is FACT-ADA-7.");
  await e.stop();

  for (let i = 0; i < 2; i++) assert.deepEqual(await convert(e.home, "--open", e.key), { code: 0, said: "" });
  assert.ok(existsSync(path.join(e.folder, "session")) && !existsSync(path.join(e.folder, "session.sealed")));
  const db = openStore(e.home);
  assert.deepEqual(db.prepare("select text from messages").all().map((r: any) => r.text), ["My sister is FACT-ADA-7."]);
  assert.deepEqual({ ...db.prepare("select state from at_rest").get() }, { state: "plain" });
  keepAtRest(db, e.home, undefined);
  db.prepare("update conversations set memory_told = ? where id = 1").run(JSON.stringify({ name: hashOf("NAME-ZOE"), city: hashOf("CITY-HAARLEM") }));
  db.close();

  for (let i = 0; i < 2; i++) assert.deepEqual(await convert(e.home, "--seal", e.key), { code: 0, said: "" });
  for (const mark of ["FACT-ADA-7", "NAME-ZOE", "CITY-HAARLEM", hashOf("NAME-ZOE"), hashOf("CITY-HAARLEM")]) assert.deepEqual(holding(e.home, mark), [], mark);
  await e.start();
  await e.send("Who is my sister?");
  assert.equal(data(await e.call("conversation.get", { id: 1 })).messages[1].answer, "Heard: My sister is FACT-ADA-7. | Who is my sister?");
  await e.stop();
  for (const secret of ["NAME-ZOE", "CITY-HAARLEM"]) assert.deepEqual(holding(e.home, hashOf(secret)), [], `no unsalted digest of ${secret} after sealing`);
});

test("an engine without the key refuses a sealed store or a sealed session; with a wrong key the converter changes nothing", async (t) => {
  const e = await sealedConversation(t, "claude code");
  e.starter.script = [{ turn: "answer" }];
  await e.send("My sister is FACT-ADA-7.");
  await e.stop();
  const db = openStore(e.home);
  t.after(() => db.close());
  assert.throws(() => keepAtRest(db, e.home, undefined), /is encrypted, and the engine was started without its key/);
  db.prepare("update at_rest set state = 'plain'").run();
  assert.throws(() => keepAtRest(db, e.home, undefined), /conversations in .* are encrypted/);
  db.prepare("update at_rest set state = 'sealed'").run();
  const wrong = await convert(e.home, "--open", randomBytes(32));
  assert.equal(wrong.code, 1);
  assert.ok(existsSync(path.join(e.folder, "session.sealed")) && !existsSync(path.join(e.folder, "session")));
});

test("a plain session left by a stopped turn is newer than the sealed one: the start seals it over the old", async (t) => {
  const e = await sealedConversation(t, "claude code");
  e.starter.script = [{ turn: "answer" }];
  await e.send("Hello.");
  await e.stop();
  mkdirSync(path.join(e.folder, "session", "left"), { recursive: true });
  writeFileSync(path.join(e.folder, "session", "left", "newest.txt"), "FACT-ADA-7");
  mkdirSync(path.join(e.folder, "session.0a1b2c.new"));
  await e.start();
  assert.deepEqual(readdirSync(e.folder).sort(), ["session.sealed"]);
  openSession(e.folder, 1, e.key);
  assert.equal(readFileSync(path.join(e.folder, "session", "left", "newest.txt"), "utf8"), "FACT-ADA-7");
});

test("a session is packed without what its links point at, and a sealed session that names a path outside it is refused", (t) => {
  const home = tempHome(t);
  const key = randomBytes(32);
  const folder = path.join(home, "c");
  mkdirSync(path.join(folder, "session"), { recursive: true });
  writeFileSync(path.join(home, "outside.txt"), "OUTSIDE");
  symlinkSync(path.join(home, "outside.txt"), path.join(folder, "session", "link"));
  writeFileSync(path.join(folder, "session", "own.jsonl"), "own");
  sealSession(folder, 3, key);
  openSession(folder, 3, key);
  assert.deepEqual(readdirSync(path.join(folder, "session")), ["own.jsonl"]);

  sealSession(folder, 3, key);
  assert.throws(() => openSession(folder, 4, key), /does not open/, "a session belongs to its conversation");
  writeFileSync(path.join(folder, "session.sealed"), `${seal(key, "conversation 3 session", JSON.stringify({ format: 1, entries: [{ path: "../escaped", data: "" }] }))}\n`);
  assert.throws(() => openSession(folder, 3, key), /outside it/);
  assert.deepEqual(readdirSync(folder).sort(), ["session.sealed"], "nothing half-opened is left");
});

test("every sealed column is a text column of the store", (t) => {
  const db = openStore(tempHome(t));
  t.after(() => db.close());
  for (const [table, columns] of Object.entries(SEALED_COLUMNS)) {
    const have = new Map((db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string; type: string }>).map((c) => [c.name, c.type]));
    for (const column of columns) assert.equal(have.get(column), "TEXT", `${table}.${column}`);
  }
});

test("a session half removed or half opened when the engine stopped is never taken for the newest: the converter removes it, and the sealed one stays whole", async (t) => {
  const e = await sealedConversation(t, "claude code");
  e.starter.script = [{ turn: "answer" }];
  await e.send("My sister is FACT-ADA-7.");
  await e.stop();
  const whole = readFileSync(path.join(e.folder, "session.sealed"), "utf8");
  for (const left of ["session.0a1b2c.old", "session.3d4e5f.new"]) {
    mkdirSync(path.join(e.folder, left));
    writeFileSync(path.join(e.folder, left, "half.jsonl"), "FACT-ADA-7");
  }
  assert.deepEqual(await convert(e.home, "--seal", e.key), { code: 0, said: "" });
  assert.deepEqual(readdirSync(e.folder), ["session.sealed"]);
  assert.equal(readFileSync(path.join(e.folder, "session.sealed"), "utf8"), whole);
  assert.deepEqual(holding(e.home, "FACT-ADA-7"), []);
});
