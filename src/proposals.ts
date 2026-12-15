import { looseCanonical as canonical } from "@yourcanvas/protocol/widget/values";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import type { Store } from "./store.ts";
import { parseTask, type Task } from "@yourcanvas/protocol/widget/tasks";
import { type Tasks } from "./tasks.ts";
import { sizeWrong, type Size } from "@yourcanvas/protocol/widget/grid";
import { parseTile, type Tile } from "@yourcanvas/protocol/widget/tiles";
import { partsOff, slotsIn } from "@yourcanvas/protocol/widget/blocks";
import { widgetParts } from "./canvases.ts";
import { SEALED_COLUMNS, sealerOf } from "./at-rest.ts";
import { RECIPES } from "@yourcanvas/protocol/widget/recipes";

type Change = "new" | "change" | "settings" | "off" | "remove";

export type ProposedTile = Omit<Tile, "task"> & { size?: Size };
export interface Suggestion {
  title: string;
  why: string;
}
export const SUGGESTION = { title: 60, why: 120, most: 3 } as const;

export interface Option {
  tile: ProposedTile;
  why: string;
}

export interface Proposal {
  id: number;
  change: Change;
  name: string;
  task?: Task;
  tile?: ProposedTile;
  options?: Option[];
  widget?: number;
  suggestion?: Suggestion;
  settings?: Record<string, unknown>;
  from: { task: string; run: number };
  at: number;
}

export const proposalName = (id: number) => `task proposal ${id}`;

export const OPTIONS = { fewest: 2, most: 3, why: 120 } as const;

export type Checked = { change: Change; name: string; task?: Task; tile?: ProposedTile; options?: Option[]; widget?: number; settings?: Record<string, unknown> };

export interface Proposals {
  propose(input: Record<string, unknown>, from: { task: string; run: number }): Promise<number>;
  check(input: Record<string, unknown>): Promise<Checked>;
  keep(checked: Checked, from: { task: string; run: number }, suggestion?: Suggestion): number;
  added(conversation: string, widget: number, task: string): void;
  untold(conversation: string): Array<{ id: number; widget: number; task: string }>;
  told(ids: number[]): void;
  forget(conversation: string): void;
  get(id: number): Proposal | undefined;
  list(): Proposal[];
  remove(id: number): void;
}

export interface TilesSeen {
  get(id: number): Tile | undefined;
  of(task: string): Array<Tile & { id: number }>;
}

const CHANGES: Change[] = ["new", "change", "settings", "off", "remove"];
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export function keptHidden(tile: Tile, had: Tile): Tile {
  if (tile.hidden || !had.hidden?.length) return tile;
  const parts = slotsIn(tile.view, tile.detail?.view, tile.detail?.open?.view);
  const kept = had.hidden.filter((h) => parts.includes(h));
  return kept.length && !partsOff(tile.view, kept).has(tile.view) ? { ...tile, hidden: kept } : tile;
}

