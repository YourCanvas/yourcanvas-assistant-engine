import assert from "node:assert/strict";
import { test } from "node:test";
import { BLOCKS } from "@yourcanvas/protocol/widget/blocks";
import { RECIPES } from "@yourcanvas/protocol/widget/recipes";
import { ENGINE_TOOL_NAMES, offeredTools } from "../src/engine-tools.ts";
import { instructions, type RunRole } from "../src/roles.ts";

const CONNECTION_TOOLS = ["list_operations", "run_read", "ask_action", "get_action"];

const ROLES: RunRole[] = ["assistant", "conversation"];
const everything = { asked: [{}], sources: {}, texts: {}, memory: {} } as unknown as Parameters<typeof offeredTools>[0];
const toolsOf = (role: RunRole) => offeredTools({ ...everything, role });
const wordsOf = (node: unknown): string[] => typeof node === "string" ? [node] : node && typeof node === "object" ? Object.values(node).flatMap(wordsOf) : [];
const promptOf = (role: RunRole) => [instructions(role, "Anna", "Utrecht", "Europe/Amsterdam", "Short answers."), ...wordsOf(toolsOf(role))].join("\n");

test("the instructions and the tools' words name only tools a run of that role has", () => {
  for (const role of ROLES) {
    const has = new Set([...toolsOf(role).map((t) => t.name), ...CONNECTION_TOOLS]);
    const named = new Set([...promptOf(role).matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)].map((m) => m[0]).filter((word) => ENGINE_TOOL_NAMES.has(word) || CONNECTION_TOOLS.includes(word) || /^(list|get|propose|run|ask|set|read|write|find|test|change|search|look|suggest|preview)_/.test(word)));
    assert.deepEqual([...named].filter((name) => !has.has(name)), [], role);
  }
});

test("each role reads every block and recipe of the protocol, with its line: in its instructions or its tools' words", () => {
  for (const role of ROLES) {
    const prompt = promptOf(role);
    for (const [type, { line }] of Object.entries(BLOCKS)) assert.ok(prompt.includes(`${type}: ${line}`), `${role}: block ${type}`);
    for (const [name, { line }] of Object.entries(RECIPES)) assert.ok(prompt.includes(line), `${role}: recipe ${name}`);
  }
});
