import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { exampleSettings, parseWidget, widgetTask, type WidgetFile } from "@yourcanvas/protocol/widget";
import { parseTask } from "@yourcanvas/protocol/widget/tasks";
import { parseTile } from "@yourcanvas/protocol/widget/tiles";
import { ACCOUNT_MARK, publishedDigests } from "../src/made.ts";

const gallery = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, "../../yourcanvas-gallery"));
const git = (...args: string[]) => execFileSync("git", ["-C", gallery, ...args], { encoding: "utf8", maxBuffer: 64 << 20 });

export function digestsOf(raw: unknown, now = Date.now()): string[] {
  const file: WidgetFile = parseWidget(raw, now);
  const sources = [...new Set(file.steps.filter((s) => !Object.hasOwn(s, "list")).map((s) => (s as { source: string }).source))];
  const anySlots = file.any ?? {};
  const catalogue = Object.entries(anySlots).map(([slot, iface]) => ({ id: `published-${slot}`, kind: "signed-in" as const, implements: [iface] }));
  const accounts = sources.map((s) => (Object.hasOwn(anySlots, s)
    ? { id: `acc-${s}`, source: `published-${s}`, name: ACCOUNT_MARK, settings: {} }
    : { id: `acc-${s}`, source: "published", entry: s, name: ACCOUNT_MARK, settings: {} }));
  const answers = Object.fromEntries(Object.entries(file.asks ?? {}).map(([id, ask], i) => [id, ask.kind === "address" ? `https://answer-${i}.published.invalid/` : `answer ${i} published`]));
  return ["en", ...Object.keys(file.i18n ?? {})].map((lang) => {
    const made = widgetTask(file, { answers, settings: exampleSettings(file), lang, accounts: Object.fromEntries(sources.map((s) => [s, `acc-${s}`])), timeZone: "UTC" }, accounts, [], [], catalogue);
    const task = parseTask(made.task, now);
    const { task: _, ...tile } = parseTile({ ...made.tile, task: task.name });
    return publishedDigests(tile, task, { names: [], answers: Object.values(answers) });
  }).flat();
}

if (import.meta.main) {
  if (!existsSync(path.join(gallery, "widgets"))) throw new Error(`Writes src/published.ts from the gallery's history: node tools/published-digests.ts [a yourcanvas-gallery checkout]. ${gallery} has no widgets folder.`);
  const seen = new Set<string>();
  const out: Record<string, Set<string>> = {};
  let refused = 0;
  for (const commit of git("log", "--all", "--format=%H", "--", "widgets/").split("\n").filter(Boolean)) {
    for (const line of git("ls-tree", commit, "widgets/").split("\n").filter((l) => l.endsWith(".json"))) {
      const blob = line.split(/\s+/)[2]!;
      if (seen.has(blob)) continue;
      seen.add(blob);
      let raw: any;
      try {
        raw = JSON.parse(git("cat-file", "-p", blob));
      } catch {
        continue;
      }
      if (typeof raw?.id !== "string") continue;
      try {
        for (const digest of digestsOf(raw)) (out[raw.id] ??= new Set()).add(digest);
      } catch {
        refused++;
      }
    }
  }
  const sorted = Object.fromEntries(Object.keys(out).sort().map((id) => [id, [...out[id]!].sort()]));
  const lines = Object.entries(sorted).map(([id, digests]) => `  ${JSON.stringify(id)}: [${digests.map((d) => JSON.stringify(d)).join(", ")}],`);
  writeFileSync(path.join(import.meta.dirname, "../src/published.ts"), [
    "// Made by tools/published-digests.ts from the gallery's history. Only tiles made before their origin kept `made` need it.",
    "/** Per widget of the gallery, the digest of every version it published as a home makes it, in each of its languages. */",
    "export const PUBLISHED: Readonly<Record<string, readonly string[]>> = {", ...lines, "};", "",
  ].join("\n"));
  console.log(`${seen.size} files, ${Object.keys(sorted).length} widgets, ${Object.values(sorted).flat().length} digests; ${refused} files this protocol no longer makes.`);
}
