import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const src = new URL("../src", import.meta.url).pathname;
const DRIVERS = ["claude-code.ts", "codex.ts"];

test("--dangerously-skip-permissions and --dangerously-bypass-approvals-and-sandbox appear in src/ only in the two harness drivers", () => {
  const found = readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /--dangerously-(skip-permissions|bypass-approvals-and-sandbox)/.test(readFileSync(path.join(entry.parentPath, entry.name), "utf8")))
    .map((entry) => path.relative(src, path.join(entry.parentPath, entry.name)))
    .sort();
  assert.deepEqual(found, DRIVERS);
});
