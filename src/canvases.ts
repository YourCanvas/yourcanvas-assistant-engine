import { Invalid, Plain } from "@yourcanvas/protocol/widget/errors";
import { NotFound } from "./errors.ts";
import { CELLS, defaultSize, fits, FORMS, freeSpot, resolve, tidy, wrongPlace, type Form, type Place, type Places, type Size } from "@yourcanvas/protocol/widget/grid";
import { inOne as inStore, type Store } from "./store.ts";
import { PHOTOS, type Tile } from "@yourcanvas/protocol/widget/tiles";
import { walls as wallStore, type Photo } from "./walls.ts";

export type Wall = { photo: string } | { colour: string } | { own: number };
export type WallIn = Wall | { upload: Photo };

export type Purpose = "personal" | "business" | "both";

export interface Canvas {
  id: number;
  name: string;
  wall: Wall;
  purpose: Purpose | null;
  text: string;
  position: number;
  changedAt: number;
}

export type Origin = { from: "gallery"; widget: string; version: number; lang?: string; made?: string; updated?: number } | { from: "assistant" } | null;

export interface KeptTile extends Tile {
  id: number;
  origin: Origin;
  madeAt: number;
  leftAt: number | null;
}

export interface Placement {
  id: number;
  canvas: number;
  tile: number;
  look: string;
  places: Places;
}

export type Sizes = Partial<Record<Form, { w: number; h: number }>>;

export const sizesOf = (size: Size): Sizes => Object.fromEntries(FORMS.map((form) => [form, CELLS[size][form]]));

const MAX_CANVASES = 20;
const MAX_TILES = 200;
const MAX_PLACEMENTS = 40;

export const GREETING: Tile = {
  task: null, kind: "text",
  view: {
    type: "col", gap: "xs", children: [
      { type: "text", role: "display", parts: [{ local: "greeting" }, ", ", { local: "name" }, "."], key: "big" },
      { type: "text", role: "body", parts: [{ local: "date" }, " · ", { local: "widgets" }], key: "small" },
    ],
  },
};
export const GREETING_LOOK = "clear";
const GREETING_PLACES: Places = { wide: { x: 0, y: 0, w: 8, h: 3 }, medium: { x: 0, y: 0, w: 12, h: 3 }, narrow: { x: 0, y: 0, w: 8, h: 4 } };

export const widgetParts = (tile: Pick<Tile, "view" | "detail">): number[] => {
  const found = new Set<number>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v === null || typeof v !== "object") return;
    const o = v as Record<string, any>;
    if (o.widget !== null && typeof o.widget === "object" && typeof o.widget.placement === "number") found.add(o.widget.placement);
    Object.values(o).forEach(walk);
  };
  walk([tile.view, tile.detail]);
  return [...found];
};

export const DEFAULT_WALL: Wall = { photo: "lake-mcdonald" };
export const DEFAULT_TEXT = "#ffffff";
export const DEFAULT_LOOK = "standard";

const COLOUR = /^#[0-9a-f]{6}$/;

function checkWall(given: { photo: string } | { colour: string }): Wall {
  if ("photo" in given && !PHOTOS.includes(given.photo)) throw new Invalid(`"wall.photo" is one of the photos that come with the app: ${PHOTOS.map((p) => JSON.stringify(p)).join(", ")}.`, { code: "wall invalid", detail: "wall.photo" });
  if ("colour" in given && !COLOUR.test(given.colour)) throw new Invalid(`"wall.colour" is a colour as #rrggbb, such as #2b423c.`, { code: "wall invalid", detail: "wall.colour" });
  return given;
}

