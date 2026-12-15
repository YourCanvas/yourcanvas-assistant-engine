import type { Provider, VendorModel } from "./provider.ts";
import { record } from "./values.ts";

const ROOT = "/own";
const LIMIT = "The engine's limit of model calls for this run is reached.";

function ownList(answer: unknown): VendorModel[] | undefined {
  const data = record(answer)?.data;
  if (!Array.isArray(data) || !data.every((m) => typeof record(m)?.id === "string" && record(m)!.id !== "")) return undefined;
  return data.map((m) => record(m)!).map((m) => ({ model: String(m.id), label: typeof m.name === "string" && m.name.trim() ? m.name : String(m.id), efforts: [] }));
}

export const own: Provider = {
  name: "your model address",
  address: "https://own.invalid",
  modelCalls: new Set([`POST ${ROOT}/chat/completions`]),
  modelRoot: ROOT,
  keyHeader: "authorization",
  refusal: (type, message) => ({ error: { type, message, code: type } }),
  limitRefusal: () => ({ status: 402, headers: {}, body: { error: { type: "insufficient_quota", message: LIMIT, code: 402 } } }),
  limitReached: () => undefined,
  nearlyUsed: () => false,
  effortSent: (call) => {
    const effort = call.reasoning_effort ?? record(call.reasoning)?.effort;
    return typeof effort === "string" ? effort : undefined;
  },
  models: { kinds: ["key"], path: `${ROOT}/models`, headers: {}, read: ownList },
  modelsNamed: (call) => [call.model],
  tools: { own: new Set(["function"]), lists: (call) => [call.tools], fields: ["web_search_options"] },
};
