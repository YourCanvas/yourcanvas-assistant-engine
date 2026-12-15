// Codex writes `installation_id` at every start, so CODEX_HOME is a fresh folder per run with links into the read-only
// project folder. It refuses a model address that is not HTTPS, so the guest trusts the run's throw-away CA.
// `exec --json` has no event per model call and Codex has no turn limit, so a turn is counted from the items: the first
// item begins one, and so does every item after a tool call ended with none still running.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ownFolder, realNames, SESSION } from "./conversations.ts";
import { addTokens, oneLine, UNKNOWN_TOOL, type Driver, type StreamPart, type StreamReader, type Tokens } from "./driver.ts";
import { isText, record } from "./providers/values.ts";
import { instructions } from "./roles.ts";
import { codexSwitches, type Settings } from "./settings.ts";
import { claimsOf, tokenLike, YEAR } from "./sign-ins.ts";
import { guest } from "./starter.ts";

export interface CodexSignIn {
  auth_mode?: string;
  tokens: { id_token?: string; access_token: string; refresh_token: string; account_id: string };
  last_refresh?: string;
}

export interface CodexKey {
  auth_mode: "apikey";
  OPENAI_API_KEY: string;
}

const isKey = (signIn: object): signIn is CodexKey => isText((signIn as CodexKey).OPENAI_API_KEY);

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const AUTH_CLAIM = "https://api.openai.com/auth";

// Tokens valid for a year and refreshed just now, so Codex never refreshes; it reads the JWTs without checking their
// signature. The forwarder swaps the access token and the account id for the real ones.
function standIn(real: CodexSignIn | CodexKey, now: number): (CodexSignIn & { OPENAI_API_KEY: null }) | CodexKey {
  if (isKey(real)) return { auth_mode: "apikey", OPENAI_API_KEY: tokenLike(real.OPENAI_API_KEY) };
  const plan = record(claimsOf(real.tokens.id_token)[AUTH_CLAIM] ?? claimsOf(real.tokens.access_token)[AUTH_CLAIM])?.chatgpt_plan_type;
  const account = randomUUID();
  const user = `user-${randomBytes(12).toString("base64url")}`;
  const auth = { chatgpt_account_id: account, ...(isText(plan) ? { chatgpt_plan_type: plan } : {}), chatgpt_user_id: user, user_id: user };
  const iat = Math.floor(now / 1000);
  const exp = Math.floor((now + YEAR) / 1000);
  const jwt = (claims: object) => `${base64url({ alg: "none", typ: "JWT" })}.${base64url(claims)}.${randomBytes(32).toString("base64url")}`;
  const kind = /^[a-z]+_/.exec(real.tokens.refresh_token)?.[0] ?? "";
  return {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt({ iss: "https://auth.openai.com", aud: ["app_EMoamEEZ73f0CkXaXp7hrann"], sub: user, email: "agent@stand-in.invalid", email_verified: true, iat, exp, [AUTH_CLAIM]: auth }),
      access_token: jwt({ iss: "https://auth.openai.com", aud: ["https://api.openai.com/v1"], sub: user, iat, exp, [AUTH_CLAIM]: auth }),
      refresh_token: kind + randomBytes(48).toString("base64url"),
      account_id: account,
    },
    last_refresh: new Date(now).toISOString(),
  };
}

function setting(settings: Settings, at: string[]): unknown {
  for (const [key, value] of Object.entries(settings)) {
    const parts = key.split(".");
    if (parts.some((p, i) => i >= at.length || p !== at[i])) continue;
    let v: unknown = value;
    for (const p of at.slice(parts.length)) v = record(v)?.[p];
    if (v !== undefined) return v;
  }
  return undefined;
}

export const CODEX_HOME = `${guest.scratch}/codex`;
const CODEX_CA = `${guest.project}/ca.pem`;

const MODEL = guest.model.replace(/^http:/, "https:");

const SWITCHES = [
  'web_search="disabled"',
  "features.goals=false",
  "features.sleep_tool=false",
  "features.apps=false",
  "features.image_generation=false",
  'history.persistence="none"',
  "skills.bundled.enabled=false",
  `projects."${guest.project}".trust_level="trusted"`,
];

const ONE_QUESTION = ["features.shell_tool=false", "features.unified_exec=false", "features.view_image=false"];

/** What Codex still offers its model in one question: no switch takes these away. */
export const TOOLS_LEFT = [
  "collaboration.followup_task", "collaboration.interrupt_agent", "collaboration.list_agents", "collaboration.send_message", "collaboration.spawn_agent", "collaboration.wait_agent",
  "exec.apply_patch", "exec.clock__curr_time", "exec.list_mcp_resource_templates", "exec.list_mcp_resources", "exec.read_mcp_resource",
  "functions.exec", "functions.request_user_input", "functions.request_user_input_async", "functions.send_message_to_user_async", "functions.wait",
];

