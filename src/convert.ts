// node src/convert.ts --home <folder> --seal | --open
// The supervisor runs this while the engine is stopped, when the home's encryption is turned on or off. The key of
// the sealed files is on standard input, as for main.ts --sealed. It converts what a conversation keeps (the sessions,
// then the store, whose state is the last to change) and can run again after it stopped half way.
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { keepAtRest, openSessions, openStoreColumns, removeRunLeftovers, sessionsAtRest } from "./at-rest.ts";
import { homePaths } from "./home.ts";
import { openStore } from "./store.ts";

const USAGE = "Convert with: node src/convert.ts --home <folder> --seal | --open, the key on standard input";
let values: { home?: string; seal?: boolean; open?: boolean };
try {
  ({ values } = parseArgs({ options: { home: { type: "string" }, seal: { type: "boolean" }, open: { type: "boolean" } } }));
} catch (error) {
  console.error(`${(error as Error).message}\n${USAGE}`);
  process.exit(2);
}
if (!values.home || values.seal === values.open) {
  console.error(USAGE);
  process.exit(2);
}

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
const text = Buffer.concat(chunks).toString("utf8").trim();
if (!/^[A-Za-z0-9_-]{43}$/.test(text)) {
  console.error("The key on standard input is not one of 32 bytes.");
  process.exit(2);
}
const key = Buffer.from(text, "base64url");

try {
  const home = path.resolve(values.home);
  const hasStore = existsSync(homePaths(home).database);
  if (values.seal) {
    removeRunLeftovers(home);
    if (hasStore) {
      const db = openStore(home);
      try {
        keepAtRest(db, home, key);
      } finally {
        db.close();
      }
    } else sessionsAtRest(home, key);
  } else {
    openSessions(home, key);
    if (hasStore) {
      const db = openStore(home);
      try {
        openStoreColumns(db, key);
      } finally {
        db.close();
      }
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
