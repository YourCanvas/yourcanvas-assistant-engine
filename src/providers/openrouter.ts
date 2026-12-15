// A refusal the engine makes itself at a limit is a 402: OpenCode ends at once on a 402 and retries a 429 for about
// 90 seconds. A model's variant after a colon is the vendor's own tool (`:online` is its web search), but for `:free`.
import type { Provider, VendorModel } from "./provider.ts";
import { record } from "./values.ts";

export const FREE_ID = /^[^:/]+\/[^:]+:free$/;

export function openAiList(answer: unknown): VendorModel[] | undefined {
  const data = record(answer)?.data;
  if (!Array.isArray(data) || !data.every((m) => typeof record(m)?.id === "string" && record(m)!.id !== "")) return undefined;
  return data.map((m) => record(m)!).filter((m) => !String(m.id).includes(":") || FREE_ID.test(String(m.id))).map((m) => ({
    model: String(m.id), label: typeof m.name === "string" && m.name.trim() ? m.name : String(m.id), efforts: [],
  }));
}

const ROOT = "/api/v1";
const CHAT = `${ROOT}/chat/completions`;

export const openrouter: Provider = {
  name: "OpenRouter",
  address: "https://openrouter.ai",
  modelCalls: new Set([`POST ${CHAT}`]),
  modelRoot: ROOT,
  keyHeader: "authorization",
  refusal: (type, message) => ({ error: { code: type, message } }),
  limitRefusal: () => ({
    status: 402,
    headers: {},
    body: { error: { code: 402, message: "The engine's limit of model calls for this run is reached." } },
  }),
  limitReached: () => undefined,
  nearlyUsed: () => false,
  effortSent: (call) => {
    const effort = record(call.reasoning)?.effort;
    return typeof effort === "string" ? effort : undefined;
  },
  models: { kinds: ["key"], path: `${ROOT}/models`, headers: {}, read: openAiList },
  modelsNamed: (call) => [call.model, ...(Array.isArray(call.models) ? call.models : call.models === undefined ? [] : [call.models])],
  tools: {
    own: new Set(["function"]),
    lists: (call) => [call.tools],
    fields: ["plugins", "web_search_options"],
  },
};
