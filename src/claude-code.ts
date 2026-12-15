// Claude Code's stream-json has one `assistant` event per content block, several sharing a message id, so a turn is a
// new message id. An effort it does not take it ignores with a warning, so the engine refuses one before the run.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CLAUDE_CODE, claudeCodeBeside } from "./claude-code-release.ts";
import { ownFolder, realFile, SESSION } from "./conversations.ts";
import { addTokens, oneLine, UNKNOWN_TOOL, type Driver, type StreamPart, type StreamReader, type Tokens } from "./driver.ts";
import { isText, record } from "./providers/values.ts";
import { instructions } from "./roles.ts";
import { over } from "./settings.ts";
import { tokenLike, YEAR } from "./sign-ins.ts";
import { guest } from "./starter.ts";

export interface ClaudeSignIn {
  claudeAiOauth: { accessToken: string; refreshToken: string; expiresAt: number; scopes?: string[]; subscriptionType?: string; rateLimitTier?: string };
}

export interface ClaudeKey {
  primaryApiKey: string;
}

const isKey = (signIn: object): signIn is ClaudeKey => isText((signIn as ClaudeKey).primaryApiKey);

// An expiry a year away, so the harness never tries to refresh; the forwarder swaps the stand-in for the real one.
function standIn(real: ClaudeSignIn | ClaudeKey, now: number): ClaudeSignIn | ClaudeKey {
  if (isKey(real)) return { primaryApiKey: tokenLike(real.primaryApiKey) };
  const { scopes, subscriptionType, rateLimitTier } = real.claudeAiOauth;
  return {
    claudeAiOauth: {
      accessToken: tokenLike(real.claudeAiOauth.accessToken),
      refreshToken: tokenLike(real.claudeAiOauth.refreshToken),
      expiresAt: now + YEAR,
      ...(scopes ? { scopes } : {}),
      ...(subscriptionType ? { subscriptionType } : {}),
      ...(rateLimitTier ? { rateLimitTier } : {}),
    },
  };
}

const CLAUDE_CONFIG = `${guest.project}/config`;

export const CLAUDE_TOOLS = ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "Agent", "Skill"];

/** What the settings file switches off that no flag does. */
const SETTINGS = { autoMemoryEnabled: false, disableClaudeAiConnectors: true, enabledPlugins: { "plugin-authoring@builtin": false } };

const at = (file: string) => `${guest.project}/${file}`;

