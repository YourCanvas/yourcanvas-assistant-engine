# The harness sign-in

How the engine signs a harness in from a person's device (`sign-in.start`, `sign-in.answer`, `sign-in.cancel`,
`sign-in.list`): the pinned harness's own sign-in in a throw-away agent VM, the file taken from its one writable folder
as `sign-in.take` takes it, everything removed. What each harness prints is the record the stand-in sign-in harness
(`test/stand-ins/sign-in-harness.mjs`) follows.

## What runs

One agent VM per sign-in (`src/harness-sign-in.ts`): the same guest image (`agent-root.img`) and starter as an agent
run, both built by `prepare`, the harness as the guest's user `agent` (Claude Code from the folder `prepare` keeps
beside the image, read-only at `/agent/harness`). In the home, `sign-in-vms/<harness>/files`, empty, is the VM's one
writable folder (`/scratch` in the guest), and `sign-in-vms/<harness>/vm` holds its empty project folder. The VM
differs from an agent run's in two things, for that VM only and ending with it:

- **Its filter allows the vendor's sign-in addresses** (`SIGN_IN` in `src/harness-sign-in.ts`, read from the pinned
  binaries), and nothing else; the pages the person opens are in their own browser. Its model forwarder takes no call.
- **Its input is live**: the pasted code reaches the harness's stdin, through a pipe in the guest. An agent run's stdin
  stays a file or empty.

The VM ends with the engine (its stop cancels every sign-in under way); what an engine that did not stop left is only
files, removed at its next start.

| Harness | It writes |
|---|---|
| Claude Code 2.1.329 | `files/.credentials.json` (`claudeAiOauth`: access token, refresh token, expiry) |
| Codex 0.171.0 | `files/auth.json` (`tokens` with a refresh token, `account_id`) |
| OpenCode 2.4.1 | `files/opencode/data/opencode/opencode.db`, a SQLite database: the latest row of integration `opencode` in table `credential`, its `value` `{ "type": "oauth", "access", "refresh", "expires", "metadata" }` (read on the host with `node:sqlite`, read-only, at most 64 MB, and only when neither it nor its side files is a link and it is inside the folder) |

Where they come from: each harness's own `--help` in the pinned image (`claude auth login --help`: `--claudeai`, the
default, is the subscription; `codex login --help`: `--device-auth`, `-c`), read with the network off; the text and
the behaviour below from the code shipped in those binaries; the file and its place from earlier research
(both sign-ins refresh, their refresh tokens rotate). Both make a sign-in with a refresh token, which `sign-in take`
requires; `claude setup-token` (a token for a year without a refresh token) is not taken and not used.

- **Claude Code** prints `If the browser didn't open, visit: <link>` and `Paste code here if prompted > `, and reads
  the pasted line from its input (it needs no terminal for that). The code is `<code>#<state>`, as the vendor's last
  page shows it. A wrong one ends it with `Couldn't log in` (exit 1); the right one with `Login successful.`.
- **OpenCode** (read in its source at 2.4.1 and 2.4.3, not yet run against its console; `docs/lessons.md`, "OpenCode's
  account") prints through its prompts library `Enter code: <code>` and the link, then polls its console by itself until
  the person entered the code there and chose the workspace, and ends with `Done`. Without a terminal it asks nothing;
  `--method device` picks the account over a key.
- **Codex** prints `1. Open this link in your browser and sign in to your account`, the link, `2. Enter this one-time
  code (expires in 15 minutes)` and the code, then waits by itself until the person entered it on that page, and ends
  with `Successfully logged in`.

## Rules

- A sign-in the engine takes in is its own: it does not end the person's other sign-ins of that harness, and the
  engine renews it itself.
- A report of a sign-in that went wrong names the harness, what the surface and the vendor's page said, and the
  operator lines of that minute (`engine.log` in the home); never the link, the code, a screenshot that shows either,
  or any file of the sign-in.
