import { Invalid } from "@yourcanvas/protocol/widget/errors";
import type { Assistant } from "./assistant.ts";
import type { Clock } from "./clock.ts";
import { DRIVERS, harnessName, providerIdOf, providerOf, type Harness } from "./driver.ts";
import type { ProviderId } from "./providers/provider.ts";
import type { Credential } from "./forwarder.ts";
import { inUse, type SettingsStore } from "./settings.ts";
import { refusedByGuard, type ModelAddressGuard } from "./model-address.ts";
import http from "node:http";
import https from "node:https";
import { isKey, type SignIns } from "./sign-ins.ts";

interface ModelEntry {
  model: string | null;
  label: string;
  efforts: string[];
  defaultEffort: string | null;
  newest: boolean;
}

interface ModelsOf {
  harness: Harness;
  from: "the vendor" | "the driver";
  note: string | null;
  models: ModelEntry[];
  binding: boolean;
}

const KEEP_MS = 3_600_000;
const TIMEOUT_MS = 15_000;

function signed(harness: Harness, signIn: object, credential: Credential): Record<string, string> {
  const provider = providerOf(harness, signIn);
  const keyHeader = provider.models?.keyHeader ?? provider.keyHeader;
  if (keyHeader === "authorization" && credential.authorization !== undefined) return { authorization: credential.authorization };
  if (keyHeader === "x-api-key" && credential.apiKey !== undefined) return { "x-api-key": credential.apiKey };
  const header = provider.accountHeader;
  return {
    ...(credential.authorization === undefined ? {} : { authorization: credential.authorization }),
    ...(credential.apiKey === undefined ? {} : { "x-api-key": credential.apiKey }),
    ...(credential.account !== undefined && header !== undefined ? { [header]: credential.account } : {}),
  };
}

export interface Models {
  list(harness: Harness): Promise<ModelsOf>;
  atHand(harness: Harness): ModelsOf | undefined;
  forget(harness: Harness): void;
}

export function models({ signIns, settings, vendors, clock, guard }: {
  signIns: SignIns;
  settings: SettingsStore;
  guard: ModelAddressGuard;
  vendors: Record<ProviderId, string>;
  clock: Clock;
}): Models {
  const kept = new Map<Harness, { at: number; list: ModelsOf }>();

  const own = (harness: Harness): ModelEntry[] => {
    const efforts = DRIVERS[harness].models.own;
    return efforts === null ? [] : [{ model: null, label: `${harnessName(harness)}'s own choice`, efforts: [...efforts], defaultEffort: null, newest: false }];
  };
  const knowsNone = (harness: Harness) => DRIVERS[harness].models.own === null && DRIVERS[harness].models.known.length === 0;
  const driverList = (harness: Harness, why: string, binding: boolean): ModelsOf => {
    const known = DRIVERS[harness].models.known;
    return {
      harness, from: "the driver", binding,
      note: knowsNone(harness) ? `${why}: type a model's own name.` : `${why}; these are the models the engine knows.`,
      models: [...own(harness), ...known.map((m) => ({ model: m.model, label: m.label, efforts: [...m.efforts], defaultEffort: m.defaultEffort ?? null, newest: m.newest === true }))],
    };
  };

  async function ask(harness: Harness): Promise<ModelsOf> {
    const driver = DRIVERS[harness];
    const { signIn, person } = inUse(harness, signIns, settings);
    if (!signIn) return driverList(harness, knowsNone(harness) ? `${driver.name} is not signed in, so there is no list of models` : `${driver.name} is not signed in`, false);
    const provider = providerOf(harness, signIn);
    const key = isKey(harness, signIn);
    const call = provider.models;
    const what = knowsNone(harness) ? `${provider.name}'s list of models` : "The vendor's list of models";
    const failed = (why: string): ModelsOf => call?.fallback
      ? { harness, from: "the driver", binding: false, note: call.fallback.note, models: call.fallback.models.map((m) => ({ model: m.model, label: m.label, efforts: [...(m.efforts ?? [])], defaultEffort: m.defaultEffort ?? null, newest: false })) }
      : driverList(harness, `${what} could not be read (${why})`, false);
    if (!call || !call.kinds.includes(key ? "key" : "subscription")) {
      return driverList(harness, "The vendor gives no list of models for this sign-in", true);
    }
    const atAddress = person?.model !== undefined && driver.signIn.atAddress !== undefined;
    const toAddress = (key && driver.signIn.keyNeedsAddress) || atAddress;
    const address = toAddress ? person?.model : vendors[providerIdOf(harness, signIn)];
    if (!address) return failed("its sign-in is a key, and its settings name no model address");
    const base = new URL(address);
    const below = toAddress ? call.path.slice(provider.modelRoot.length) : call.path;
    const url = new URL(`${base.origin}${base.pathname.replace(/\/$/, "")}${below}${call.query ? `?${call.query(driver.version)}` : ""}`);
    let status: number;
    let text: string;
    const headers = { accept: "application/json", ...call.headers, ...(call.public ? {} : signed(harness, signIn, driver.signIn.credential(signIn))) };
    try {
      const answer = toAddress ? await guardedGet(url, headers, guard) : await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if ("refused" in answer) return failed(answer.refused);
      status = answer.status;
      if (status === 401 && key && !toAddress) {
        const now = signIns.get(harness);
        if (now && !now.refused && now.renewed === signIn.renewed) signIns.replace(harness, { ...now, refused: new Date(clock.now()).toISOString() });
      }
      text = await answer.text();
    } catch {
      return failed("its address could not be reached");
    }
    if (status < 200 || status > 299) return failed(`its address answered HTTP ${status}`);
    let read: ReturnType<typeof call.read>;
    try {
      read = call.read(JSON.parse(text));
    } catch {
      read = undefined;
    }
    if (!read) return failed("its answer has no list of models");
    const list: ModelsOf = {
      harness, from: "the vendor", note: call.note ?? null, binding: true,
      models: [...own(harness), ...read.map((m) => ({ model: m.model, label: m.label, efforts: m.efforts ?? [...(driver.models.own ?? [])], defaultEffort: m.defaultEffort ?? null, newest: false }))],
    };
    kept.set(harness, { at: clock.now(), list });
    return list;
  }

  return {
    async list(harness) {
      const k = kept.get(harness);
      return k && clock.now() - k.at < KEEP_MS ? k.list : ask(harness);
    },
    atHand(harness) {
      const k = kept.get(harness);
      if (k && clock.now() - k.at < KEEP_MS) return k.list;
      const { signIn } = inUse(harness, signIns, settings);
      const call = signIn && providerOf(harness, signIn).models;
      if (!signIn || (call && call.kinds.includes(isKey(harness, signIn) ? "key" : "subscription"))) return undefined;
      return driverList(harness, "", true);
    },
    forget: (harness) => void kept.delete(harness),
  };
}

