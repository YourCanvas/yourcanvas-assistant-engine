import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { SCHEMA_VERSION, STEPS, type Step } from "../src/store.ts";

const SHIPPED = [
  "5ba67746a166c922",
  "ebd52cc716880cef",
  "1caf1edcb4646519",
  "fdf010772907f44b",
  "4493701f19fb6518",
  "3eea03d005a8ab3c",
  "1a6d3c7ac7410913",
  "bd25978bcdce983f",
  "199dec1b97a5ba65",
  "55187b7969a66c90",
  "3d9908141fdbed1b",
  "776b0721db315057",
  "599dfb775df72168",
  "55d8764e6493d2ab",
  "0dc29aaf0cf6f62e",
  "be196c9b7d104de1",
  "fcab08eeededf446",
  "201da12bdd3ff0c7",
  "ac51d3a4a24fd5e5",
  "897fde733fb04de5",
  "8ed5a20b8bf107a3",
  "5164531d3309191c",
  "aafe919ff41cef7e",
  "bb93c9f1b9e43c54",
];

const BASELINE = SCHEMA_VERSION - STEPS.length;
const digest = (step: Step) => createHash("sha256").update(typeof step === "string" ? step : step.toString()).digest("hex").slice(0, 16);

test("no shipped step of the store is edited or removed, and every step has its digest here", () => {
  STEPS.forEach((step, i) => assert.equal(digest(step), SHIPPED[i], `step ${BASELINE + 1 + i} ${SHIPPED[i] ? "shipped and is never edited: add a new step instead" : `is new: add "${digest(step)}" to SHIPPED`}`));
  assert.equal(STEPS.length, SHIPPED.length, "a shipped step is never removed");
});

test('every step has a test that upgrades a store across it, titled "step N (…"', () => {
  const tests = readdirSync(new URL(".", import.meta.url), { recursive: true })
    .filter((file) => String(file).endsWith(".test.ts"))
    .map((file) => readFileSync(new URL(String(file), import.meta.url), "utf8"))
    .join("\n");
  for (let n = BASELINE + 1; n <= SCHEMA_VERSION; n++) assert.match(tests, new RegExp(`\\btest\\(\\s*["'\`]step ${n} \\(`), `no test titled "step ${n} (…" upgrades a store across step ${n}`);
});