interface CanvasRow { id: number; name: string; wall: string; purpose: Purpose | null; text_colour: string; position: number; changed_at: number }
const toCanvas = (r: CanvasRow): Canvas => ({ id: r.id, name: r.name, wall: JSON.parse(r.wall), purpose: r.purpose, text: r.text_colour, position: r.position, changedAt: r.changed_at });
interface TileRow { id: number; task: string | null; tile: string; origin: string | null; made_at: number; left_at: number | null }
const toTile = (r: TileRow): KeptTile => ({ id: r.id, ...JSON.parse(r.tile), task: r.task, origin: r.origin === null ? null : JSON.parse(r.origin), madeAt: r.made_at, leftAt: r.left_at });
interface PlacementRow { id: number; canvas: number; tile: number; look: string; places: string }
const toPlacement = (r: PlacementRow): Placement => ({ id: r.id, canvas: r.canvas, tile: r.tile, look: r.look, places: JSON.parse(r.places) });

export interface Canvases {
  list(): Canvas[];
  get(id: number): Canvas;
  add(name: string, wall: WallIn, text: string, purpose?: Purpose | null, options?: { greeting?: boolean }): Canvas;
  rename(id: number, name: string): Canvas;
  move(id: number, position: number): Canvas;
  style(id: number, style: { wall?: WallIn; text?: string }): Canvas;
  photo(id: number): Photo | undefined;
  remove(id: number): { thrownAway: number[] };

  tiles(): KeptTile[];
  tile(id: number): KeptTile;
  tilesOf(task: string): KeptTile[];
  addTile(tile: Tile, origin?: Origin): KeptTile;
  editTile(id: number, tile: Tile, origin?: Origin): KeptTile;
  setOrigin(id: number, origin: Origin): void;
  removeTile(id: number): number[];

  placements(canvas: number): Placement[];
  placementsOf(tile: number): Placement[];
  placement(id: number): Placement;
  room(canvases: number[], places?: Places, sizes?: Sizes): void;
  addPlacements(tile: number, canvases: number[], look: string, places?: Places, sizes?: Sizes): Placement[];
  arrange(id: number, form: Form, p: Place): Array<{ id: number } & Place>;
  tidy(canvas: number, form: Form): Array<{ id: number } & Place>;
  restyle(id: number, look: string): Placement;
  takeAway(id: number): Placement & { thrownAway: boolean };
  clear(canvas: number): { was: Placement[]; thrownAway: number[] };
}

