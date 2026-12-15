import { readFileSync } from "node:fs";
import { Ajv, type ErrorObject } from "ajv";
import { Invalid } from "@yourcanvas/protocol/widget/errors";
import { FORMS, fits, wrongPlace, type Form, type Place, type Places } from "@yourcanvas/protocol/widget/grid";
import { isListStep, parseTask, type Task } from "@yourcanvas/protocol/widget/tasks";
import { parseTile, type Tile } from "@yourcanvas/protocol/widget/tiles";
import { widgetParts, type Canvas, type KeptTile, type Placement, type Purpose } from "./canvases.ts";
import { itemCalls, onAccounts } from "./tiles.ts";

export const FORMAT = 1;
export const MOST_BYTES = 950_000;

const SCHEMA = JSON.parse(readFileSync(new URL(import.meta.resolve("@yourcanvas/protocol/contracts/canvas.schema.json")), "utf8"));
let validate: ReturnType<Ajv["compile"]> | undefined;

type FileWall = { photo: string } | { colour: string } | { own: string };
export interface FileWidget {
  id: number;
  look: string;
  places: Places;
  tile: Omit<Tile, "task"> & { task: number | null };
}
export interface CanvasFile {
  yourcanvas: "canvas";
  version: number;
  canvas: { name: string; purpose: Purpose | null; wall: FileWall; text: string };
  accounts: Record<string, { source: string }>;
  tasks: Array<Omit<Task, "on">>;
  widgets: FileWidget[];
}

const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const invalid = (detail: string) => new Invalid(`This is not a canvas file Your Canvas can read: ${detail}`, { code: "canvas file invalid", detail });
export const tooLarge = () => new Invalid(`A canvas file is at most ${MOST_BYTES} bytes.`, { code: "canvas file too large", max: MOST_BYTES });
const isMcp = (source: string) => source.startsWith("mcp:");

function renamed<T extends Omit<Task, "on">>(task: T, name: (account: string) => string): T {
  const what = "steps" in task.what
    ? { ...task.what, steps: task.what.steps.map((s) => (isListStep(s) ? s : { ...s, account: name(s.account) })) }
    : task.what;
  return {
    ...task,
    accounts: task.accounts.map(name),
    what,
    ...(task.check ? { check: { ...task.check, read: { ...task.check.read, account: name(task.check.read.account) } } } : {}),
  } as T;
}

const placementsIn = (v: unknown, placement: (p: number) => number): unknown => {
  if (Array.isArray(v)) return v.map((x) => placementsIn(x, placement));
  if (!isObject(v)) return v;
  const out = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, placementsIn(x, placement)]));
  if (isObject(v.widget) && typeof v.widget.placement === "number") out.widget = { ...v.widget, placement: placement(v.widget.placement) };
  return out;
};

export const retarget = (tile: Tile, placement: (p: number) => number): Tile => ({ ...tile, view: placementsIn(tile.view, placement) as Tile["view"] });

function tileRenamed<T extends Omit<Tile, "task">>(tile: T, account: (a: string) => string, placement: (p: number) => number): T {
  const out = { ...tile, view: placementsIn(tile.view, placement) } as T;
  if (tile.detail) out.detail = placementsIn(tile.detail, placement) as NonNullable<Tile["detail"]>;
  return onAccounts(out, account);
}

export function canvasFile({ canvas, placements, tile, task, sourceOf, photo }: {
  canvas: Canvas;
  placements: Placement[];
  tile: (id: number) => KeptTile;
  task: (name: string) => Task | undefined;
  sourceOf: (account: string) => string | undefined;
  photo?: Buffer;
}): { file: CanvasFile; left: number } {
  const on = [...placements].sort((a, b) => a.id - b.id).map((p) => ({ p, tile: tile(p.tile) }));
  const taskOf = (t: KeptTile) => (t.task === null ? undefined : task(t.task));
  const stays = (t: KeptTile) => (taskOf(t)?.accounts ?? []).some((a) => {
    const source = sourceOf(a);
    return source === undefined || isMcp(source);
  });
  let kept = on.filter(({ tile: t }) => !stays(t));
  const keptIds = new Set(kept.map(({ p }) => p.id));
  kept = kept.filter(({ tile: t }) => widgetParts(t).every((id) => keptIds.has(id)));
  const ids = new Map(kept.map(({ p }, i) => [p.id, i + 1]));

  const slots = new Map<string, string>();
  const slot = (account: string) => {
    if (!slots.has(account)) slots.set(account, `a${slots.size + 1}`);
    return slots.get(account)!;
  };
  const tasks: CanvasFile["tasks"] = [];
  const index = new Map<string, number>();
  const widgets: FileWidget[] = kept.map(({ p, tile: t }) => {
    const its = taskOf(t);
    if (its && !index.has(its.name)) {
      const { on: _on, ...rest } = its;
      index.set(its.name, tasks.length);
      tasks.push(renamed(rest, slot));
    }
    const { id: _id, origin: _o, madeAt: _m, leftAt: _l, task: _t, ...own } = t;
    const drawn = tileRenamed(own, slot, (placement) => ids.get(placement)!);
    return { id: ids.get(p.id)!, look: p.look, places: p.places, tile: { ...drawn, task: its ? index.get(its.name)! : null } };
  });
  const wall: FileWall = "own" in canvas.wall ? { own: photo!.toString("base64") } : canvas.wall;
  return {
    file: {
      yourcanvas: "canvas", version: FORMAT,
      canvas: { name: canvas.name, purpose: canvas.purpose, wall, text: canvas.text },
      accounts: Object.fromEntries([...slots].map(([account, name]) => [name, { source: sourceOf(account)! }])),
      tasks, widgets,
    },
    left: on.length - kept.length,
  };
}

