import type { CodexSignIn } from "../codex.ts";
import { claimsOf } from "../sign-ins.ts";
import type { Provider } from "./provider.ts";
import { isText, record, seconds } from "./values.ts";

const RESPONSES = "/backend-api/codex/responses";
const WORKSPACE_CHECK = "/backend-api/wham/accounts/check";
const NEARLY_PERCENT = 90;
/** Codex refreshes a sign-in last refreshed this long ago, whatever its expiry (its TOKEN_REFRESH_INTERVAL). */
const REFRESH_EVERY_MS = 8 * 24 * 3600_000;
const AUTH_CLAIM = "https://api.openai.com/auth";

function usedUp(error: unknown): { backAt?: number } | undefined {
  const e = record(error);
  if (e?.type !== "usage_limit_reached") return undefined;
  const backAt = seconds(e.resets_at);
  return backAt === undefined ? {} : { backAt };
}

function usedPercents(value: unknown): number[] {
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, v]) => (key === "used_percent" && typeof v === "number" ? [v] : usedPercents(v)));
}

const nearlyUsed = (headers: Record<string, unknown>) =>
  Object.entries(headers).some(([name, value]) => /^x-[a-z0-9-]+-(primary|secondary)-used-percent$/.test(name.toLowerCase()) && Number(value) >= NEARLY_PERCENT);

const inputOf = (call: Record<string, unknown>) => [...(Array.isArray(call.input) ? call.input : []), ...(Array.isArray(record(call.response)?.input) ? (record(call.response)!.input as unknown[]) : [])];

export const openai: Provider = {
  name: "OpenAI",
  address: "https://chatgpt.com",
  subscription: true,
  // Also Codex's CODEX_REFRESH_TOKEN_URL_OVERRIDE's default.
  refreshAddress: "https://auth.openai.com/oauth/token",
  modelCalls: new Set([`POST ${RESPONSES}`, `POST ${RESPONSES}/compact`, "GET /backend-api/codex/models", `GET ${WORKSPACE_CHECK}`]),
  modelRoot: "/backend-api/codex",
  accountHeader: "chatgpt-account-id",
  accountCheck: WORKSPACE_CHECK,
  webSocket: {
    path: RESPONSES,
    limit(value) {
      const event = record(value);
      const status = event?.status ?? event?.status_code;
      return {
        ...(event?.type === "error" && status === 429 && usedUp(event.error) ? { reached: usedUp(event.error) } : {}),
        nearly: (record(event?.headers) !== undefined && nearlyUsed(record(event?.headers)!))
          || (event?.type === "codex.rate_limits" && usedPercents(event.rate_limits).some((p) => p >= NEARLY_PERCENT)),
      };
    },
  },
  refusal: (type, message) => ({ error: { type, message, code: null } }),
  limitRefusal: (backAt) => ({
    headers: {},
    body: { error: { type: "usage_limit_reached", message: "The engine waits for the limit to be back.", resets_at: Math.floor(backAt / 1000) } },
  }),
  limitReached: (_headers, body) => usedUp(record(body())?.error),
  nearlyUsed,
  effortSent: (call) => {
    const effort = record(call.reasoning)?.effort ?? record(record(call.response)?.reasoning)?.effort;
    return typeof effort === "string" ? effort : undefined;
  },
  // The list Codex itself asks for with a ChatGPT sign-in, in the shape of its source (codex-rs/protocol/src/
  // openai_models.rs, `ModelsResponse`); not documented by OpenAI as an API.
  models: {
    kinds: ["subscription"],
    path: "/backend-api/codex/models",
    query: (version) => `client_version=${encodeURIComponent(version)}`,
    headers: {},
    read(answer) {
      const models = record(answer)?.models;
      if (!Array.isArray(models) || !models.every((m) => isText(record(m)?.slug))) return undefined;
      return models.map((m) => record(m)!).filter((m) => m.visibility === undefined || m.visibility === "list").map((m) => ({
        model: m.slug as string,
        label: isText(m.display_name) ? m.display_name : (m.slug as string),
        ...(Array.isArray(m.supported_reasoning_levels) ? { efforts: m.supported_reasoning_levels.map((l) => record(l)?.effort).filter(isText) } : {}),
        ...(isText(m.default_reasoning_level) ? { defaultEffort: m.default_reasoning_level } : {}),
      }));
    },
  },
  tools: {
    own: new Set(["function", "custom", "local_shell"]),
    lists: (call) => [call.tools, record(call.response)?.tools, ...inputOf(call).filter((i) => record(i)?.type === "additional_tools").map((i) => record(i)!.tools)],
    nested: "namespace",
  },
  refresh: {
    timeoutMs: 45_000,
    refreshBy(s: CodexSignIn) {
      const exp = claimsOf(s.tokens.access_token).exp;
      const last = Date.parse(s.last_refresh ?? "");
      return Math.min(typeof exp === "number" ? exp * 1000 : 0, Number.isNaN(last) ? 0 : last + REFRESH_EVERY_MS);
    },
    refreshToken: (s: CodexSignIn) => s.tokens.refresh_token,
    request: (s: CodexSignIn) => ({ client_id: "app_EMoamEEZ73f0CkXaXp7hrann", grant_type: "refresh_token", refresh_token: s.tokens.refresh_token, scope: "openid profile email" }),
    renewed(s: CodexSignIn, a, now) {
      if (!isText(a.access_token)) return undefined;
      const account = (claimsOf(isText(a.id_token) ? a.id_token : undefined)[AUTH_CLAIM] as Record<string, unknown> | undefined)?.chatgpt_account_id;
      return {
        ...s,
        tokens: {
          ...s.tokens,
          ...(isText(a.id_token) ? { id_token: a.id_token } : {}),
          access_token: a.access_token,
          refresh_token: isText(a.refresh_token) ? a.refresh_token : s.tokens.refresh_token,
          account_id: isText(account) ? account : s.tokens.account_id,
        },
        last_refresh: new Date(now).toISOString(),
      };
    },
  },
};
