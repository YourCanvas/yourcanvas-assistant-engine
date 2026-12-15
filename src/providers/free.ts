// OpenCode signed out (its `packages/core/src/plugin/provider/opencode.ts`) enables the provider `opencode` with
// `apiKey: "public"`, only models without an input price on. A refusal the engine makes at a limit is a 402, which
// OpenCode does not retry.
import type { Provider, VendorModel } from "./provider.ts";
import { record } from "./values.ts";

const ROOT = "/free";
const CHAT = `${ROOT}/chat/completions`;
const LIMIT = "The engine's limit of model calls for this run is reached.";

const PREFERRED = ["big-pickle", "deepseek-v4.1-flash-free", "muse-spark-1.3-contributor-free"];

/** The key OpenCode's free tier takes: not a secret, the same for everyone. */
export const FREE_KEY = "public";

export const FREE_MODELS: readonly VendorModel[] = [
  ["big-pickle", "Big Pickle"],
  ["deepseek-v4.1-flash-free", "DeepSeek V4.1 Flash Free"],
  ["mimo-v2.6-flash-free", "MiMo-V2.6-Flash Free"],
  ["nemotron-3.5-lightning-free", "Nemotron 3.5 Lightning Free"],
  ["nemotron-3.5-super-vl-free", "Nemotron 3.5 Super VL Free"],
  ["tidepool-alpha-free", "Tidepool Alpha Free"],
  ["iceman-free", "Iceman Free"],
  ["beam-free", "Beam Free"],
  ["flint-40b-free", "Flint 40B Free"],
  ["hy4-flash-free", "Hy4 flash Free"],
].map(([model, label]) => ({ model: model!, label: label!, efforts: [] }));

const isFree = (m: Record<string, unknown>) => record(record(record(m.cost)?.text)?.input)?.price === 0;

export function freeList(answer: unknown): VendorModel[] | undefined {
  const data = record(answer)?.data;
  if (!Array.isArray(data) || !data.every((m) => typeof record(m)?.id === "string" && record(m)!.id !== "")) return undefined;
  const free = data.map((m) => record(m)!).filter((m) => (m.type ?? "chat") === "chat" && isFree(m)).map((m) => ({
    model: String(m.id), label: typeof m.name === "string" && m.name.trim() ? m.name : String(m.id), efforts: [],
  }));
  const rank = (m: VendorModel) => (PREFERRED.includes(m.model) ? PREFERRED.indexOf(m.model) : PREFERRED.length);
  return free.map((m, i) => ({ m, i })).sort((a, b) => rank(a.m) - rank(b.m) || a.i - b.i).map(({ m }) => m);
}

export const free: Provider = {
  name: "OpenCode's free models",
  address: "https://opencode.ai",
  modelCalls: new Set([`POST ${CHAT}`]),
  modelRoot: ROOT,
  vendorRoot: "/inference/openai/v1",
  keyHeader: "authorization",
  refusal: (type, message) => ({ error: { type, message, code: type } }),
  limitRefusal: () => ({ status: 402, headers: {}, body: { error: { type: "insufficient_quota", message: LIMIT, code: 402 } } }),
  limitReached: () => undefined,
  nearlyUsed: () => false,
  effortSent: (call) => {
    const effort = call.reasoning_effort ?? record(call.reasoning)?.effort;
    return typeof effort === "string" ? effort : undefined;
  },
  models: {
    kinds: ["key"], path: "/inference/v1/models", headers: {}, public: true, read: freeList,
    fallback: { models: FREE_MODELS, note: "OpenCode's list of free models could not be read. These are the free models it had on 7 December 2026." },
  },
  modelsNamed: (call) => [call.model],
  tools: { own: new Set(["function"]), lists: (call) => [call.tools], fields: ["web_search_options"] },
};
