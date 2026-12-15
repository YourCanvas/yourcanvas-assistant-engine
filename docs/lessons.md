# Measurements the code comments cite

The record of what was measured or read for the drivers, by section title as code comments cite it. Unless a section
says otherwise: the pinned harness, unmodified, in the real agent VM, against the stand-in vendor; never a real vendor
or a real sign-in.

## Claude Code in the agent VM (22 November 2026)

Claude Code 2.1.329 (`agentvm/claude-code.json`).

- **A read-only config folder works** (`CLAUDE_CONFIG_DIR`): it silently skips `.claude.json`, `backups/`,
  `plugins/store/` and `sessions/`. It still writes outside it, on the guest's disk: `~/.cache/claude-cli-nodejs/`,
  `~/.local/state/claude/locks`, `/tmp/claude-<uid>/`. libkrun enforces a read-only share on the host side: root in the
  guest cannot write it, even after a remount.
- **Plain HTTP to the forwarder** (`ANTHROPIC_BASE_URL`) works; Anthropic accepted a subscription sign-in that
  arrived that way. With a subscription-kind `.credentials.json` it puts the stand-in in `Authorization: Bearer`.
- **One address bypasses `ANTHROPIC_BASE_URL`:** `GET https://api.anthropic.com/api/oauth/profile`, once per run, even
  with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`; no switch stops it. The filter refuses it; the run is unaffected.
- **`--tools` holds**, subagents included: the listed built-ins, the engines' tools and `DeferredToolPlaceholder`
  (runs nothing). `Skill` in the list offers the bundled skills and the built-in `plugin-authoring` unless
  `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1` and `enabledPlugins: {"plugin-authoring@builtin": false}`. With
  `--setting-sources ""` a read-only `--plugin-dir` skill and a `--settings` hook still load.
  `--append-system-prompt-file` with `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` gives the role's AGENTS.md and no CLAUDE.md.
- **A plan-limit 429 is not retried** when it carries `anthropic-ratelimit-unified-status: rejected`: one call, exit 1,
  a `rate_limit_event` whose `resetsAt` equals the `-reset` header. The result's text gives the time in the guest's
  zone, so read `resetsAt`. A 429 with `retry-after` only is retried (default 10 times).
- **MCP:** it sends `server/discover` before `initialize` (gets a 400, then starts normally) and never `DELETE`s its
  session, so the engine ends the token's session itself. It sends no `Authorization` header of its own.
- **On macOS a sign-in goes to the Keychain**, even with its own config folder; on Linux it is one file.

## Codex in the agent VM (22 November 2026)

Codex 0.171.0 (`agentvm/image/Dockerfile`).

- **`CODEX_HOME` cannot be read-only:** every start opens `installation_id` read-write with create, which fails on a
  read-only mount even when the file exists (exit 1 before any model call). Measured to work: a writable `CODEX_HOME`
  in the scratch folder whose `auth.json` and `config.toml` link into the read-only project folder, no warning.
  `--ephemeral` keeps no session or history but still writes `installation_id`, `models_cache.json` and SQLite files
  there; none held the sign-in.
- **It refuses a model address that is not HTTPS:** before a turn it checks the workspace, and no setting turns that
  off. Its rustls takes a per-run authority given by `CODEX_CA_CERTIFICATE`. MCP servers may stay plain HTTP.
- **What the forwarder must do for it:** serve both addresses (`openai_base_url`, `chatgpt_base_url`), swap two
  headers (the access token and the account id), answer the workspace check
  (`GET /backend-api/wham/accounts/check`) with the stand-in account id (Codex looks for its own id there) and
  `"NO_CONSTRAINT"` routing, pass the WebSocket through (on a 426 it falls back to SSE), and accept zstd bodies.
- **The stand-in only has to look real:** Codex reads the JWTs without checking their signature, and reads the expiry
  to decide on a refresh. With an expired stand-in it tried the sign-in address 21 times (refused); the run completed.
- **Its tools:** one `exec` (code mode) nesting the rest, the MCP tools found only through `ALL_TOOLS`; the `--json`
  stream still shows each call as its own item. It turns a tool's schema into a TypeScript declaration. It ends its
  MCP session with `DELETE /mcp`. `skills.bundled.enabled=false` removes the bundled skills list.
- **One question offers the tools in `TOOLS_LEFT`** (`src/codex.ts`, checked by
  `test/heavy/one-question.heavy.ts`). `features.shell_tool=false`, `features.unified_exec=false` and
  `features.view_image=false` take away `exec_command`, `write_stdin` and `view_image`; no switch takes away the rest:
  `features.multi_agent=false`, `features.multi_agent_v2=false` and `agents.max_depth=0` change nothing,
  `agents.max_threads=0` is refused at start.
- **It asks the filter for `ab.chatgpt.com:443` only** (metrics; refused, no effect). `--json` has no item for
  `wait_agent`, so the stream's turns undercount model calls.

## Model and effort (24 November 2026)

Claude Code 2.1.329 and Codex 0.171.0; kept as `test/heavy/model-and-effort.heavy.ts`.

- **Claude Code:** model by `--model <name or alias>`, effort by `--effort`; it takes low, medium, high, xhigh and
  max. `CLAUDE_CODE_EFFORT_LEVEL` wins over `--effort`. An unknown effort is ignored with a warning on stderr and the run
  goes on at its default (exit 0). A model the vendor refuses: asked twice, then an error `result`
  (`api_error_status` 404), exit 1. The vendor gets `model` (an alias resolved, `sonnet` as `claude-sonnet-5-5`) and
  `output_config.effort` with `thinking: {"type":"adaptive"}`. The stream names the model (`system`/`init`, each
  `assistant` event's `message.model`, the result's `modelUsage`).
- **Claude Code lowers an effort a model does not take, silently:** `--model claude-opus-4-6 --effort xhigh` reached
  the vendor as `high`. For a model it does not know it sends the effort as given; its own default effort there is high.
- **Codex:** model by `-m`, effort by `-c model_reasoning_effort="<level>"`. It passes any effort on unchecked
  (`turbo` reached the vendor): the vendor decides. A refused model: the vendor's 400 as `turn.failed`, exit 1. The
  vendor gets `model` and `reasoning.effort`. Its stream does not name the model.
- **Resumed with another model and effort**, both take them (Codex with a warning item; `-m` and `-c` before
  `resume`). Resumed with neither, Claude Code keeps the session's model, Codex takes its configured default.
- **Neither falls back to another model** when one is refused (`--fallback-model` is never given).

## OpenCode in the agent VM (24 November 2026)

OpenCode 2.4.1, from the release archive checked against a SHA-256 pinned in `agentvm/image/Dockerfile` (not npm,
whose package is a wrapper with a `postinstall` and no licence text). Kept as
`test/heavy/opencode-in-the-agent-vm.heavy.ts`, driven by `test/support/opencode-vm.ts`.

- **The smallest OpenAI-style address it needs:** OpenRouter's package calls `POST /api/v1/chat/completions`, streamed
  with `stream_options` and `usage`, the key as `Authorization: Bearer`; it asks for no model list. Each call carries
  the session id in five headers (`x-opencode-session`, `x-opencode-session-id`, `x-session-affinity`, `x-session-id`,
  `x-opencode-project`). Plain HTTP to the forwarder works.
- **What it asks of the network, and what silences it:** `models.opencode.ai` (its catalog): gone with
  `OPENCODE_DISABLE_MODELS_FETCH=1`, which uses the catalog built in. `opencode.ai` (the Console, polled) whenever
  `OPENCODE_API_KEY` is set: gone with the key in a provider's `settings.apiKey` instead. `opencode.ai` for its free
  models when no model with a key is chosen: gone with `OPENCODE_DISABLE_FREE_MODELS=1`, which also removes the free
  models from its catalog. Since 7 December 2026 a run leaves that switch off, so its free models run (a run always
  names its model and the guest reaches only the forwarder; src/providers/free.ts). `github.com` when grep or glob
  runs without `rg` on the PATH (it downloads ripgrep, the filter refuses, both tools fail): gone with Debian's
  `ripgrep` in the image. No update check in `run`.
- **Folders:** config may be read-only (`XDG_CONFIG_HOME`, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT`); data, state
  and cache must be writable, or the run ends at its start with `EROFS`, exit 1. A key from the environment is not
  written anywhere. The guest needs glibc and a writable `/tmp`; no Node, no git.
