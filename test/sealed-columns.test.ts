import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { SEALED_COLUMNS } from "../src/at-rest.ts";

const src = new URL("../src", import.meta.url).pathname;
const COMPARED = String.raw`\s*(=|==|!=|<>|<=|>=|<|>|\blike\b|\bglob\b|\bin\b|\bis\b|\bbetween\b)`;

test("no SQL filters, joins or sorts on a sealed column of src/at-rest.ts: it holds a sealed value whenever the home encrypts", () => {
  const found: string[] = [];
  for (const file of readdirSync(src).filter((f) => f.endsWith(".ts"))) {
    const text = readFileSync(path.join(src, file), "utf8");
    for (const [, quoted] of text.matchAll(/\b(?:prepare|exec)\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)/g)) {
      const statement = quoted!.slice(1, -1).replace(/\\(.)/g, "$1").replace(/\s+/g, " ");
      const clauses = [...statement.matchAll(/\b(where|on|order by|group by)\b(.*?)(?=\b(?:where|on|order by|group by|limit|returning|union)\b|$)/gi)].map(([, kind, clause]) => [kind!, clause!.replace(/\bas\s+\w+/gi, "")] as const);
      const onlyTable = !/\bjoin\b/i.test(statement);
      for (const [table, columns] of Object.entries(SEALED_COLUMNS)) {
        const named = new RegExp(String.raw`\b(?:from|join|update)\s+${table}\b(?:\s+(?:as\s+)?(?!where|join|set|on|left|inner|order|group|limit)(\w+))?`, "gi");
        for (const [, alias] of statement.matchAll(named)) {
          const owner = String.raw`(?:\b(?:${table}${alias ? `|${alias}` : ""})\.)`;
          for (const column of columns) {
            const sealed = new RegExp(String.raw`${owner}${column}\b`, "i");
            const compared = new RegExp(String.raw`(?<![\w.])${column}${COMPARED}`, "i");
            const listed = new RegExp(String.raw`(?<![\w.])${column}\b`, "i");
            const bare = (kind: string, clause: string) => onlyTable && (/^(order|group)/i.test(kind) ? listed : compared).test(clause);
            if (clauses.some(([kind, clause]) => sealed.test(clause) || bare(kind, clause))) found.push(`${file}: ${table}.${column} in ${statement.trim().slice(0, 140)}`);
          }
        }
      }
    }
  }
  assert.deepEqual(found, [], "filter on an id, a time or a state; read the rows and compare the opened values in code");
});