const ANSWERS = new Set(["agent_message", "reasoning"]);
const CALLS = new Set(["command_execution", "file_change", "mcp_tool_call", "web_search", "collab_tool_call"]);

const toml = (text: string) => JSON.stringify(text);

const ROLLOUTS = ["codex", "sessions"];

const OWN_TOOLS: Record<string, string> = { command_execution: "shell command", file_change: "file change", web_search: "web search", collab_tool_call: "subagent" };

export const codex: Driver = {
  name: "Codex",
  version: "0.171.0",
  signIn: {
    needs: "tokens with an access token, a refresh token and an account id, or auth_mode apikey with an OPENAI_API_KEY for another model address",
    keep(file) {
      if (file.auth_mode === "apikey" && isText(file.OPENAI_API_KEY)) return { auth_mode: "apikey", OPENAI_API_KEY: file.OPENAI_API_KEY };
      const t = record(file.tokens);
      if (!t || !isText(t.access_token) || !isText(t.refresh_token) || !isText(t.account_id)) return undefined;
      const id = isText(t.id_token) ? { id_token: t.id_token } : {};
      return {
        ...(isText(file.auth_mode) ? { auth_mode: file.auth_mode } : {}),
        tokens: { ...id, access_token: t.access_token, refresh_token: t.refresh_token, account_id: t.account_id },
        ...(isText(file.last_refresh) ? { last_refresh: file.last_refresh } : {}),
      };
    },
    provider: () => "openai",
    isKey,
    keyNeedsAddress: true,
    standIn: (real, now) => standIn(real as CodexSignIn | CodexKey, now),
    credential: (signIn) => (isKey(signIn) ? { authorization: `Bearer ${signIn.OPENAI_API_KEY}` }
      : { authorization: `Bearer ${(signIn as CodexSignIn).tokens.access_token}`, account: (signIn as CodexSignIn).tokens.account_id }),
  },
  settings: {
    form: "-c keys",
    model: ["openai_base_url"],
    shielding: [
      "features.*", "tools.*", "skills.*", "hooks.*",
      "mcp_servers.*",
      "web_search",
      "openai_base_url", "chatgpt_base_url", "model_provider", "model_providers.*",
      "memories.*", "history.*",
    ],
  },
  vendorTools(settings) {
    if (!settings) return [];
    const search = setting(settings, ["web_search"]);
    const allowed: string[] = [];
    if ((search !== undefined && search !== "disabled") || setting(settings, ["tools", "web_search"]) === true) allowed.push("web_search", "web_search_preview");
    if (setting(settings, ["features", "image_generation"]) === true) allowed.push("image_generation");
    return allowed;
  },
  // Efforts as codex-rs/protocol's ReasoningEffort names them; its models come from the vendor's list.
  models: { own: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"], known: [] },
  turns: "the engine's count",
  tls: true,
  toolsLeft: TOOLS_LEFT,
  session: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,

  prepare({ project, scratch, standIn, role, name, city, personInstructions, timeZone, otherZone, prompt, engines, authority, settings, conversation, model, effort }) {
    if (!authority) throw new Error("Codex needs the run's certificate authority");
    mkdirSync(path.join(project, "codex"), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(project, "codex", "auth.json"), JSON.stringify(standIn), { mode: 0o600 });
    const lines = [
      `cli_auth_credentials_store = "file"`,
      `forced_login_method = ${toml((standIn as { auth_mode?: string }).auth_mode === "apikey" ? "api" : "chatgpt")}`,
      `openai_base_url = ${toml(`${MODEL}/backend-api/codex`)}`,
      `chatgpt_base_url = ${toml(`${MODEL}/backend-api/`)}`,
      ...Object.entries(engines ?? {}).flatMap(([name, url]) => ["", `[mcp_servers.${name}]`, `url = ${toml(url)}`]),
    ];
    writeFileSync(path.join(project, "codex", "config.toml"), `${lines.join("\n")}\n`);
    writeFileSync(path.join(project, "ca.pem"), authority);
    if (role) writeFileSync(path.join(project, "AGENTS.md"), instructions(role, name, city, timeZone, personInstructions, otherZone));
    const home = path.join(scratch, path.relative(guest.scratch, CODEX_HOME));
    mkdirSync(home, { recursive: true, mode: 0o700 });
    for (const file of ["auth.json", "config.toml"]) symlinkSync(`${guest.project}/codex/${file}`, path.join(home, file));
    if (conversation) {
      ownFolder(scratch, SESSION, ...ROLLOUTS);
      symlinkSync(`${guest.scratch}/${[SESSION, ...ROLLOUTS].join("/")}`, path.join(home, "sessions"));
    }

    const command = [
      guest.codex, "exec", "--json", ...(conversation ? [] : ["--ephemeral"]), "--skip-git-repo-check",
      ...(engines ? ["--dangerously-bypass-approvals-and-sandbox"] : ["-s", "read-only"]),
      "-C", guest.project,
      // The person's settings after the generated ones: where they clash, Codex takes the last.
      ...[...SWITCHES, ...(engines ? [] : ONE_QUESTION), ...codexSwitches(settings ?? {}), ...(effort === undefined ? [] : [`model_reasoning_effort=${toml(effort)}`])].flatMap((s) => ["-c", s]),
      ...(model === undefined ? [] : ["-m", model]),
      ...(conversation?.resume ? ["resume", conversation.resume] : []),
      // The prompt on stdin: `-` in place of the prompt reads it there.
      "-",
    ];
    const env = {
      HOME: guest.home,
      PATH: `${path.dirname(guest.codex)}:/usr/bin:/bin`,
      CODEX_HOME,
      CODEX_CA_CERTIFICATE: CODEX_CA,
      HTTPS_PROXY: guest.proxy,
      HTTP_PROXY: guest.proxy,
      NO_PROXY: "127.0.0.1,localhost",
    };
    return { command, env, stdin: prompt };
  },

  kept(session, id) {
    // sessions/<year>/<month>/<day>/rollout-<time>-<id>.jsonl, each folder a real one.
    const suffix = `-${id}.jsonl`;
    return realNames(session, ...ROLLOUTS).some((y) => realNames(session, ...ROLLOUTS, y).some((m) => realNames(session, ...ROLLOUTS, y, m)
      .some((d) => realNames(session, ...ROLLOUTS, y, m, d).some((f) => f.startsWith("rollout-") && f.endsWith(suffix)))));
  },
  // An id it has no rollout for, or a rollout it cannot read, ends it with exit 1 and no model call.
  cannotResume: /^Error: thread\/resume: thread\/resume failed: /,

  reader(part?: (part: StreamPart) => void): StreamReader {
    let turns = 0;
    const running = new Set<string>();
    const told = new Set<string>();
    let answered = true;
    let answer: string | undefined;
    let session: string | undefined;
    let refusal: string | undefined;
    let tokens: Tokens | undefined;
    const item = (event: any, started: boolean) => {
      const { id, type } = event.item ?? {};
      if (!ANSWERS.has(type) && !CALLS.has(type)) return;
      const call = CALLS.has(type);
      if (part && call && !told.has(id)) {
        told.add(id);
        const { server, tool, arguments: args } = event.item;
        if (type === "mcp_tool_call") part({ kind: "tool call", server: String(server ?? ""), tool: String(tool ?? ""), arguments: args && typeof args === "object" ? args : {} });
        else part({ kind: "tool call", tool: OWN_TOOLS[type] ?? UNKNOWN_TOOL });
      }
      if (started || !call || !running.has(id)) {
        if (answered && running.size === 0) turns++;
        answered = false;
      }
      if (!call) return;
      if (started) running.add(id);
      else {
        running.delete(id);
        if (running.size === 0) answered = true;
      }
    };
    return {
      line(text) {
        let event: any;
        try {
          event = JSON.parse(text);
        } catch {
          return;
        }
        if (event?.type === "thread.started" && typeof event.thread_id === "string" && codex.session.test(event.thread_id)) session = event.thread_id;
        else if (event?.type === "item.started") item(event, true);
        // The thread's total so far; its input_tokens hold the cached ones too.
        else if (event?.type === "turn.completed" && event.usage && typeof event.usage === "object") tokens = { ...addTokens(undefined, [event.usage.input_tokens], [event.usage.output_tokens]), session: true };
        else if (event?.type === "turn.failed" && typeof event.error?.message === "string") {
          const said = vendorWords(event.error.message);
          if (said !== undefined) refusal = oneLine(said);
        }
        else if (event?.type === "item.completed") {
          item(event, false);
          if (event.item?.type === "agent_message" && typeof event.item.text === "string") {
            const text: string = event.item.text;
            answer = text;
            if (text.trim()) part?.({ kind: "text", text });
          }
        }
      },
      get turns() {
        return turns;
      },
      atLimit: false,
      get answer() {
        return answer;
      },
      get session() {
        return session;
      },
      // Its stream names no model.
      answeredBy: undefined,
      get refusal() {
        return refusal;
      },
      get tokens() {
        return tokens;
      },
    };
  },
};

function vendorWords(message: string): string | undefined {
  try {
    const answer = JSON.parse(message);
    const said = answer?.detail ?? answer?.error?.message;
    return typeof said === "string" ? said : undefined;
  } catch {
    return undefined;
  }
}
