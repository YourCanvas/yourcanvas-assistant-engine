import { createHash } from "node:crypto";
import { hostOf, originOf } from "@yourcanvas/protocol/widget";
import { MAX_WORDS, MORE_WORDS } from "@yourcanvas/protocol/widget/blocks";
import { HEADER } from "@yourcanvas/protocol/widget/tiles";
import { looseCanonical as canonical } from "@yourcanvas/protocol/widget/values";

const TILE = ["view", "detail", "aside", "label", "sub", "foot", "hidden", "kind"] as const;

const withoutAccounts = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(withoutAccounts);
  if (v === null || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).filter(([k, x]) => !(k === "account" && typeof x === "string")).map(([k, x]) => [k, withoutAccounts(x)]));
};

export function madeDigest(tile: Record<string, unknown>, task: Record<string, any> | undefined): string {
  const shown = Object.fromEntries(TILE.filter((k) => tile[k] !== undefined).map((k) => [k, tile[k]]));
  const settings = task?.settings && Object.fromEntries(Object.entries(task.settings as Record<string, Record<string, unknown>>).map(([id, { value: _, ...s }]) => [id, s]));
  const what = task && { kind: task.kind, what: task.what, rrule: task.when?.rrule ?? null, check: task.check ?? null, limits: task.limits ?? null, settings: settings ?? null };
  return createHash("sha256").update(canonical(withoutAccounts({ tile: shown, task: what ?? null }))).digest("hex");
}

export const ACCOUNT_MARK = "⟦account⟧";
const ANSWER_MARKS = { whole: "⟦answer⟧", origin: "⟦answer.origin⟧", host: "⟦answer.host⟧" } as const;
const CUT_AT = [...new Set([...Object.values(HEADER), MORE_WORDS, MAX_WORDS])];

type Mark = readonly [value: string, mark: string];
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function markIn(text: string, marks: readonly Mark[]): string {
  let out = text;
  for (const [value, mark] of marks) {
    const at = new RegExp(`(?<![\\p{L}\\p{N}])${escaped(value)}(?![\\p{L}\\p{N}])`, "gu");
    if (at.test(out)) {
      out = out.replace(at, mark);
      continue;
    }
    if (!CUT_AT.some((most) => text.length <= most && text.length >= most - 1)) continue;
    for (let k = value.length - 1; k >= 1; k--) {
      const part = value.slice(0, k).trimEnd();
      if (part && out.endsWith(part) && !/[\p{L}\p{N}]/u.test(out.charAt(out.length - part.length - 1))) {
        out = out.slice(0, out.length - part.length) + mark;
        break;
      }
    }
  }
  return out;
}

export function publishedDigests(tile: Record<string, unknown>, task: Record<string, any> | undefined, filled: { names: string[]; answers: string[] }): string[] {
  const longestFirst = (list: Mark[]) => list.filter(([v]) => v !== "").sort(([a], [b]) => b.length - a.length);
  const names = longestFirst(filled.names.map((v) => [v, ACCOUNT_MARK]));
  const whole = longestFirst(filled.answers.map((v) => [v, ANSWER_MARKS.whole]));
  const addresses = filled.answers.filter((v) => /^https:\/\//.test(v));
  const origins = longestFirst(addresses.map((v) => [originOf(v), ANSWER_MARKS.origin]));
  const hosts = longestFirst(addresses.map((v) => [hostOf(v), ANSWER_MARKS.host]));
  const orders = [[...names, ...whole, ...origins, ...hosts], [...whole, ...origins, ...hosts, ...names], [...origins, ...whole, ...hosts, ...names], [...names, ...origins, ...whole, ...hosts]];
  return [...new Set(orders.map((marks) => {
    const marked = (v: unknown): unknown => {
      if (typeof v === "string") return markIn(v, marks);
      if (Array.isArray(v)) return v.map(marked);
      if (v === null || typeof v !== "object") return v;
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, marked(x)]));
    };
    return madeDigest(marked(tile) as Record<string, unknown>, marked(task) as Record<string, any> | undefined).slice(0, 16);
  }))];
}
