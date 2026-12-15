// OpenCode's one baseURL for Go replaces every model's address and each API shape adds its own path: in the guest the
// shapes differ by path only. Which shape a model uses is known only from OpenCode's catalog inside the guest image.
// A plain `RateLimitError` is a short wait OpenCode retries itself, not a used-up limit; a refusal the engine makes at
// a limit is a 402, which OpenCode does not retry.
import type { Provider } from "./provider.ts";
import { openAiList } from "./openrouter.ts";
import { isText, record, seconds } from "./values.ts";

const ROOT = "/go";
const LIMIT = "The engine's limit of model calls for this run is reached.";
const CONSOLE = "https://opencode.ai/console";
/** An account whose console gave its token no lifetime (OpenCode then never refreshes it) is refreshed this often. */
const NO_LIFETIME_MS = 24 * 3600_000;

interface Account {
  access: string;
  refresh: string;
  expires: number;
  renewed?: string;
}

const modelsNamed = (call: Record<string, unknown>) => [call.model];

const limitReached: Provider["limitReached"] = (headers, body) => {
  if (record(record(body())?.error)?.type !== "SubscriptionUsageLimitError") return undefined;
  const after = seconds(headers["retry-after"]);
  return after === undefined ? {} : { backAt: Date.now() + after };
};

const shared = { name: "OpenCode Go", address: "https://opencode.ai", modelRoot: ROOT, limitReached, nearlyUsed: () => false, modelsNamed };

const openAiShape: Provider = {
  ...shared,
  modelCalls: new Set([`POST ${ROOT}/chat/completions`, `POST ${ROOT}/responses`]),
  vendorRoot: "/inference/go/openai/v1",
  keyHeader: "authorization",
  refusal: (type, message) => ({ error: { type, message, code: type } }),
  limitRefusal: () => ({ status: 402, headers: {}, body: { error: { type: "insufficient_quota", message: LIMIT, code: 402 } } }),
  effortSent: (call) => {
    const effort = call.reasoning_effort ?? record(call.reasoning)?.effort;
    return typeof effort === "string" ? effort : undefined;
  },
  tools: { own: new Set(["function", "custom"]), lists: (call) => [call.tools], fields: ["web_search_options"] },
};

const anthropicShape: Provider = {
  ...shared,
  modelCalls: new Set([`POST ${ROOT}/messages`]),
  vendorRoot: "/inference/go/anthropic/v1",
  keyHeader: "x-api-key",
  refusal: (type, message) => ({ type: "error", error: { type, message } }),
  limitRefusal: () => ({ status: 402, headers: {}, body: { type: "error", error: { type: "billing_error", message: LIMIT } } }),
  effortSent: (call) => {
    const effort = record(call.output_config)?.effort;
    return typeof effort === "string" ? effort : undefined;
  },
  tools: { own: new Set([undefined, "custom"]), lists: (call) => [call.tools], fields: ["mcp_servers"] },
};

export const go: Provider = {
  ...shared,
  subscription: true,
  refreshAddress: `${CONSOLE}/auth/device/token`,
  refresh: {
    timeoutMs: 45_000,
    refreshBy: (s: Account) => (s.expires > 0 ? s.expires : (Date.parse(s.renewed ?? "") || 0) + NO_LIFETIME_MS),
    refreshToken: (s: Account) => s.refresh,
    request: (s: Account) => ({ grant_type: "refresh_token", refresh_token: s.refresh, client_id: "opencode-cli" }),
    // OpenCode replaces both tokens; one the answer leaves out is kept, so a refresh token that outlives its use still works.
    renewed: (s: Account, a, now) => (isText(a.access_token)
      ? { ...s, access: a.access_token, refresh: isText(a.refresh_token) ? a.refresh_token : s.refresh, expires: typeof a.expires_in === "number" && a.expires_in > 0 ? now + a.expires_in * 1000 : 0 }
      : undefined),
  },
  modelCalls: new Set([...openAiShape.modelCalls, ...anthropicShape.modelCalls]),
  refusal: anthropicShape.refusal,
  limitRefusal: anthropicShape.limitRefusal,
  effortSent: () => undefined,
  tools: { own: new Set(), lists: () => [] },
  shapes: [openAiShape, anthropicShape],
  models: {
    kinds: ["key", "subscription"], path: "/inference/go/v1/models", headers: {}, keyHeader: "authorization", read: openAiList,
    note: "OpenCode Go's models that speak Google's API are in this list, but do not run yet: a run on one ends in a sentence.",
  },
  notPassed: [{
    path: new RegExp(`^${ROOT}/(models/|interactions(/|$))`),
    why: "this model of OpenCode Go speaks Google's API, which the engine does not pass on yet: choose another model for OpenCode in Settings",
  }],
};