export function canvases(db: Store, now: () => number, changed: () => void): Canvases {
  const touch = (ids: number[]) => {
    const at = now();
    for (const id of new Set(ids)) db.prepare("update canvases set changed_at = ?, changes = changes + 1 where id = ?").run(at, id);
    if (ids.length) changed();
  };
  const shelve = () => {
    db.prepare("insert into library (id, changed_at, changes) values (1, ?, 1) on conflict (id) do update set changed_at = excluded.changed_at, changes = changes + 1").run(now());
    changed();
  };
  const live = () => db.prepare("select * from canvases where removed = 0 order by position, id").all() as unknown as CanvasRow[];
  const renumber = (ids: number[]) => ids.forEach((id, i) => db.prepare("update canvases set position = ? where id = ?").run(i, id));
  const get = (id: number) => {
    const row = db.prepare("select * from canvases where id = ? and removed = 0").get(id) as unknown as CanvasRow | undefined;
    if (!row) throw new NotFound(`There is no canvas ${id}.`);
    return toCanvas(row);
  };
  const tile = (id: number) => {
    const row = db.prepare("select * from tiles where id = ?").get(id) as unknown as TileRow | undefined;
    if (!row) throw new NotFound(`There is no tile ${id}.`);
    return toTile(row);
  };
  const placement = (id: number) => {
    const row = db.prepare("select * from placements where id = ?").get(id) as unknown as PlacementRow | undefined;
    if (!row) throw new NotFound(`There is no placement ${id}.`);
    return toPlacement(row);
  };
  const tileText = ({ task, ...rest }: Tile) => JSON.stringify(rest);
  const photos = wallStore(db, now);
  const wallOf = (given: WallIn, was?: Wall): Wall => {
    if ("upload" in given) return { own: photos.keep(given.upload) };
    if ("own" in given) {
      if (!was || !("own" in was) || was.own !== given.own) throw new Invalid(`"wall.own" is only the canvas's own photo as it has it: give a new one as "upload".`, { code: "wall invalid", detail: "wall.own" });
      return given;
    }
    return checkWall(given);
  };
  const placementsOn = (canvas: number) => (db.prepare("select * from placements where canvas = ? order by id").all(canvas) as unknown as PlacementRow[]).map(toPlacement);
  const layoutOf = (on: Placement[], form: Form) => new Map(on.map((p) => [p.id, p.places[form]]));
  const inOne = <T>(write: () => T): T => inStore(db, write);
  const writePlace = (id: number, form: Form, p: Place) => db.prepare("update placements set places = json_set(places, ?, json(?)) where id = ?").run(`$.${form}`, JSON.stringify(p), id);
  const tidied = (canvas: number, form: Form) => {
    const on = placementsOn(canvas);
    const next = tidy(form, [...layoutOf(on, form)]);
    if (!fits(next)) return undefined;
    for (const q of on) if (JSON.stringify(next.get(q.id)) !== JSON.stringify(q.places[form])) writePlace(q.id, form, next.get(q.id)!);
    return next;
  };
  const checkPlaces = (places: Places) => {
    for (const form of FORMS) {
      const wrong = wrongPlace(form, places[form]);
      if (wrong) throw new Invalid(`${wrong} (${form})`, { code: "tile invalid", detail: `${wrong} (${form})` });
    }
  };
  const plan = (canvases: number[], places?: Places, sizes?: Sizes) => {
    if (new Set(canvases).size !== canvases.length) throw new Plain("Name each canvas once.", "refused", { code: "canvas name twice" });
    if (places) checkPlaces(places);
    return canvases.map((canvas) => {
      get(canvas);
      const on = placementsOn(canvas);
      if (on.length >= MAX_PLACEMENTS) throw new Plain(`Canvas ${canvas} has ${MAX_PLACEMENTS} tiles already, the most a canvas may have.`, "refused", { code: "canvas full", max: MAX_PLACEMENTS });
      const layouts = Object.fromEntries(FORMS.map((form) => {
        const layout = layoutOf(on, form);
        if (places) {
          const next = resolve(form, layout, 0, places[form]);
          if (!fits(next)) throw new Plain(`Canvas ${canvas} has no room there in its ${form} layout: what is pushed down would pass its last row.`, "refused", { code: "canvas no room", form });
          return [form, next];
        }
        const size = sizes?.[form] ?? defaultSize(form);
        const wrong = wrongPlace(form, { x: 0, y: 0, ...size });
        if (wrong) throw new Invalid(`${wrong} (${form})`, { code: "tile invalid", detail: `${wrong} (${form})` });
        const spot = freeSpot(form, size.w, size.h, [...layout.values()]);
        if (!spot) throw new Plain(`Canvas ${canvas} has no free spot left in its ${form} layout.`, "refused", { code: "canvas no room", form });
        return [form, new Map([...layout, [0, spot]])];
      })) as Record<Form, Map<number, Place>>;
      return { canvas, on, layouts };
    });
  };
  const roomForATile = () => {
    const { n } = db.prepare("select count(*) as n from tiles").get() as { n: number };
    if (n >= MAX_TILES) throw new Plain(`There are ${MAX_TILES} tiles already, the most there may be, those in the Library on no canvas counted: throw one away in the Library first.`, "refused", { code: "tiles at most", max: MAX_TILES });
  };
  const canvasesOfTile = (id: number) => (db.prepare("select canvas from placements where tile = ?").all(id) as Array<{ canvas: number }>).map((r) => r.canvas);
  const leftLast = (tiles: number[]) => {
    const at = now();
    const thrownAway: number[] = [];
    for (const t of new Set(tiles)) {
      if (db.prepare("select 1 from placements where tile = ?").get(t)) continue;
      const { task, tile: given } = db.prepare("select task, tile from tiles where id = ?").get(t) as { task: string | null; tile: string };
      if (task === null && (JSON.parse(given) as { kind?: string }).kind === "text") {
        db.prepare("delete from tiles where id = ?").run(t);
        thrownAway.push(t);
      } else db.prepare("update tiles set left_at = ? where id = ?").run(at, t);
    }
    return thrownAway;
  };

  return {
    list: () => live().map(toCanvas),
    get,
    add(name, wall, text, purpose, options) {
      const count = live().length;
      if (count >= MAX_CANVASES) throw new Plain(`There are ${MAX_CANVASES} canvases already, the most there may be: remove one first.`, "refused", { code: "canvases at most", max: MAX_CANVASES });
      const { n } = db.prepare("select count(*) as n from tiles").get() as { n: number };
      const greets = options?.greeting !== false && n < MAX_TILES;
      const id = inOne(() => {
        const { id } = db.prepare("insert into canvases (name, wall, purpose, text_colour, position, changed_at) values (?, ?, ?, ?, ?, ?) returning id")
          .get(name, JSON.stringify(wallOf(wall)), purpose ?? null, text, count, now()) as { id: number };
        if (greets) {
          const { id: greeting } = db.prepare("insert into tiles (task, tile, origin, made_at) values (null, ?, null, ?) returning id").get(tileText(GREETING), now()) as { id: number };
          db.prepare("insert into placements (canvas, tile, look, places) values (?, ?, ?, ?)").run(id, greeting, GREETING_LOOK, JSON.stringify(GREETING_PLACES));
        }
        return id;
      });
      if (greets) shelve();
      changed();
      return get(id);
    },
    rename(id, name) {
      get(id);
      db.prepare("update canvases set name = ? where id = ?").run(name, id);
      touch([id]);
      return get(id);
    },
    move(id, position) {
      get(id);
      const others = live().map((r) => r.id).filter((other) => other !== id);
      others.splice(Math.min(position, others.length), 0, id);
      renumber(others);
      touch([id]);
      return get(id);
    },
    style(id, { wall, text }) {
      const was = get(id);
      inOne(() => {
        if (wall) db.prepare("update canvases set wall = ? where id = ?").run(JSON.stringify(wallOf(wall, was.wall)), id);
        if (text) db.prepare("update canvases set text_colour = ? where id = ?").run(text, id);
        photos.sweep();
        touch([id]);
      });
      return get(id);
    },
    photo: (id) => photos.get(id),
    remove(id) {
      get(id);
      const tiles = (db.prepare("select tile from placements where canvas = ?").all(id) as Array<{ tile: number }>).map((r) => r.tile);
      const thrownAway = inOne(() => {
        db.prepare("delete from placements where canvas = ?").run(id);
        const thrown = leftLast(tiles);
        db.prepare("update canvases set removed = 1 where id = ?").run(id);
        renumber(live().map((r) => r.id));
        photos.sweep();
        return thrown;
      });
      touch([id]);
      if (tiles.length) shelve();
      return { thrownAway };
    },

    tiles: () => (db.prepare("select * from tiles order by id").all() as unknown as TileRow[]).map(toTile),
    tile,
    tilesOf: (task) => (db.prepare("select * from tiles where task = ? order by id").all(task) as unknown as TileRow[]).map(toTile),
    addTile(given, origin = null) {
      roomForATile();
      const { id } = db.prepare("insert into tiles (task, tile, origin, made_at) values (?, ?, ?, ?) returning id")
        .get(given.task, tileText(given), origin === null ? null : JSON.stringify(origin), now()) as { id: number };
      shelve();
      return tile(id);
    },
    editTile(id, given, origin) {
      tile(id);
      db.prepare("update tiles set task = ?, tile = ? where id = ?").run(given.task, tileText(given), id);
      if (origin !== undefined) db.prepare("update tiles set origin = ? where id = ?").run(origin === null ? null : JSON.stringify(origin), id);
      touch(canvasesOfTile(id));
      shelve();
      return tile(id);
    },
    setOrigin(id, origin) {
      db.prepare("update tiles set origin = ? where id = ?").run(origin === null ? null : JSON.stringify(origin), id);
    },
    removeTile(id) {
      tile(id);
      const on = canvasesOfTile(id);
      db.prepare("delete from placements where tile = ?").run(id);
      db.prepare("delete from tiles where id = ?").run(id);
      touch(on);
      shelve();
      return on;
    },

    placements: placementsOn,
    placementsOf: (t) => (db.prepare("select * from placements where tile = ? order by id").all(t) as unknown as PlacementRow[]).map(toPlacement),
    placement,
    room(canvases, places, sizes) {
      plan(canvases, places, sizes);
      roomForATile();
    },
    addPlacements(t, canvases, look, places, sizes) {
      tile(t);
      for (const canvas of canvases) {
        if (db.prepare("select 1 from placements where canvas = ? and tile = ?").get(canvas, t)) throw new Plain(`Tile ${t} stands on canvas ${canvas} already.`, "refused", { code: "tile on canvas already" });
      }
      const planned = plan(canvases, places, sizes);
      const ids = inOne(() => planned.map(({ canvas, on, layouts }) => {
        const mine = Object.fromEntries(FORMS.map((form) => [form, layouts[form].get(0)]));
        const { id } = db.prepare("insert into placements (canvas, tile, look, places) values (?, ?, ?, ?) returning id").get(canvas, t, look, JSON.stringify(mine)) as { id: number };
        db.prepare("update tiles set left_at = null where id = ?").run(t);
        for (const p of on) for (const form of FORMS) {
          const now = layouts[form].get(p.id)!;
          if (JSON.stringify(now) !== JSON.stringify(p.places[form])) writePlace(p.id, form, now);
        }
        touch([canvas]);
        return id;
      }));
      shelve();
      return ids.map(placement);
    },
    arrange(id, form, p) {
      const { canvas, tile: t } = placement(id);
      tile(t);
      const wrong = wrongPlace(form, p);
      if (wrong) throw new Invalid(wrong, { code: "tile invalid", detail: wrong });
      const on = placementsOn(canvas);
      const next = resolve(form, layoutOf(on, form), id, { x: p.x, y: p.y, w: p.w, h: p.h });
      if (!fits(next)) throw new Plain(`Canvas ${canvas} has no room there in its ${form} layout: what is pushed down would pass its last row.`, "refused", { code: "canvas no room", form });
      inOne(() => {
        for (const q of on) if (JSON.stringify(next.get(q.id)) !== JSON.stringify(q.places[form])) writePlace(q.id, form, next.get(q.id)!);
        touch([canvas]);
      });
      return [...next].map(([at, place]) => ({ id: at, ...place })).sort((a, b) => a.id - b.id);
    },
    tidy(canvas, form) {
      get(canvas);
      const next = inOne(() => {
        const next = tidied(canvas, form);
        if (next) touch([canvas]);
        return next;
      });
      if (!next) throw new Plain(`Canvas ${canvas} has no room to tidy up in its ${form} layout.`, "refused", { code: "canvas no room", form });
      return [...next].map(([at, place]) => ({ id: at, ...place })).sort((a, b) => a.id - b.id);
    },
    restyle(id, look) {
      const { canvas } = placement(id);
      db.prepare("update placements set look = ? where id = ?").run(look, id);
      touch([canvas]);
      return placement(id);
    },
    takeAway(id) {
      const was = placement(id);
      const thrownAway = inOne(() => {
        db.prepare("delete from placements where id = ?").run(id);
        tidied(was.canvas, "narrow");
        return leftLast([was.tile]).length > 0;
      });
      touch([was.canvas]);
      shelve();
      return { ...was, thrownAway };
    },
    clear(canvas) {
      get(canvas);
      const was = placementsOn(canvas);
      const thrownAway = inOne(() => {
        db.prepare("delete from placements where canvas = ?").run(canvas);
        const thrown = leftLast(was.map((p) => p.tile));
        touch([canvas]);
        if (was.length) shelve();
        return thrown;
      });
      return { was, thrownAway };
    },
  };
}
