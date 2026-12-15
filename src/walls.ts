import { Worker } from "node:worker_threads";
import { decode, encode } from "jpeg-js";
import { Invalid } from "@yourcanvas/protocol/widget/errors";
import type { Store } from "./store.ts";

export const LONGEST = 1920;
export const MOST_BYTES = 400 * 1024;
const LEAST_SIDE = 320;
const MOST_SIDE = 2560;

export interface Photo {
  photo: Buffer;
  width: number;
  height: number;
}

export const wallInvalid = (detail: string) => new Invalid(`This photo cannot be a wall: ${detail}`, { code: "wall invalid", detail });
class Refused extends Error {}
const wrong = (detail: string) => new Refused(detail);

function scaled(rgba: Uint8Array, w: number, h: number, tw: number, th: number): Uint8Array {
  const out = new Uint8Array(tw * th * 4);
  for (let y = 0; y < th; y++) {
    const y0 = Math.floor((y * h) / th), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / th));
    for (let x = 0; x < tw; x++) {
      const x0 = Math.floor((x * w) / tw), x1 = Math.max(x0 + 1, Math.floor(((x + 1) * w) / tw));
      let r = 0, g = 0, b = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const i = (yy * w + xx) * 4;
          r += rgba[i]!;
          g += rgba[i + 1]!;
          b += rgba[i + 2]!;
        }
      }
      const n = (y1 - y0) * (x1 - x0), o = (y * tw + x) * 4;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
      out[o + 3] = 255;
    }
  }
  return out;
}

export function encodedAgain(base64: string): Photo {
  const given = Buffer.from(base64, "base64");
  if (given.length < 4 || given[0] !== 0xff || given[1] !== 0xd8 || given[2] !== 0xff) throw wrong("it is not a JPEG.");
  let image: { width: number; height: number; data: Uint8Array };
  try {
    image = decode(given, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 5, maxMemoryUsageInMB: 128 });
  } catch (error) {
    throw wrong(/memory|resolution/i.test(String(error)) ? "it is too large to decode." : "it does not decode as a JPEG.");
  }
  const { width, height } = image;
  if (Math.min(width, height) < LEAST_SIDE || Math.max(width, height) > MOST_SIDE) {
    throw wrong(`its sides are ${width} by ${height} pixels; each must be from ${LEAST_SIDE} to ${MOST_SIDE}.`);
  }
  for (const longest of [LONGEST, 1600, 1280]) {
    const k = Math.min(1, longest / Math.max(width, height));
    const w = Math.max(1, Math.round(width * k)), h = Math.max(1, Math.round(height * k));
    const data = k < 1 ? scaled(image.data, width, height, w, h) : image.data;
    for (const quality of [80, 70, 60]) {
      const photo = encode({ width: w, height: h, data }, quality).data;
      if (photo.length <= MOST_BYTES) return { photo, width: w, height: h };
    }
  }
  throw wrong(`it stays larger than ${MOST_BYTES} bytes.`);
}

export function wallPhoto(base64: string): Promise<Photo> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./wall-worker.ts", import.meta.url), { workerData: base64, resourceLimits: { maxOldGenerationSizeMb: 256 } });
    worker.once("message", (m: { photo?: Uint8Array; width?: number; height?: number; refused?: string; failed?: string }) => {
      if (m.refused !== undefined) reject(wallInvalid(m.refused));
      else if (m.failed !== undefined) reject(new Error(m.failed));
      else resolve({ photo: Buffer.from(m.photo!), width: m.width!, height: m.height! });
    });
    worker.once("error", (error) => reject(/memory/i.test(String(error)) ? wallInvalid("it is too large to decode.") : error));
    worker.once("exit", (code) => code !== 0 && reject(wallInvalid("it could not be decoded.")));
  });
}

export const isRefusal = (error: unknown): error is Error => error instanceof Refused;

export interface Walls {
  keep(photo: Photo): number;
  get(id: number): Photo | undefined;
  sweep(): void;
}

export function walls(db: Store, now: () => number): Walls {
  return {
    keep: ({ photo, width, height }) =>
      (db.prepare("insert into walls (photo, width, height, added_at) values (?, ?, ?, ?) returning id").get(photo, width, height, now()) as { id: number }).id,
    get(id) {
      const row = db.prepare("select photo, width, height from walls where id = ?").get(id) as { photo: Uint8Array; width: number; height: number } | undefined;
      return row && { photo: Buffer.from(row.photo), width: row.width, height: row.height };
    },
    sweep() {
      db.prepare("delete from walls where id not in (select json_extract(wall, '$.own') from canvases where removed = 0 and json_extract(wall, '$.own') is not null)").run();
    },
  };
}
