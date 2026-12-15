import type { ClaudeSignIn } from "../claude-code.ts";
import type { Provider } from "./provider.ts";
import { isText, record, seconds } from "./values.ts";

export const anthropic: Provider = {
  name: "Anthropic",
  address: "https://api.anthropic.com",
  subscription: true,
  refreshAddress: "https://platform.claude.com/v1/oauth/token",
  modelCalls: new Set(["POST /v1/messages", "POST /v1/messages/count_tokens"]),
  notCounted: new Set(["POST /v1/messages/count_tokens"]),
  modelRoot: "",
  refusal: (type, message) => ({ type: "error", error: { type, message } }),
  limitRefusal: (backAt) => ({
    // Claude Code retries a 429 that carries neither the window nor the overage status.
    headers: {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-reset": String(Math.floor(backAt / 1000)),
      "anthropic-ratelimit-unified-overage-status": "rejected",
    },
    body: { type: "error", error: { type: "rate_limit_error", message: "The engine waits for the limit to be back." } },
  }),
  limitReached: (headers) => (headers["anthropic-ratelimit-unified-status"] === "rejected" ? withTime(seconds(headers["anthropic-ratelimit-unified-reset"])) : undefined),
  nearlyUsed: (headers) => headers["anthropic-ratelimit-unified-status"] === "allowed_warning",
  effortSent: (call) => {
    const effort = record(call.output_config)?.effort;
    return typeof effort === "string" ? effort : undefined;
  },
  // `GET /v1/models` (platform.claude.com/docs/en/api/models-list): documented for a key; not for a subscription's
  // sign-in, which gets Claude Code's own aliases instead.
  models: {
    kinds: ["key"],
    path: "/v1/models",
    query: () => "limit=1000",
    headers: { "anthropic-version": "2023-06-01" },
    read(answer) {
      const data = record(answer)?.data;
      if (!Array.isArray(data) || !data.every((m) => isText(record(m)?.id))) return undefined;
      return data.map((m) => record(m)!).filter((m) => m.lifecycle !== "retired").map((m) => {
        const effort = record(record(m.capabilities)?.effort);
        return {
          model: m.id as string,
          label: isText(m.display_name) ? m.display_name : (m.id as string),
          ...(effort ? { efforts: effort.supported === true ? LEVELS.filter((l) => record(effort[l])?.supported === true) : [] } : {}),
        };
      });
    },
  },
  tools: {
    own: new Set([undefined, "custom"]),
    lists: (call) => [call.tools, record(call.response)?.tools],
    fields: ["mcp_servers"],
  },
  refresh: {
    timeoutMs: 30_000,
    refreshBy: (s: ClaudeSignIn) => s.claudeAiOauth.expiresAt,
    refreshToken: (s: ClaudeSignIn) => s.claudeAiOauth.refreshToken,
    request: (s: ClaudeSignIn) => ({
      grant_type: "refresh_token",
      refresh_token: s.claudeAiOauth.refreshToken,
      client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
      ...(s.claudeAiOauth.scopes ? { scope: s.claudeAiOauth.scopes.join(" ") } : {}),
    }),
    renewed(s: ClaudeSignIn, a, now) {
      if (!isText(a.access_token) || typeof a.expires_in !== "number") return undefined;
      return {
        claudeAiOauth: {
          ...s.claudeAiOauth,
          accessToken: a.access_token,
          refreshToken: isText(a.refresh_token) ? a.refresh_token : s.claudeAiOauth.refreshToken,
          expiresAt: now + a.expires_in * 1000,
          ...(isText(a.scope) ? { scopes: a.scope.split(" ") } : {}),
        },
      };
    },
  },
};

const LEVELS = ["low", "medium", "high", "xhigh", "max"];

const withTime = (backAt: number | undefined) => (backAt === undefined ? {} : { backAt });
