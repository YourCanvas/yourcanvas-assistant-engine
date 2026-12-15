import type { Rendered, RenderRequest } from "@yourcanvas/protocol/contracts/connection-engine";
import { GRID, type Cells, type Size } from "@yourcanvas/protocol/widget/grid";
import { blocksIn, type Block } from "@yourcanvas/protocol/widget/blocks";
import { resolveTile, type Result, type Tile } from "@yourcanvas/protocol/widget/tiles";
import { at } from "@yourcanvas/protocol/widget/values";
import { resolveView } from "@yourcanvas/protocol/widget/resolve";

export const PIXELS = {
  computer: { w: 200, h: 186, gap: 16, most: 4 },
  phone: { w: 173, h: 170, gap: 12, most: 2 },
} as const;

export function pixelsOf(units: Cells, phone: Cells = units): Record<keyof typeof PIXELS, { width: number; height: number }> {
  const side = (n: number, unit: number, gap: number) => Math.round(n * unit + (n - 1) * gap);
  const of = (u: Cells, { w, h, gap, most }: (typeof PIXELS)[keyof typeof PIXELS]) => ({ width: side(Math.min(u.w, most), w, gap), height: side(u.h, h, gap) });
  return { computer: of(units, PIXELS.computer), phone: of(phone, PIXELS.phone) };
}
export const unitsOf = (size: Size): Cells => GRID.sizes[size];

const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const empty = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");
const show = (v: unknown) => JSON.stringify(v);
const LISTS = ["repeat", "timeline", "table", "spark", "bars"];

function refsOf(block: Block, where: string): Array<{ ref: Record<string, any>; at: string }> {
  const out: Array<{ ref: Record<string, any>; at: string }> = [];
  const walk = (v: unknown, here: string) => {
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${here}[${i}]`));
    if (!isObject(v)) return;
    if (typeof v.$item === "string" || typeof v.$from === "string" || typeof v.$result === "string") return void out.push({ ref: v, at: here });
    for (const [k, x] of Object.entries(v)) if (!["count", "when", "is", "where", "tone"].includes(k)) walk(x, `${here}.${k}`);
  };
  for (const [k, v] of Object.entries(block)) if (!["children", "item", "items", "type", "when", "tone"].includes(k)) walk(v, `${where}.${k}`);
  return out;
}

function valueOf(ref: Record<string, any>, result: Result | undefined, item?: unknown): unknown {
  const base = typeof ref.$item === "string" ? at(item, ref.$item)
    : typeof ref.$result === "string" ? at(result && { markdown: result.markdown, json: result.json }, ref.$result)
    : at((result?.json as any)?.steps?.[ref.$from], ref.path);
  if (typeof ref.first === "string" || typeof ref.last === "string") return Array.isArray(base) && base.length ? at(ref.first !== undefined ? base[0] : base.at(-1), ref.first ?? ref.last) : undefined;
  return base;
}
const refWords = (ref: Record<string, any>) => show(Object.fromEntries(Object.entries(ref).filter(([k]) => ["$item", "$from", "path", "$result", "first", "last"].includes(k))));

export function dataChecks(tile: Pick<Tile, "view">, result: Result | undefined, when: { timeZone?: string; now?: number } = {}): string[] {
  const found: string[] = [];
  const all = blocksIn(tile.view);
  const lists = new Map<string, unknown[]>();
  for (const { block, at: where, inItem } of all) {
    const b = block as Record<string, any>;
    if (!LISTS.includes(block.type) || inItem) continue;
    const items = isObject(b.items) ? valueOf(b.items, result) : undefined;
    if (!Array.isArray(items)) {
      found.push(`${where}.items finds no list at ${refWords(b.items)} in this result: check the step's id and the path.`);
      continue;
    }
    lists.set(where, items);
    if (items.length === 0) {
      found.push(block.type === "spark" || block.type === "bars" ? `${where} has no points in this result.` : `${where} is empty in this result: it shows ${b.empty ? `its empty words ${show(b.empty)}` : "the app's own words: give it empty words of yours"}.`);
    }
    if (block.type === "spark" || block.type === "bars") {
      const drawn = resolveView(block, { result: result && { markdown: result.markdown, json: result.json }, ...when }) as { points?: Array<{ value: unknown } | null>; bars?: Array<{ value: { value: unknown } | null }> };
      const values = (drawn.points ?? drawn.bars?.map((x) => x.value) ?? []).map((v) => v?.value);
      const numbers = values.filter((v) => typeof v === "number" && Number.isFinite(v));
      if (block.type === "spark" && values.length > 0 && numbers.length < 2) found.push(`${where} draws no line in this result: fewer than two of its points have a number.`);
      else if (values.length === 1) found.push(`${where} has one point in this result: a chart says little with one; a figure may say it better.`);
      else if (values.length > 1 && isObject(b.value) && values.every((v) => v === 0 || empty(v))) found.push(`${where} is all zeros or empty in this result: check ${refWords(b.value)}.`);
    }
  }
  for (const { block, at: where, inItem } of all) {
    const own = LISTS.includes(block.type) && !inItem && block.type !== "repeat" && block.type !== "timeline" ? lists.get(where) : undefined;
    const holder = [...lists.keys()].filter((l) => where.startsWith(`${l}.item`)).sort((a, b) => b.length - a.length)[0];
    for (const { ref, at: field } of refsOf(block, where)) {
      if (block.type === "avatar" && field === `${where}.picture`) continue;
      if (typeof ref.$item === "string") {
        const items = own ?? (holder !== undefined ? lists.get(holder) : (block.type === "repeat" || block.type === "timeline") && !inItem ? lists.get(where) : undefined);
        if (items?.length && items.every((i) => empty(valueOf(ref, result, i)))) found.push(`${field} ${refWords(ref)} is empty in every item of this result: the read may give it under another name, or not at all.`);
      } else if (!inItem && empty(valueOf(ref, result))) found.push(`${field} ${refWords(ref)} is empty in this result.`);
    }
  }
  return found;
}

