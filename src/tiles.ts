import { REASON_CLASSES, type Outcome, type Reason } from "@yourcanvas/protocol/codes";
import { fine } from "./errors.ts";
import type { Run } from "./log.ts";
import type { Tile } from "@yourcanvas/protocol/widget/tiles";

type Problem = "never ran" | "sign in again" | "the site changed" | "a tool changed" | "only via browser" | "waits for your approval" | "did not finish";

const SIGN_IN: ReadonlyArray<Outcome["kind"]> = ["sign in again", "signed out", "site check", "other account"];
export const RECONNECT = ["mcp needs sign-in", "mcp needs key", "mcp account unclear", "mail auth failed", "mail needs sign-in"];

export function problemOf(last: Run | undefined): { kind: Problem; outcome: Outcome | null } | null {
  if (!last || last.outcome === null) return { kind: "never ran", outcome: null };
  const outcome = last.outcome;
  if (outcome.kind === "waiting for you") return { kind: "waits for your approval", outcome };
  if (outcome.kind === "tool changed") return { kind: "a tool changed", outcome };
  if (outcome.kind === "only via browser") return { kind: "only via browser", outcome };
  if (fine(outcome)) return null;
  const reason = outcome.kind === "read failed" ? (outcome as { reason?: unknown }).reason : undefined;
  if (reason === "only via browser") return { kind: "only via browser", outcome };
  const read = reason === undefined ? undefined : (REASON_CLASSES as Record<string, (typeof REASON_CLASSES)[Reason]>)[String(reason)] ?? REASON_CLASSES.error;
  const kind: Problem = SIGN_IN.includes(outcome.kind) || RECONNECT.includes(String(reason)) ? "sign in again"
    : read !== undefined && read !== "transient" ? "the site changed" : "did not finish";
  return { kind, outcome };
}

export function itemCalls(tile: Pick<Tile, "detail" | "aside">): Array<{ account: string; operation: string }> {
  return [...(tile.detail?.open ? [tile.detail.open.read] : []), ...(tile.aside ? [tile.aside.act] : [])];
}

export function onAccounts<T extends Pick<Tile, "detail" | "aside">>(tile: T, account: (a: string) => string): T {
  const out = { ...tile };
  const read = tile.detail?.open?.read;
  if (read && account(read.account) !== read.account) out.detail = { ...tile.detail, open: { ...tile.detail!.open!, read: { ...read, account: account(read.account) } } };
  if (tile.aside && account(tile.aside.act.account) !== tile.aside.act.account) out.aside = { ...tile.aside, act: { ...tile.aside.act, account: account(tile.aside.act.account) } };
  return out;
}

export function mapsJson(tile: Pick<Tile, "view" | "detail">): boolean {
  const refers = (v: unknown): boolean => Array.isArray(v) ? v.some(refers)
    : v !== null && typeof v === "object" && Object.entries(v).some(([k, w]) => (k === "$result" && typeof w === "string" ? w === "json" || w.startsWith("json.") : refers(w)));
  return refers([tile.view, tile.detail]);
}

export function answerAsResult(answer: string): { markdown: string; json?: unknown } {
  const parsed = (text: string): object | undefined => {
    try {
      const value: unknown = JSON.parse(text);
      return value !== null && typeof value === "object" ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const whole = parsed(answer.trim());
  if (whole !== undefined) return { markdown: "", json: whole };
  const blocks = [...answer.matchAll(/^```(?:json)?[ \t]*\n([^]*?)\n```[ \t]*$/gm)];
  const json = blocks.length === 1 ? parsed(blocks[0][1]) : undefined;
  if (json === undefined) return { markdown: answer };
  const [block] = blocks;
  return { markdown: (answer.slice(0, block.index) + answer.slice(block.index + block[0].length)).replaceAll(/\n{3,}/g, "\n\n").trim(), json };
}
