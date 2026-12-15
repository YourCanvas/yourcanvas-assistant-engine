import assert from "node:assert/strict";
import { test } from "node:test";
import { eventsSince } from "../src/events.ts";
import { runLog } from "../src/log.ts";
import { conversations } from "../src/conversations.ts";
import type { SignIns } from "../src/sign-ins.ts";
import { openStore, type Store } from "../src/store.ts";
import { tempHome } from "./support/engine.ts";

const GROWING = ["runs", "messages", "message_parts", "actions"];

function plansOf(db: Store, f: () => void): Array<{ sql: string; plan: string[] }> {
  const seen = new Set<string>();
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => (seen.add(sql), prepare(sql))) as Store["prepare"];
  try {
    f();
  } finally {
    db.prepare = prepare;
  }
  return [...seen].map((sql) => {
    const args = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => 1);
    return { sql, plan: (db.prepare(`explain query plan ${sql}`).all(...args) as Array<{ detail: string }>).map((r) => r.detail) };
  });
}

test("the stream's look, a task's runs, a run with its actions and a conversation's messages read through indexes", (t) => {
  const home = tempHome(t);
  const db = openStore(home);
  t.after(() => db.close());
  const log = runLog(db);
  const talks = conversations(db, home);
  const signIns = { get: () => undefined } as unknown as SignIns;
  const plans = plansOf(db, () => {
    eventsSince(db, signIns, 1);
    log.last("morning");
    log.lastEnded("morning");
    log.harnessRuns("morning", 1);
    log.page({ task: "morning", limit: 10 });
    log.page({ task: "morning", before: 5, limit: 10 });
    log.get(1);
    log.open();
    talks.messages(1);
    talks.count(1);
    talks.lastRun(1);
  });
  assert.ok(plans.length >= 10, "the reads were seen");
  for (const { sql, plan } of plans) {
    const scans = plan.filter((d) => GROWING.some((table) => new RegExp(`^SCAN (${table}|[a-z]) *$|^SCAN ${table}\\b`).test(d) && !/USING (COVERING )?INDEX/.test(d)));
    assert.deepEqual(scans, [], `${sql.replace(/\s+/g, " ")}\n${plan.join("\n")}`);
  }
});
