import { writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const harness = process.env.YCT_HARNESS;
const behaviour = process.env.YCT_HARNESS_BEHAVIOUR ?? "";
/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** @param {string} kind */
const secret = (kind) => `${kind}STANDINSECRET${Math.random().toString(36).slice(2)}`;
/** @param {object} claims */
const jwt = (claims) => `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${secret("")}`;
if (behaviour === "hang") process.on("SIGTERM", () => {});

if (harness === "claude") {
  const dir = process.env.CLAUDE_CONFIG_DIR ?? path.join(process.env.HOME ?? "/root", ".claude");
  const state = Math.random().toString(36).slice(2, 12);
  const url = `https://claude.stand-in.invalid/oauth/authorize?code=true&client_id=stand-in&response_type=code&state=${state}`;
  process.stdout.write("Opening browser to sign in…\n");
  if (behaviour === "split link") {
    process.stdout.write(`If the browser didn't open, visit: ${url.slice(0, 40)}`);
    await sleep(300);
    process.stdout.write(`${url.slice(40)}\n`);
  } else process.stdout.write(`If the browser didn't open, visit: \x1b]8;;${url}\x07${url}\x1b]8;;\x07\n`);
  process.stdout.write("Paste code here if prompted > ");
  const lines = createInterface({ input: process.stdin, terminal: false });
  lines.on("line", async (line) => {
    const [code, given] = line.trim().split("#");
    if (!code || !given) return void process.stderr.write("That doesn't look like the full code. Copy all of it, then paste it here.\n");
    lines.close();
    if (behaviour === "hang") return;
    process.stdout.write("Signing in…\n");
    await sleep(200);
    if (code !== "stand-in-code" || given !== state) {
      process.stderr.write("Couldn't log in: Request failed with status code 400\n");
      process.exit(1);
    }
    const oauth = behaviour === "token only"
      ? { accessToken: secret("sk-ant-oat01-"), expiresAt: Date.now() + 365 * 86_400_000 }
      : { accessToken: secret("sk-ant-oat01-"), refreshToken: secret("sk-ant-ort01-"), expiresAt: Date.now() + 8 * 3_600_000, scopes: ["user:inference", "user:profile"], subscriptionType: "max" };
    if (behaviour !== "nothing") writeFileSync(path.join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: oauth }), { mode: 0o600 });
    process.stdout.write("Login successful.\n");
    process.exit(0);
  });
} else if (harness === "codex") {
  const dir = process.env.CODEX_HOME ?? path.join(process.env.HOME ?? "/root", ".codex");
  const code = "STND-4X7QK";
  process.stderr.write("WARNING: failed to clean up stale arg0 temp dirs: Cross-device link (os error 18)\n");
  process.stdout.write(`\x1b[94mWelcome to Codex [v0.171.0]\x1b[0m\n\x1b[90mOpenAI's command-line coding agent\x1b[0m\n\n`);
  process.stdout.write("Follow these steps to sign in with ChatGPT using device code authorization:\n\n");
  process.stdout.write("1. Open this link in your browser and sign in to your account\n   \x1b[94mhttps://auth.stand-in.invalid/codex/device\x1b[0m\n\n");
  process.stdout.write(`2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   \x1b[94m${code}\x1b[0m\n\n`);
  process.stdout.write("\x1b[90mContinue only if you started this login in Codex. If a website or another person gave you this code, cancel.\x1b[0m\n");
  if (behaviour === "hang") await new Promise(() => setInterval(() => {}, 60_000));
  const approved = process.env.YCT_CODEX_APPROVED;
  if (approved) {
    const { existsSync } = await import("node:fs");
    while (!existsSync(approved)) await sleep(25);
  } else await sleep(1500);
  if (behaviour === "expires") {
    process.stderr.write("Error logging in with device code: device auth timed out\n");
    process.exit(1);
  }
  const auth = { "https://api.openai.com/auth": { chatgpt_account_id: "acct-stand-in", chatgpt_plan_type: "plus" } };
  const file = behaviour === "token only"
    ? { auth_mode: "chatgpt", tokens: { access_token: jwt(auth), account_id: "acct-stand-in" } }
    : { auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: jwt(auth), access_token: jwt({ ...auth, exp: Math.floor(Date.now() / 1000) + 864_000 }), refresh_token: secret("rt_"), account_id: "acct-stand-in" }, last_refresh: new Date().toISOString() };
  if (behaviour === "link") {
    const { mkdtempSync, symlinkSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const outside = path.join(mkdtempSync(path.join(tmpdir(), "yct-outside-")), "auth.json");
    writeFileSync(outside, JSON.stringify(file), { mode: 0o600 });
    symlinkSync(outside, path.join(dir, "auth.json"));
  } else if (behaviour === "big") writeFileSync(path.join(dir, "auth.json"), JSON.stringify(file) + " ".repeat(65 * 1024), { mode: 0o600 });
  else if (behaviour !== "nothing") writeFileSync(path.join(dir, "auth.json"), JSON.stringify(file), { mode: 0o600 });
  process.stderr.write("Successfully logged in\n");
  process.exit(0);
} else if (harness === "opencode") {
  if (process.argv.slice(2).join(" ") !== "auth login opencode --method device") {
    process.stderr.write(`Unknown arguments: ${process.argv.slice(2).join(" ")}\n`);
    process.exit(2);
  }
  const code = "OCST-7KQ2";
  process.stdout.write("┌  Connect an integration\n│\n◇  Authorization started\n│\n");
  process.stdout.write(`●  Enter code: ${code}\n│\n●  https://console.stand-in.invalid/device?user_code=${code}\n│\n◇  Waiting for authorization...\n`);
  if (behaviour === "hang") await new Promise(() => setInterval(() => {}, 60_000));
  const approved = process.env.YCT_CODEX_APPROVED;
  if (approved) {
    const { existsSync } = await import("node:fs");
    while (!existsSync(approved)) await sleep(25);
  } else await sleep(1500);
  if (behaviour === "expires") {
    process.stderr.write("■  Authorization expired\n");
    process.exit(1);
  }
  if (behaviour !== "nothing") {
    const { mkdirSync } = await import("node:fs");
    const { DatabaseSync } = await import("node:sqlite");
    const dir = path.join(process.env.XDG_DATA_HOME ?? path.join(process.env.HOME ?? "/root", ".local", "share"), "opencode");
    mkdirSync(dir, { recursive: true });
    let at = path.join(dir, "opencode.db");
    if (behaviour === "link") {
      const { mkdtempSync, symlinkSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const outside = path.join(mkdtempSync(path.join(tmpdir(), "yct-outside-")), "elsewhere.db");
      symlinkSync(outside, at);
      at = outside;
    }
    const db = new DatabaseSync(at);
    db.exec("CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT NOT NULL, value TEXT NOT NULL, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER)");
    const value = behaviour === "token only"
      ? { type: "oauth", methodID: "device", access: secret("oca_"), expires: Date.now() + 3_600_000 }
      : { type: "oauth", methodID: "device", access: secret("oca_"), refresh: secret("ocr_"), expires: Date.now() + 3_600_000, metadata: { server: "https://console.stand-in.invalid", accountID: "acc_stand_in", email: "stand-in@stand-in.invalid", orgID: "org_stand_in", orgName: "Stand-in" } };
    db.prepare("INSERT INTO credential VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("crd_stand_in", "opencode", "Stand-in", JSON.stringify(value), null, "device", 1, Date.now(), Date.now());
    db.close();
  }
  process.stdout.write("●  Connected to OpenCode\n│\n└  Done\n");
  process.exit(0);
} else {
  process.stderr.write("YCT_HARNESS must be claude, codex or opencode\n");
  process.exit(2);
}