- **The JSON lines:** each has `type`, `timestamp`, `sessionID`. A model call is `step_start`, then `text` or a
  `tool_use` per call, then `step_finish` with `reason`, `tokens` and `cost` (OpenCode's own estimate from its catalog,
  not the provider's). `retry` and `error` lines. A subagent's model calls have no lines.
- **Its step limit** (`agents.build.steps`): the last call still lists the tools with `tool_choice: "none"`; a tool
  call there errs, the run ends exit 0, and nothing says the limit was reached.
- **Exit codes:** 0 for a completed run, a step limit, a question it could not ask. 1 for an `error` line (401 and 402
  not retried; 429 retried ten times over 85 to 90 s), an unwritable folder, or an input request it cannot answer.
- **Models:** an unknown `--model` ends the run before any call (`provider.no-route`). An unknown model in the
  settings is replaced by another, silently; a model declared under `providers.<p>.models` is taken as given. A title
  costs a second call to another model unless `agents.title.disabled`. `policies` denying `provider.use` for `*` and
  allowing one provider hold.
- **Tools:** under a permissions list that denies everything only `skill` is left; no rule takes it away. With Code
  Mode on, an MCP server's tools are reachable only inside `execute`; `codemode: false` lists them as `<server>_<tool>`.
- **An MCP server that refuses the session leaves the run without its tools**, silently, exit 0.

## OpenCode's driver, measured (25 November 2026)

OpenCode 2.4.1; kept as `test/heavy/opencode-driver.heavy.ts`.

- **A variant the declared model lacks ends the run before any call** ("Variant unavailable", exit 1). Declared with
  `capabilities.reasoning.effort` the model has exactly those; so the driver declares it with the one effort asked.
- **A compaction makes model calls with no `step_start`**, so counting lines is not counting calls.
- **A permission rule names a permission, not a tool:** allowing `edit` also offers `opencode_worktree_remove`, and
  denying `opencode_*` after it does not remove it. It reaches nothing outside the VM.
- **The shell has the stand-in key** in its environment and can reach the forwarder, which still holds such calls to
  the run's most.
- `XDG_CONFIG_HOME` inside the read-only project folder fails (`mkdir`), so all four XDG folders are fresh in the
  scratch folder and the settings come by `OPENCODE_CONFIG`.

## OpenCode's tools on a slow host (6 December 2026)

OpenCode 2.4.1, read in its source and reproduced on the Mac after a Pi 4 run offered its model `skill` only.

- **Two seconds, fixed:** a model call waits at most two seconds for an MCP server still connecting
  (`STARTUP_GRACE_MS`, `packages/core/src/mcp/index.ts`); no setting changes it. Past it the call goes without that
  server's tools, silently, exit 0.
- **A 503 with `retry-after: 1` makes it call again**, after its own pause, with the context and tools read afresh. So
  the forwarder holds each call without the engines' tools that way, and ends the run after `TOOLS_LATE_MOST`.
- **Not a compaction's call:** it is resent with the tools it was loaded with, so holding it never brings them. The
  forwarder lets a call through whose last message begins as a compaction prompt ("You MUST summarize the
  conversation above …", "Update the existing checkpoint …", "The previous response did not fill in …").

## OpenCode Go (25 November 2026)

OpenCode 2.4.1 on Go's paths, through the engine; kept as `test/heavy/opencode-go.heavy.ts`. Nothing was sent to Go.

- **One host, a path per API shape**, base `https://opencode.ai/inference/go`: `/openai/v1` (chat completions and
  responses), `/anthropic/v1/messages`, `/google/v1beta`. `settings.baseURL` replaces every model's address; each
  package adds its own path.
- **OpenCode takes a model's shape from its built-in catalog:** `kimi-k3` chat completions, `gpt-6-luna` responses,
  `minimax-m3` messages, `gemini-4-argon` Google (which the forwarder refuses).
- **The key, by shape:** `Authorization: Bearer` on chat completions and responses, `x-api-key` on messages. Go's
  documentation shows a bearer only.
- **The effort, by shape:** `reasoning_effort`; `reasoning: { effort }`; `output_config: { effort }` with adaptive
  thinking.
- **On responses it adds one `{ "type": "custom" }` tool** besides its function tools.
- **Go wants `x-opencode-session`**; OpenCode sends it on every call and the forwarder passes it on.
- **A 403 reads as a refused key:** OpenCode reports any 403 as `provider.auth`, so Go's 403 for a key without a
  subscription reads the same.
- **`OPENCODE_API_KEY` must stay out of the VM:** it also wakes the Console's poll, whose host the settings cannot move.

## OpenCode's free models (7 December 2026)

Read in OpenCode 2.4.1's source and its Console documentation, not measured; nothing was sent to OpenCode.

- **Signed out, OpenCode runs its provider `opencode` with the key `public`** (`packages/core/src/plugin/provider/opencode.ts`)
  and keeps only the models without an input price; it puts `big-pickle`, `deepseek-v4.1-flash-free` and
  `muse-spark-1.3-contributor-free` first (`packages/core/src/model.ts`).
- **Every free chat model is on OpenAI's chat completions**, `https://opencode.ai/inference/openai/v1/chat/completions`
  (`@ai-sdk/openai-compatible`). "Free-tier chat models require OpenCode": the forwarder passes OpenCode's own headers on.
- **The public list** is `GET https://opencode.ai/inference/v1/models` without a key (with one it lists a workspace's),
  each item with `type` and `cost.text.input.price`.
- **The engine's stand-in key is in `OPENCODE_FREE_KEY`**, never `OPENCODE_API_KEY` (the Console's poll). With a key
  of its own in `settings.apiKey` OpenCode leaves the provider's paid models on too; a run names its one model anyway.
- **Open until a real run:** that the free tier takes a call through the forwarder as it takes OpenCode's own.

## OpenCode's account (2 December 2026)

Read in OpenCode's source at 2.4.1 and 2.4.3; the sign-in run in the VM against a stand-in console
(`test/heavy/sign-in-vm.heavy.ts`).

- **A device code:** `POST <console>/auth/device/code` with `{ client_id: "opencode-cli", supports_org_scope: true }`
  (console `https://opencode.ai/console`, moved by `--answer server=<address>`), then `POST <console>/auth/device/token`
  until a token (`slow_down` adds five seconds), then `GET <console>/api/user` and `/api/orgs`.
  `auth login opencode --method device` asks nothing on a terminal; it prints the link and `Enter code: …`.
- **What it keeps:** `{ type: "oauth", access, refresh, expires, metadata }`, plain JSON in table `credential` of
  `<data>/opencode/opencode.db`. The engine keeps access, refresh and `expires` only.
- **The refresh:** `POST <console>/auth/device/token` with `grant_type: "refresh_token"`, five minutes before
  `expires` (never when 0); the answer replaces both tokens; a 400 `invalid_grant` is signed out.
- **A model call carries the access token itself** as a bearer, also as `authToken` for Anthropic's package, at the
  same Go paths. An account also wakes the Console's poll, which no setting turns off: the guest holds a stand-in key,
  never the account.
- **The guest's OpenCode skips its proxy for loopback**, so a stand-in console listens on another host address.

Open until the owner's first real sign-in (`docs/harness-sign-in.md`), with what the engine assumes:

1. **The token's lifetime:** `expires_in` as given; with none, refresh after a day. Wrong shows as a 401, the run
   ending "key refused".
2. **Whether the old refresh token dies at once:** assumed so; the new one is kept at once.
3. **Whether Go takes the access token as a bearer on Anthropic's shape:** assumed so, as OpenCode sends it. Wrong
   shows as "key refused" on such a model (`minimax-m3`) only.
4. **The one-time code's form:** letters, digits and dashes, 3 to 32, after `Enter code:`. Wrong leaves the sign-in
   "starting" until its ten-minute timeout.

An account without Go reads the same as 1 and 3.

## OpenCode's sessions (25 November 2026)

OpenCode 2.4.1; kept as `test/heavy/opencode-conversation.heavy.ts`.

- **The data folder is the session:** `--session <id>` resumes with config, state and cache fresh. A run stopped
  midway leaves `opencode.db-wal` and `-shm` holding its message, so the whole folder is kept, never the database alone.
- **Nothing in the stream tells a resumed session from a new one:** an id the database lacks, or an empty folder,
  starts a new session under that id, exit 0, with the same lines.
- **The first model call proves it:** a new session carries one user message, a resumed one every earlier one.
- **Steps are per run.** A resumed run takes the `--model` and variant given; no effort carries over.

## A lost session on Claude Code and Codex (25 November 2026)

Claude Code 2.1.329 and Codex 0.171.0, through the engine; kept as `test/heavy/lost-session.heavy.ts`.

- **Given an id it does not hold, or a session file emptied,** neither starts a new session. Each ends with exit 1
  before any model call and one line on stderr: Claude Code `No conversation found with session ID: <id>` (and one
  `result` line, `error_during_execution`, `num_turns` 0); Codex `Error: thread/resume: thread/resume failed: …`
  (nothing on stdout). The engine reads that line (`cannotResume`).
- **With the session file removed and `--resume` left off,** each began a new session without a word. Unlike OpenCode
  ("OpenCode's sessions"), both say it themselves when resumed.

## Lessons that hold (from the measurements and docs removed on 7 December 2026)

- What a person is told about a run comes from the engine's log, never only from what the model said.
- The yes and the no to a proposal are on the app's own surface, never inside the assistant's text.
- Stop a connection engine gracefully, never kill it: its browsers write their cookies at a clean stop (22 November
  2026).
- A number in a command never takes the host's locale: a Dutch decimal comma broke a check on a Pi (22 November
  2026).
- Whatever the assistant reads, the model vendor sees.