export function proposals(db: Store, tasks: Tasks, now: () => number, changed: () => void, fits: (task: Task) => Promise<Task>,
  tileFits: (tile: Tile, task: Task) => Promise<Tile>, tiles: TilesSeen, valuesFit: (task: Task, values: Record<string, unknown>) => Promise<Task>): Proposals {
  type Row = { id: number; change: Change; name: string; task: string | null; tile: string | null; options: string | null; widget: number | null; suggestion: string | null; settings: string | null; from_task: string; from_run: number; at: number };
  const sealer = sealerOf(db);
  const SEALED = SEALED_COLUMNS.proposals;
  const opened = (r: Row): Row => ({ ...r, ...Object.fromEntries(SEALED.map((c) => [c, sealer.out("proposals", c, r[c])])) });
  const sealed = (c: (typeof SEALED)[number], value: unknown) => (value ? sealer.in("proposals", c, JSON.stringify(value)) : null);
  const toProposal = (given: Row): Proposal => {
    const r = opened(given);
    return {
    id: r.id, change: r.change, name: r.name, ...(r.task === null ? {} : { task: JSON.parse(r.task) }), ...(r.tile === null ? {} : { tile: JSON.parse(r.tile) }),
    ...(r.options === null ? {} : { options: JSON.parse(r.options) }), ...(r.widget === null ? {} : { widget: r.widget }), ...(r.suggestion === null ? {} : { suggestion: JSON.parse(r.suggestion) }),
    ...(r.settings === null ? {} : { settings: JSON.parse(r.settings) }), from: { task: r.from_task, run: r.from_run }, at: r.at,
    };
  };
  const keep = ({ change, name, task, tile, options, widget, settings }: Checked, from: { task: string; run: number }, suggestion?: Suggestion) => {
    const row = db.prepare("insert into proposals (change, name, task, tile, options, widget, suggestion, settings, from_task, from_run, at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning id")
      .get(change, name, sealed("task", task), sealed("tile", tile), sealed("options", options), widget ?? null, sealed("suggestion", suggestion), sealed("settings", settings), from.task, from.run, now()) as { id: number };
    changed();
    return row.id;
  };

  const tileChecked = async (given: unknown, task: Task, had: Tile | undefined, where: string): Promise<ProposedTile> => {
    const whole = isObject(given);
    const { size, recipe, ...rest } = whole ? given : {};
    if (recipe !== undefined && !Object.hasOwn(RECIPES, recipe as string)) throw new Plain(`${where}: "recipe" is one of ${Object.keys(RECIPES).join(", ")}, or left out.`);
    const { task: _, ...tile } = await tileFits(parseTile(whole ? { ...rest, task: task.name } : given), task);
    const kept = new Set(had ? widgetParts(had) : []);
    if (widgetParts(tile).some((p) => !kept.has(p))) {
      throw new Plain(`${where} takes a value from another widget: that is the person's to put in, with Edit text. Bind the value from this task's result.`);
    }
    const own = whole && Object.hasOwn(rest, "hidden") ? { hidden: tile.hidden ?? [] } : {};
    if (had || size === undefined) return { ...tile, ...own };
    const wrong = sizeWrong(size);
    if (wrong) throw new Plain(`${where}: ${wrong}`);
    return { ...tile, ...own, size: size as Size };
  };

  async function checked(input: Record<string, unknown>): Promise<Checked> {
    const change = input.change as Change;
    if (!CHANGES.includes(change)) throw new Plain(`Say which change: "change" is one of ${CHANGES.map((c) => JSON.stringify(c)).join(", ")}.`);
    if (change === "settings") return settingsChecked(input);
    if (input.settings !== undefined) throw new Plain(`"settings" comes with a change of settings only: { "change": "settings", "name": "<task>", "settings": { ... } }.`);
    if ((input.tile !== undefined || input.options !== undefined || input.widget !== undefined) && (change === "off" || change === "remove")) {
      throw new Plain(`A tile comes with a new task or a change to one: "${change}" takes only the task's name.`);
    }
    if (change === "off" || change === "remove") {
      if (typeof input.name !== "string") throw new Plain(`Give the task's name: { "change": "${change}", "name": "<task>" }.`);
      const live = tasks.get(input.name);
      if (!live) throw new Plain(`There is no task named ${JSON.stringify(input.name)}.`);
      if (change === "off" && !live.on) throw new Plain(`The task ${JSON.stringify(live.name)} is off already.`);
      return { change, name: live.name };
    }
    if (!isObject(input.task)) throw new Plain(`Give the whole task: { "change": "${change}", "task": { ... } }, as the task schema describes it.`);
    if (input.tile !== undefined && input.options !== undefined) throw new Plain("Give one tile, or options to choose from: not both.");
    const task = await fits(parseTask(input.task, now()));
    const live = tasks.get(task.name);
    if (change === "new" && live) throw new Plain(`There is already a task named ${JSON.stringify(task.name)}: propose a change to it.`);
    if (change === "change" && !live) throw new Plain(`There is no task named ${JSON.stringify(task.name)}: propose a new task.`);

    let widget: number | undefined;
    let had: Tile | undefined;
    if (input.widget !== undefined) {
      if (!Number.isInteger(input.widget)) throw new Plain("\"widget\" is a tile's id, as get_task gives it with the task's tiles.");
      widget = input.widget as number;
      had = tiles.get(widget);
      if (!had) throw new Plain(`There is no widget ${widget}: get_task gives a task's tiles with their ids.`);
      if (input.tile === undefined) throw new Plain(`Give the widget's new tile: { "widget": ${widget}, "tile": { ... } }.`);
      if (input.options !== undefined) throw new Plain("Options are for a new widget: a change to a widget there is gives its one new tile.");
      if (live && had.task !== task.name) throw new Plain(`There is already a task named ${JSON.stringify(task.name)}: give widget ${widget} a new task, or the one it shows.`);
    } else if (change === "change" && input.tile !== undefined) {
      const shown = tiles.of(task.name);
      if (shown.length !== 1) {
        throw new Plain(shown.length ? `${shown.length} widgets show the task ${JSON.stringify(task.name)}: say which one changes with "widget", its id from get_task.` : `No widget shows the task ${JSON.stringify(task.name)}: a change gives a tile only for a widget there is.`);
      }
      [{ id: widget }] = shown;
      had = shown[0];
    }
    if (change === "change" && widget === undefined && input.options !== undefined) throw new Plain("Options are for a new task's widget: a change gives one new tile for a widget there is.");
    if (change === "change" && widget === undefined && canonical(task) === canonical(live)) throw new Plain(`This is the task ${JSON.stringify(task.name)} as it is.`);

    if (input.options !== undefined) {
      const options = input.options;
      if (!Array.isArray(options) || options.length < OPTIONS.fewest || options.length > OPTIONS.most) {
        throw new Plain(`"options" is ${OPTIONS.fewest} or ${OPTIONS.most} tiles to choose from, each { "tile", "why" }: different ideas on the same task.`);
      }
      const made: Option[] = [];
      for (const [i, option] of options.entries()) {
        if (!isObject(option) || Object.keys(option).some((k) => k !== "tile" && k !== "why")) throw new Plain(`options[${i}] is { "tile", "why" }.`);
        const why = option.why;
        if (typeof why !== "string" || why.trim() === "" || why !== why.trim() || /[\r\n]/.test(why) || why.length > OPTIONS.why) {
          throw new Plain(`options[${i}].why is one line on what this one is good for, at most ${OPTIONS.why} characters.`);
        }
        made.push({ tile: await tileChecked(option.tile, task, undefined, `options[${i}].tile`), why });
      }
      if (new Set(made.map((o) => canonical(o.tile.view))).size !== made.length) throw new Plain("Each option is a different widget: two have the same view.");
      return { change, name: task.name, task, options: made };
    }
    if (input.tile === undefined) return { change, name: task.name, task };
    const tile = await tileChecked(input.tile, task, had, "The tile");
    if (had && (had.kind === "text") !== (tile.kind === "text")) throw new Plain(`Widget ${widget} ${had.kind === "text" ? "is" : "is not"} a text widget, and stays ${had.kind === "text" ? "one" : "so"}: give its tile ${had.kind === "text" ? "with" : "without"} "kind": "text".`);
    return { change, name: task.name, task, tile, ...(widget === undefined ? {} : { widget }) };
  }

  async function settingsChecked(input: Record<string, unknown>): Promise<Checked> {
    const words = 'Give { "change": "settings", "name": "<task>", "settings": { "<setting>": <its new value> } }: get_task gives the task\'s settings.';
    if (Object.keys(input).some((k) => !["change", "name", "settings"].includes(k))) throw new Plain(`A change of settings changes nothing else of the task. ${words}`);
    if (typeof input.name !== "string" || !isObject(input.settings) || Object.keys(input.settings).length === 0) throw new Plain(words);
    const live = tasks.get(input.name);
    if (!live) throw new Plain(`There is no task named ${JSON.stringify(input.name)}.`);
    if (!live.settings) throw new Plain(`The task ${JSON.stringify(live.name)} has no settings: propose a change to the task.`);
    const values = input.settings;
    await valuesFit(live, values);
    if (Object.entries(values).every(([id, v]) => canonical(v) === canonical(live.settings![id]!.value))) throw new Plain(`These are the settings of the task ${JSON.stringify(live.name)} as they are.`);
    return { change: "settings", name: live.name, settings: values };
  }

  return {
    async propose(input, from) {
      return keep(await checked(input), from);
    },
    check: checked,
    keep,
    added(conversation, widget, task) {
      db.prepare("insert into widgets_added (conversation, widget, task, at) values (?, ?, ?, ?)").run(conversation, widget, task, now());
    },
    untold(conversation) {
      return db.prepare("select id, widget, task from widgets_added where conversation = ? and told = 0 order by id").all(conversation) as Array<{ id: number; widget: number; task: string }>;
    },
    told(ids) {
      for (const id of ids) db.prepare("update widgets_added set told = 1 where id = ?").run(id);
    },
    forget(conversation) {
      db.prepare("delete from widgets_added where conversation = ?").run(conversation);
    },
    get(id) {
      const row = db.prepare("select * from proposals where id = ?").get(id) as Row | undefined;
      return row && toProposal(row);
    },
    list() {
      return (db.prepare("select * from proposals order by id").all() as unknown as Row[]).map(toProposal);
    },
    remove(id) {
      db.prepare("delete from proposals where id = ?").run(id);
    },
  };
}