const at = (e: ErrorObject) =>
  e.instancePath.split("/").slice(1).reduce((p, part) => (/^\d+$/.test(part) ? `${p}[${part}]` : p ? `${p}.${part}` : part), "") || "the file";

const hit = (a: Place, b: Place) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

export interface ReadFile {
  canvas: CanvasFile["canvas"];
  slots: Record<string, { source: string }>;
  tasks: Task[];
  widgets: Array<{ id: number; look: string; places: Places; tile: Tile; task: number | null }>;
}

export function readCanvasFile(given: unknown, now: number): ReadFile {
  if (Buffer.byteLength(JSON.stringify(given)) > MOST_BYTES) throw tooLarge();
  if (isObject(given) && given.yourcanvas === "canvas" && Number.isInteger(given.version) && given.version > FORMAT) {
    throw new Invalid(`This canvas file is of format ${given.version}, made by a newer Your Canvas.`, { code: "canvas file newer", version: given.version });
  }
  validate ??= new Ajv({ strict: false, allErrors: false }).compile(SCHEMA);
  if (!validate(given)) {
    const e = validate.errors![0]!;
    throw invalid(`${at(e)} ${e.message}.`);
  }
  const file = given as unknown as CanvasFile;
  const used = new Set(file.tasks.flatMap((t) => t.accounts));
  for (const name of Object.keys(file.accounts)) if (!used.has(name)) throw invalid(`accounts.${name} is read by no task.`);
  for (const name of used) if (!file.accounts[name]) throw invalid(`a task reads ${name}, which accounts does not name.`);
  for (const [name, { source }] of Object.entries(file.accounts)) if (isMcp(source)) throw invalid(`accounts.${name} is a server you added, which stays on its home.`);

  const tasks = file.tasks.map((t, i) => {
    try {
      return parseTask({ ...t, on: false }, now);
    } catch (error) {
      throw invalid(`tasks[${i}]: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  if (new Set(tasks.map((t) => t.name)).size !== tasks.length) throw invalid("two tasks have the same name.");
  const shown = new Set(file.widgets.flatMap((w) => (w.tile.task === null || w.tile.task === undefined ? [] : [w.tile.task])));
  tasks.forEach((_, i) => {
    if (!shown.has(i)) throw invalid(`tasks[${i}] is shown by no widget.`);
  });

  const byId = new Map(file.widgets.map((w) => [w.id, w]));
  if (byId.size !== file.widgets.length) throw invalid("two widgets have the same id.");
  const widgets = file.widgets.map((w, i) => {
    const where = `widgets[${i}]`;
    const task = w.tile.task ?? null;
    if (task !== null && !tasks[task]) throw invalid(`${where}.tile.task is no task of the file.`);
    if (!/^[a-z][a-z-]{0,29}$/.test(w.look)) throw invalid(`${where}.look is a short word, such as standard.`);
    let tile: Tile;
    try {
      tile = parseTile({ ...w.tile, task: task === null ? null : tasks[task]!.name });
    } catch (error) {
      throw invalid(`${where}.tile: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (tile.kind === "text" && task !== null) throw invalid(`${where} is a text widget, which shows no task.`);
    for (const call of itemCalls(tile)) {
      if (task === null || !tasks[task]!.accounts.includes(call.account)) throw invalid(`${where}.tile ${call === tile.aside?.act ? "sets an item aside on" : "opens an item with a read of"} ${call.account}, which its task does not read.`);
    }
    for (const from of widgetParts(tile)) {
      const other = byId.get(from);
      if (!other || other.id === w.id || other.tile.kind === "text") throw invalid(`${where} takes a value from widget ${from}, which is no other widget of the file.`);
    }
    for (const form of FORMS) {
      const wrong = wrongPlace(form, w.places[form]);
      if (wrong) throw invalid(`${where}.places.${form}: ${wrong}`);
    }
    return { id: w.id, look: w.look, places: w.places, tile, task };
  });
  for (const form of FORMS as readonly Form[]) {
    const layout = new Map(widgets.map((w) => [w.id, w.places[form]]));
    if (!fits(layout)) throw invalid(`a widget passes the last row of the ${form} layout.`);
    const all = [...layout];
    for (const [i, [a, p]] of all.entries()) {
      for (const [b, q] of all.slice(i + 1)) if (hit(p, q)) throw invalid(`widgets ${a} and ${b} overlap in the ${form} layout.`);
    }
  }
  return { canvas: file.canvas, slots: file.accounts, tasks, widgets };
}