export function misfit(a: Assistant, list: ModelsOf): Invalid | undefined {
  if (a.typed) return undefined;
  const name = harnessName(a.harness);
  const entry = list.models.find((m) => m.model === (a.model ?? null));
  if (!entry && a.model === undefined) return undefined;
  if (!entry) return new Invalid(`${name} has no model ${JSON.stringify(a.model)} in its list: choose one from the list, or type it by hand.`, { code: "model not in list", harness: a.harness, model: a.model! });
  if (a.effort === undefined || entry.efforts.includes(a.effort)) return undefined;
  const takes = entry.efforts.length ? `takes the efforts ${entry.efforts.join(", ")}` : "takes no effort";
  return new Invalid(`${a.model === undefined ? `${name}'s own choice of model` : `The model ${JSON.stringify(a.model)} of ${name}`} ${takes}; not ${JSON.stringify(a.effort)}.`,
    { code: "effort misfit", harness: a.harness, model: a.model ?? null, effort: a.effort, efforts: entry.efforts });
}

function guardedGet(url: URL, headers: Record<string, string>, guard: ModelAddressGuard): Promise<{ status: number; text(): Promise<string> } | { refused: string }> {
  const words = guard.wrongWords(url);
  if (words !== undefined) return Promise.resolve({ refused: words });
  return new Promise((resolve, reject) => {
    const ask = (url.protocol === "https:" ? https : http).request(url, { method: "GET", headers, lookup: guard.lookup(url), timeout: TIMEOUT_MS }, (answer) => {
      const status = answer.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        answer.resume();
        return resolve({ refused: "it answered with a redirect, which the engine never follows" });
      }
      const chunks: Buffer[] = [];
      answer.on("data", (c: Buffer) => chunks.push(c));
      answer.on("error", reject);
      answer.on("end", () => resolve({ status, text: async () => Buffer.concat(chunks).toString("utf8") }));
    });
    ask.on("timeout", () => ask.destroy(new Error("timed out")));
    ask.on("error", (error) => {
      const why = refusedByGuard(error);
      if (why !== undefined) resolve({ refused: why });
      else reject(error);
    });
    ask.end();
  });
}
