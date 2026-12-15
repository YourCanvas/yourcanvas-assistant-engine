import { randomBytes } from "node:crypto";
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { Invalid, Plain } from "@yourcanvas/protocol/widget/errors";
import { homePaths } from "./home.ts";
import { DRIVERS, harnessName, type Harness, type SignIn } from "./driver.ts";
import { modelAddressGuard, type ModelAddressGuard } from "./model-address.ts";

export type Settings = Record<string, unknown>;

export interface Laid {
  settings: Settings;
  shielding: string[];
  model?: string;
  leftOut: string[];
}

type Path = string[];

const declared = (harness: Harness) => DRIVERS[harness].settings;
const keyed = (harness: Harness) => declared(harness).form === "-c keys";

const CREDENTIAL = /(?:key|token|password|authorization|headers?|helper|authrefresh|credentialexport)$|secret|credential/i;
function signedAddress(value: string): boolean {
  try {
    const url = new URL(value);
    return url.username !== "" || url.password !== "";
  } catch {
    return false;
  }
}

const object = (v: unknown): v is Settings => v !== null && typeof v === "object" && !Array.isArray(v);
const hasNull = (v: unknown): boolean => v === null || (Array.isArray(v) ? v.some(hasNull) : object(v) && Object.values(v).some(hasNull));

const CODEX_KEY = /^(?:[A-Za-z0-9_-]+|"[^"\\]*")(?:\.(?:[A-Za-z0-9_-]+|"[^"\\]*"))*$/;
const codexKey = (key: string): Path => (key.match(/[A-Za-z0-9_-]+|"[^"\\]*"/g) ?? []).map((s) => s.replace(/^"(.*)"$/, "$1"));

function leaves(harness: Harness, settings: Settings): Array<{ path: Path; value: unknown }> {
  const out: Array<{ path: Path; value: unknown }> = [];
  const walk = (at: Path, value: unknown) => {
    const inner = Array.isArray(value) ? value.map((v, i) => [String(i), v] as const) : object(value) ? Object.entries(value) : [];
    if (inner.length > 0) for (const [k, v] of inner) walk([...at, k], v);
    else out.push({ path: at, value });
  };
  for (const [key, value] of Object.entries(settings)) walk(keyed(harness) ? codexKey(key) : [key], value);
  return out;
}

export const modelSetting = (harness: Harness) => named(declared(harness).model);

/** A setting on an entry, or a whole table above one (`features = {}` replaces every switch in it). */
const matches = (path: Path, entry: Path) => path.length > 0 && entry.every((s, i) => i >= path.length || s === "*" || s === path[i]);
const named = (path: Path) => path.join(".");

function shieldingOf(harness: Harness, settings: Settings): string[] {
  const entries = declared(harness).shielding.map((e) => e.split("."));
  const names = new Set<string>();
  for (const { path } of leaves(harness, settings)) {
    const entry = entries.find((e) => matches(path, e));
    if (entry) names.add(named(path.slice(0, entry.length)));
  }
  return [...names];
}

function withoutModel(harness: Harness, settings: Settings): { model?: unknown; rest: Settings } {
  const [first, second] = declared(harness).model;
  if (second === undefined) {
    const { [first]: model, ...rest } = settings;
    return { model, rest };
  }
  const inner = settings[first];
  if (!object(inner) || !(second in inner)) return { rest: settings };
  const { [second]: model, ...left } = inner;
  return { model, rest: { ...settings, [first]: left } };
}

const WORDS = modelAddressGuard({ own: [] });

function modelAddress(harness: Harness, value: unknown, guard: ModelAddressGuard = WORDS): string {
  const name = named(declared(harness).model);
  let url: URL | undefined;
  try {
    url = typeof value === "string" ? new URL(value) : undefined;
  } catch {
    url = undefined;
  }
  if (!url) throw new Plain(`The setting ${name} is no model address. It needs an address such as https://… or http://localhost:11434/v1.`);
  if (url.username || url.password || url.search || url.hash) throw new Plain(`The setting ${name} may hold no sign-in, query or fragment. Sign the harness in with sign-in take.`);
  const why = guard.wrongWords(url);
  if (why !== undefined) throw new Plain(`The setting ${name} is refused. ${why}`);
  return url.toString().replace(/\/$/, "");
}

function withoutLeftOut(harness: Harness, settings: Settings): { rest: Settings; leftOut: string[] } {
  const rest = structuredClone(settings);
  const leftOut: string[] = [];
  for (const name of declared(harness).leftOut ?? []) {
    const path = keyed(harness) ? [name] : name.split(".");
    const parent = path.slice(0, -1).reduce<unknown>((at, key) => (object(at) ? at[key] : undefined), rest);
    if (object(parent) && Object.hasOwn(parent, path.at(-1)!)) {
      delete parent[path.at(-1)!];
      leftOut.push(name);
    }
  }
  return { rest, leftOut };
}

export function laid(harness: Harness, settings: Settings): Laid {
  const { model, rest } = withoutModel(harness, settings);
  const { rest: kept, leftOut } = withoutLeftOut(harness, rest);
  return { settings: kept, shielding: shieldingOf(harness, settings), leftOut, ...(model === undefined ? {} : { model: modelAddress(harness, model) }) };
}

const invalid = (why: string) => new Invalid(why, { code: "settings invalid", detail: why });

function check(harness: Harness, settings: Settings, guard: ModelAddressGuard): void {
  const of = harnessName(harness);
  if (keyed(harness)) {
    for (const key of Object.keys(settings)) if (!CODEX_KEY.test(key)) throw invalid(`The settings have a setting that is no -c key of ${of}: ${JSON.stringify(key)}.`);
  }
  for (const { path, value } of leaves(harness, settings)) {
    const at = path.findIndex((segment) => CREDENTIAL.test(segment));
    const signed = at < 0 && typeof value === "string" && signedAddress(value);
    if (at >= 0 || signed) throw invalid(`The setting ${named(at >= 0 ? path.slice(0, at + 1) : path)} would give the agent VM a sign-in: sign ${of} in with sign-in take instead.`);
    if (keyed(harness) && hasNull(value)) throw invalid(`The setting ${named(path)} has no value ${of} can take: TOML has no null.`);
  }
  try {
    const { model } = withoutModel(harness, settings);
    if (model !== undefined) modelAddress(harness, model, guard);
  } catch (error) {
    throw error instanceof Plain ? invalid(error.message) : error;
  }
}

const MASKED = "(masked)";

export function masked(harness: Harness, settings: Settings): Settings {
  const mask = (names: Path, value: unknown): unknown => {
    if (names.some((n) => CREDENTIAL.test(n)) || (typeof value === "string" && signedAddress(value))) return MASKED;
    if (Array.isArray(value)) return value.map((v) => mask([], v));
    return object(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mask([k], v)])) : value;
  };
  return Object.fromEntries(Object.entries(settings).map(([key, value]) => [key, mask(keyed(harness) ? codexKey(key) : [key], value)]));
}

