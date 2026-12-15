# AGENTS.md

The assistant engine of Your Canvas keeps a person's tasks and runs them: fixed steps, or an unmodified Claude Code,
Codex or OpenCode in a sealed agent VM that reaches only the model vendor and the engines' tools.

## A login and real accounts are at stake

- The owner's own logins of Claude Code and Codex stay as they are. Never read, copy or change `~/.claude`,
  `~/.codex` or their Keychain entries; never run `claude login`, `claude logout`, `codex login` or `codex logout`;
  never call a vendor's refresh address with a login the owner also uses elsewhere (a refresh replaces the token
  their own tools use).
- Signing a harness in for the engine is the owner's act.
- No token, and no part of one, in output, a log, a test result, a commit, a guest image or a command line.
- A harness runs with its permission checks off (`--dangerously-skip-permissions`,
  `--dangerously-bypass-approvals-and-sandbox`) only inside an agent VM, never on the host.
- A logged run with a real harness is short and writes down the turns it used.
- Develop and test against the test webmail of the connection engine. Live pages may be read, read-only, in the
  owner's own signed-in browser: no actions, nothing personal in fixtures. Submitting a sign-in on a real site stays
  the owner's act.
- Leave every signed-in session, engine machine, Docker container and volume you did not create exactly as it is: no
  stop, no `forget`, no new sign-in.

## Rules

- `docs/decisions.md` holds the owner's decisions; reopening one is the owner's call. Surface a conflict instead of working around it; a new one goes in as "Proposed".
- Heavy commands (agent VMs, image builds) run one at a time: each takes much of the machine.
- `origin` is the GitHub repo; agents never push to it.

| Rule | Enforced by |
|---|---|
| A shipped store step is never edited; a new one is appended with its upgrade test | `test/store-steps.test.ts` |
| No SQL filters, joins or sorts on a sealed column of `src/at-rest.ts` | `test/sealed-columns.test.ts` |
| The permission-off flags appear only in the two harness drivers | `test/permission-flags.test.ts` |
| A test runs in a temporary home, reaches only this computer, and never runs the host's `launchctl`, `systemctl`, `security` or `docker` | `test/support/preload.ts`, `test/test-home.test.ts` |
| A stand-in vendor's token, whole or cut, never shows in an answer, event or log line | `test/token-canary.test.ts` |
| What the assistant can use is in what it reads: generated from the code where it can be, in `src/roles.ts` where it cannot | `test/instructions.test.ts` |
| propose_task's input schema stays under 35,000 characters | `test/proposal-options.test.ts` |
| The protocol is pinned to a release archive; `src/` keeps no copy of its contracts | `test/protocol-pin.test.ts` |
| Every repo path a doc names exists | `test/doc-paths.test.ts` |
| A doc names no person and no model of the team's own process | `test/public-docs.test.ts` |
| Comments only for licences, foreign constraints and live directives; public docs carry no package codes, internal repos or the company's name | `pnpm lint` |
