import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = new URL("..", import.meta.url).pathname;
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

test("the installed @yourcanvas/protocol matches the public release archive pinned in package.json", () => {
  const pin: string = JSON.parse(read("package.json")).dependencies["@yourcanvas/protocol"];
  const installed = JSON.parse(read("node_modules/@yourcanvas/protocol/package.json")).version;
  assert.match(installed, /^\d+\.\d+\.\d+$/);
  assert.equal(pin, `https://github.com/YourCanvas/yourcanvas-protocol/releases/download/v${installed}/yourcanvas-protocol-${installed}.tgz`);
});

test("src/ keeps no copy of a contract of the protocol", () => {
  const contracts = path.join(root, "node_modules/@yourcanvas/protocol/contracts");
  const names = new Set(readdirSync(contracts));
  const texts = new Set([...names].map((name) => readFileSync(path.join(contracts, name), "utf8")));
  const copies = readdirSync(path.join(root, "src"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && (names.has(entry.name) || texts.has(readFileSync(path.join(entry.parentPath, entry.name), "utf8"))))
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
  assert.deepEqual(copies, [], "import the contract from @yourcanvas/protocol instead");
});