export interface ToDraw {
  tile: Tile;
  option?: number;
  size: Size | Cells;
  phone?: Cells;
}

export interface PreviewParts {
  render(request: RenderRequest): Promise<Rendered>;
  look: "glass" | "paper";
  lang?: string;
  timeZone: string;
}

export interface Looked {
  option?: number;
  size: Size | Cells;
  data: string[];
  computer: { width: number; height: number; findings: string[] } | null;
  phone: { width: number; height: number; findings: string[] } | null;
}

export const NOTHING_TO_FIX = "The data check found nothing to fix: each part the tile shows has a value in this result.";

export async function look(parts: PreviewParts, tiles: ToDraw[], result: Result | undefined, picture: boolean): Promise<{ tiles: Looked[]; drawn?: string; pictures: string[] }> {
  const checked = (t: ToDraw) => {
    const found = dataChecks(t.tile, result, { timeZone: parts.timeZone, ...(result ? { now: result.at } : {}) });
    return found.length ? found : [NOTHING_TO_FIX];
  };
  const looked: Looked[] = tiles.map((t) => ({ ...(t.option === undefined ? {} : { option: t.option }), size: t.size, data: checked(t), computer: null, phone: null }));
  const drawings = tiles.flatMap((t) => {
    const { view } = resolveTile(t.tile, result, { timeZone: parts.timeZone, ...(result ? { now: result.at } : {}) });
    const words = Object.fromEntries((["label", "sub", "foot"] as const).filter((k) => t.tile[k] !== undefined).map((k) => [k, t.tile[k]]));
    const units = typeof t.size === "string" ? unitsOf(t.size) : t.size;
    const px = pixelsOf(units, t.phone ?? units);
    return (["computer", "phone"] as const).map((width) => ({ view: view as unknown as Record<string, unknown>, ...words, ...(t.tile.kind === "text" ? { bare: true } : {}), ...px[width] }));
  });
  let rendered: Rendered["drawings"];
  try {
    ({ drawings: rendered } = await parts.render({ look: parts.look, ...(parts.lang ? { lang: parts.lang } : {}), timeZone: parts.timeZone, now: result?.at ?? Date.now(), ...(picture ? { picture: true } : {}), drawings }));
  } catch (error) {
    return { tiles: looked, drawn: `The drawing could not be made (${error instanceof Error ? error.message : "no answer"}): only the data was checked.`, pictures: [] };
  }
  looked.forEach((l, i) => {
    for (const [j, width] of (["computer", "phone"] as const).entries()) {
      const d = drawings[2 * i + j]!;
      l[width] = { width: d.width, height: d.height, findings: rendered[2 * i + j]?.findings ?? [] };
    }
  });
  return { tiles: looked, pictures: picture ? rendered.flatMap((r) => (r.picture ? [r.picture] : [])) : [] };
}