const TRANSCRIPTS = ["claude", "projects"];
const CWD = guest.project.replace(/[^A-Za-z0-9]/g, "-");

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export const claudeCode: Driver = {
  name: "Claude Code",
  version: CLAUDE_CODE.version,
  program: (image) => claudeCodeBeside(image),
  signIn: {
    needs: "claudeAiOauth with an access token, a refresh token and an expiry, or a primaryApiKey for another model address",
    keep(file) {
      const o = record(file.claudeAiOauth);
      if (!o && isText(file.primaryApiKey)) return { primaryApiKey: file.primaryApiKey };
      if (!o || !isText(o.accessToken) || !isText(o.refreshToken) || typeof o.expiresAt !== "number") return undefined;
      const scopes = Array.isArray(o.scopes) && o.scopes.every(isText) ? { scopes: o.scopes as string[] } : {};
      const subscription = isText(o.subscriptionType) ? { subscriptionType: o.subscriptionType } : {};
      const tier = isText(o.rateLimitTier) ? { rateLimitTier: o.rateLimitTier } : {};
      return { claudeAiOauth: { accessToken: o.accessToken, refreshToken: o.refreshToken, expiresAt: o.expiresAt, ...scopes, ...subscription, ...tier } };
    },
    provider: () => "anthropic",
    isKey,
    keyNeedsAddress: true,
    standIn: (real, now) => standIn(real as ClaudeSignIn | ClaudeKey, now),
    credential: (signIn) => (isKey(signIn) ? { apiKey: signIn.primaryApiKey } : { authorization: `Bearer ${(signIn as ClaudeSignIn).claudeAiOauth.accessToken}` }),
  },
  settings: {
    form: "settings file",
    model: ["env", "ANTHROPIC_BASE_URL"],
    shielding: [
      "permissions.*", "hooks.*", "disableAllHooks", "enabledPlugins.*", "extraKnownMarketplaces.*", "pluginConfigs.*",
      "env.CLAUDE_CODE_DISABLE_BUNDLED_SKILLS",
      "mcpServers.*", "enableAllProjectMcpServers", "enabledMcpjsonServers", "disabledMcpjsonServers", "allowedMcpServers",
      "deniedMcpServers", "disableClaudeAiConnectors", "env.ENABLE_CLAUDEAI_MCP_SERVERS",
      "env.ANTHROPIC_BASE_URL", "env.ANTHROPIC_BEDROCK_BASE_URL", "env.ANTHROPIC_VERTEX_BASE_URL", "env.ANTHROPIC_FOUNDRY_BASE_URL",
      "env.CLAUDE_CODE_USE_BEDROCK", "env.CLAUDE_CODE_USE_VERTEX", "env.CLAUDE_CODE_USE_FOUNDRY",
      "autoMemoryEnabled", "autoMemoryDirectory", "claudeMdExcludes", "cleanupPeriodDays", "env.CLAUDE_CODE_DISABLE_AUTO_MEMORY",
      "env.CLAUDE_CODE_DISABLE_CLAUDE_MDS", "env.CLAUDE_CODE_SKIP_PROMPT_HISTORY",
      "env.CLAUDE_CODE_DISABLE_CRON", "env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS",
    ],
    // It wins over the run's --effort.
    leftOut: ["env.CLAUDE_CODE_EFFORT_LEVEL"],
  },
  // No setting gives back its web search past the run's list of tools.
  vendorTools: () => [],
  efforts: EFFORTS,
  // Aliases from code.claude.com/docs/en/model-config: each the newest model of its line.
  models: {
    own: EFFORTS,
    known: [
      { model: "opus", label: "Opus", efforts: EFFORTS, newest: true },
      { model: "sonnet", label: "Sonnet", efforts: EFFORTS, newest: true },
      { model: "haiku", label: "Haiku", efforts: EFFORTS, newest: true },
    ],
  },
  turns: "its own switch",
  tls: false,
  toolsLeft: [],
  session: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,

  prepare({ project, scratch, standIn, role, name, city, personInstructions, timeZone, otherZone, prompt, turns, engines, settings, conversation, model, effort }) {
    mkdirSync(path.join(project, "config"), { recursive: true, mode: 0o700 });
    if (conversation) {
      ownFolder(scratch, SESSION, ...TRANSCRIPTS);
      symlinkSync(`${guest.scratch}/${[SESSION, ...TRANSCRIPTS].join("/")}`, path.join(project, "config", "projects"));
    }
    // A key for another model address goes in as ANTHROPIC_API_KEY (used as it is under -p); a subscription sign-in
    // in the config folder, as Claude Code keeps it.
    const key = (standIn as { primaryApiKey?: string }).primaryApiKey;
    if (key === undefined) writeFileSync(path.join(project, "config", ".credentials.json"), JSON.stringify(standIn), { mode: 0o600 });
    writeFileSync(path.join(project, "settings.json"), `${JSON.stringify(settings ? over(SETTINGS, settings) : SETTINGS, null, 2)}\n`);
    if (role) writeFileSync(path.join(project, "AGENTS.md"), instructions(role, name, city, timeZone, personInstructions, otherZone));
    if (engines) {
      const servers = Object.fromEntries(Object.entries(engines).map(([name, url]) => [name, { type: "http", url }]));
      writeFileSync(path.join(project, "mcp.json"), `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`);
    }
    const command = [
      guest.claude, "-p", "--output-format", "stream-json", "--verbose", ...(conversation ? ["--include-partial-messages"] : []),
      "--setting-sources", "", "--settings", at("settings.json"),
      "--strict-mcp-config", ...(engines ? ["--mcp-config", at("mcp.json")] : []),
      "--tools", engines ? CLAUDE_TOOLS.join(",") : "",
      ...(engines ? ["--dangerously-skip-permissions"] : []),
      ...(conversation ? (conversation.resume ? ["--resume", conversation.resume] : []) : ["--no-session-persistence"]),
      "--max-turns", String(turns),
      ...(role ? ["--append-system-prompt-file", at("AGENTS.md")] : []),
      "--add-dir", guest.scratch,
      ...(model === undefined ? [] : ["--model", model]),
      ...(effort === undefined ? [] : ["--effort", effort]),
    ];
    const env: Record<string, string> = {
      ...(key === undefined ? {} : { ANTHROPIC_API_KEY: key }),
      HOME: guest.home,
      PATH: `${path.dirname(guest.claude)}:/usr/local/bin:/usr/bin:/bin`,
      CLAUDE_CONFIG_DIR: CLAUDE_CONFIG,
      ANTHROPIC_BASE_URL: guest.model,
      HTTPS_PROXY: guest.proxy,
      HTTP_PROXY: guest.proxy,
      NO_PROXY: "127.0.0.1,localhost",
      // The settings file switches auto memory off too; a person's autoMemoryEnabled there must win over this.
      ...(settings?.autoMemoryEnabled === undefined ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } : {}),
      CLAUDE_CODE_DISABLE_CRON: "1",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
      CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
    };
    // The prompt on stdin: `-p` with no prompt argument reads it there.
    return { command, env, stdin: prompt };
  },

  kept: (session, id) => realFile(session, ...TRANSCRIPTS, CWD, `${id}.jsonl`),
  // An id it has no transcript for, or an empty transcript, ends it with exit 1 and no model call.
  cannotResume: /^No conversation found with session ID: /,

  reader(part?: (part: StreamPart) => void): StreamReader {
    const messages = new Set<string>();
    let anonymous = 0;
    let atLimit = false;
    let answer: string | undefined;
    let session: string | undefined;
    let answeredBy: string | undefined;
    let refusal: string | undefined;
    let writing: string | undefined;
    let tokens: Tokens | undefined;
    return {
      line(text) {
        let event: any;
        try {
          event = JSON.parse(text);
        } catch {
          return;
        }
        if (event?.type === "system" && event.subtype === "init" && typeof event.session_id === "string" && claudeCode.session.test(event.session_id)) {
          session = event.session_id;
        } else if (event?.type === "stream_event") {
          const e = event.event;
          if (!part || event.parent_tool_use_id) return;
          if (e?.type === "content_block_start") writing = e.content_block?.type === "text" ? "" : undefined;
          else if (e?.type === "content_block_delta" && e.delta?.type === "text_delta" && typeof e.delta.text === "string" && writing !== undefined) {
            writing += e.delta.text;
            if (writing.trim()) part({ kind: "writing", text: writing });
          }
        } else if (event?.type === "assistant") {
          if (!event.parent_tool_use_id) writing = undefined;
          const id = event.message?.id;
          if (typeof id === "string") messages.add(id);
          else anonymous++;
          // The model of the main agent's answer; "<synthetic>" is the harness's own message, not a model's.
          const model = event.message?.model;
          if (!event.parent_tool_use_id && typeof model === "string" && model !== "<synthetic>") answeredBy = model;
          // A subagent's own work (it has the tool call that started it) is not the answer.
          if (part && !event.parent_tool_use_id) for (const block of Array.isArray(event.message?.content) ? event.message.content : []) partOf(block, part);
        } else if (event?.type === "result") {
          atLimit = event.subtype === "error_max_turns";
          if (typeof event.result === "string") answer = event.result;
          const u = event.usage;
          if (u && typeof u === "object") tokens = addTokens(undefined, [u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens], [u.output_tokens]);
          // The vendor refused the call itself (a model or an effort it does not take): the harness says so in its result.
          if (event.is_error === true && [400, 404].includes(event.api_error_status) && typeof event.result === "string") refusal = oneLine(event.result);
        }
      },
      get turns() {
        return messages.size + anonymous;
      },
      get atLimit() {
        return atLimit;
      },
      get answer() {
        return answer;
      },
      get session() {
        return session;
      },
      get answeredBy() {
        return answeredBy;
      },
      get refusal() {
        return refusal;
      },
      get tokens() {
        return tokens;
      },
    };
  },
};

function partOf(block: any, part: (part: StreamPart) => void): void {
  if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) part({ kind: "text", text: block.text });
  if (block?.type !== "tool_use" || typeof block.name !== "string") return;
  const mcp = /^mcp__([^_].*?)__(.+)$/.exec(block.name);
  if (mcp) part({ kind: "tool call", server: mcp[1], tool: mcp[2], arguments: block.input && typeof block.input === "object" ? block.input : {} });
  else part({ kind: "tool call", tool: CLAUDE_TOOLS.includes(block.name) ? block.name : UNKNOWN_TOOL });
}
