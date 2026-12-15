import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = new URL("..", import.meta.url).pathname;
const folders = new Set(["src", "test", "docs", "agentvm", "vm", "examples", "tools", "fixtures",
  ...readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules").map((e) => e.name)]);
const docs = ["AGENTS.md", ...readdirSync(path.join(root, "docs"), { recursive: true }).map(String).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`)];

test("every repo path a doc names in backticks exists", () => {
  const missing: string[] = [];
  for (const doc of docs) {
    if (!existsSync(path.join(root, doc))) {
      missing.push(`${doc}: the doc itself`);
      continue;
    }
    for (const [, quoted] of readFileSync(path.join(root, doc), "utf8").matchAll(/`([^`\n]+)`/g)) {
      const named = quoted.replace(/^\.\//, "").replace(/(:\d+(-\d+)?)+$/, "").replace(/#.*$/, "");
      if (/[\s*<>{}$]/.test(named)) continue;
      const atRoot = /^[\w.-]+\.(md|ts|sh|c)$/.test(named);
      if (!atRoot && !(named.includes("/") && folders.has(named.split("/")[0]!))) continue;
      if (!existsSync(path.join(root, named))) missing.push(`${doc}: ${quoted}`);
    }
  }
  assert.deepEqual(missing, []);
});