const noSettings = (harness: Harness) => `${harnessName(harness)} takes no advanced settings yet: its runs use the engine's own.`;

export interface SettingsStore {
  take(harness: Harness, given: unknown): Laid;
  get(harness: Harness): Settings | undefined;
}

export function settingsStore(home: string, guard: ModelAddressGuard = WORDS): SettingsStore {
  return {
    take(harness, given) {
      if (declared(harness).form === "none") throw invalid(noSettings(harness));
      if (!object(given)) throw invalid("Settings are one JSON object.");
      check(harness, given, guard);
      const target = homePaths(home).settings(harness);
      const next = `${target}.${randomBytes(6).toString("hex")}.new`;
      writeFileSync(next, `${JSON.stringify(given, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      chmodSync(next, 0o600);
      renameSync(next, target);
      return laid(harness, given);
    },
    get(harness) {
      let text: string;
      try {
        text = readFileSync(homePaths(home).settings(harness), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      try {
        return JSON.parse(text);
      } catch {
        throw new Plain(`the kept settings of ${harnessName(harness)} are not JSON; take them in again with settings take`, "refused", { code: "settings invalid", detail: "the kept settings are not JSON" });
      }
    },
  };
}

export function inUse(harness: Harness, signIns: { inUse(harness: Harness): SignIn | undefined }, settings: SettingsStore): { signIn?: SignIn; person?: Laid } {
  const given = settings.get(harness);
  const person = given && laid(harness, given);
  const at = person?.model !== undefined ? DRIVERS[harness].signIn.atAddress : undefined;
  return { signIn: at ?? signIns.inUse(harness), ...(person ? { person } : {}) };
}

export function over(generated: Settings, person: Settings): Settings {
  const out: Settings = { ...generated };
  for (const [key, value] of Object.entries(person)) out[key] = object(value) && object(out[key]) ? over(out[key] as Settings, value) : value;
  return out;
}

export function toml(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value).replace(/\u007f/g, "\\u007f");
  if (Array.isArray(value)) return `[${value.map(toml).join(", ")}]`;
  if (object(value)) return `{ ${Object.entries(value).map(([k, v]) => `${/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k)} = ${toml(v)}`).join(", ")} }`;
  return String(value);
}

export const codexSwitches = (settings: Settings): string[] => Object.entries(settings).map(([key, value]) => `${key}=${toml(value)}`);
