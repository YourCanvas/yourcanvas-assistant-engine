import { existsSync } from "node:fs";
import path from "node:path";
import { claudeCode } from "./claude-code.ts";
import { codex } from "./codex.ts";
import { openCode } from "./opencode.ts";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import { Ends } from "./errors.ts";
import type { Credential } from "./forwarder.ts";
import { PROVIDERS, type ProviderId } from "./providers/provider.ts";
import type { RunRole } from "./roles.ts";
import type { Settings } from "./settings.ts";

export interface ModelChoice {
  model?: string;
  effort?: string;
}

interface HarnessRun extends ModelChoice {
  project: string;
  scratch: string;
  standIn: unknown;
  role?: RunRole;
  name?: string;
  city?: string;
  personInstructions?: string;
  timeZone: string;
  otherZone?: string;
  conversation?: { resume?: string };
  prompt: string;
  turns: number;
  engines?: Record<string, string>;
  settings?: Settings;
  authority?: string;
}

interface HarnessCommand {
  command: string[];
  env: Record<string, string>;
  /** The prompt: it can hold more than the 128 KiB Linux allows one argument. */
  stdin: string;
}

export type StreamPart =
  | { kind: "text"; text: string }
  | { kind: "tool call"; tool: string; server?: string; arguments?: Record<string, unknown> }
  | { kind: "writing"; text: string };

export interface StreamReader {
  line(text: string): void;
  readonly turns: number;
  readonly atLimit: boolean;
  readonly answer: string | undefined;
  readonly session: string | undefined;
  readonly answeredBy: string | undefined;
  readonly refusal: string | undefined;
  readonly ended?: "key refused" | "no credit";
  readonly tokens: Tokens | undefined;
}

export interface Tokens {
  input: number;
  output: number;
  session?: true;
}

const count = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);

export const addTokens = (to: Tokens | undefined, input: unknown[], output: unknown[]): Tokens => ({
  input: (to?.input ?? 0) + input.reduce<number>((a, n) => a + count(n), 0),
  output: (to?.output ?? 0) + output.reduce<number>((a, n) => a + count(n), 0),
});

export const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 300);

export const UNKNOWN_TOOL = "a tool it does not offer";

interface KnownModel {
  model: string;
  label: string;
  efforts: readonly string[];
  defaultEffort?: string;
  newest?: boolean;
}

export type SignIn = object & Refused;

export interface Refused {
  refused?: string;
  renewed?: string;
}

export interface Driver {
  name: string;
  version: string;
  program?(image: string): string;
  signIn: {
    needs: string;
    keep(file: Record<string, unknown>): object | undefined;
    provider(signIn: object): ProviderId;
    isKey(signIn: object): boolean;
    keyNeedsAddress: boolean;
    none?: object;
    atAddress?: object;
    standIn(real: object, now: number): object;
    credential(signIn: object): Credential;
  };
  settings: { form: "settings file" | "-c keys" | "none"; model: string[]; shielding: string[]; leftOut?: string[] };
  vendorTools(settings: Settings | undefined): string[];
  efforts?: readonly string[];
  models: { own: readonly string[] | null; known: readonly KnownModel[] };
  turns: "its own switch" | "the engine's count";
  choiceWrong?(choice: ModelChoice, provider?: ProviderId): string | undefined;
  /**
   * The harness goes on without the engines' tools, saying nothing, when their MCP servers refuse it or are slow to
   * connect: the forwarder holds its model calls until one offers them (`offers`).
   */
  quietWithoutTools?: boolean;
  tls: boolean;
  toolsLeft: string[];
  prepare(run: HarnessRun): HarnessCommand;
  reader(part?: (part: StreamPart) => void, turns?: number): StreamReader;
  session: RegExp;
  kept(session: string, id: string): boolean;
  /**
   * For a harness that silently starts a new session under the id of one it does not have (OpenCode): whether a resumed
   * message's first model call carries what was said before.
   */
  continues?(firstCall: unknown): boolean;
  /** OpenCode's compaction carries the tools the session began with, so the forwarder never holds it. */
  compaction?(call: unknown): boolean;
  cannotResume?: RegExp;
}

export const DRIVERS = {
  get "claude code"() { return claudeCode; },
  get codex() { return codex; },
  get opencode() { return openCode; },
} satisfies Record<string, Driver>;

export type Harness = keyof typeof DRIVERS;

export const HARNESSES = Object.keys(DRIVERS) as Harness[];

export const harnessName = (harness: Harness): string => DRIVERS[harness].name;

export const providerIdOf = (harness: Harness, signIn: object): ProviderId => DRIVERS[harness].signIn.provider(signIn);
export const providerOf = (harness: Harness, signIn: object) => PROVIDERS[providerIdOf(harness, signIn)];

const fetching = new Map<string, Promise<void>>();

export async function harnessFolder(harness: Harness, image: string, fetch?: (harness: Harness) => Promise<void>): Promise<string | undefined> {
  const program = DRIVERS[harness].program?.(image);
  if (program === undefined) return undefined;
  if (!existsSync(program)) {
    if (!fetch) throw new Ends(`${harnessName(harness)} ${DRIVERS[harness].version} is not on this machine, and this engine fetches nothing`, { kind: "not prepared", harness });
    let once = fetching.get(program);
    if (!once) {
      once = fetch(harness).finally(() => fetching.delete(program));
      fetching.set(program, once);
    }
    await once;
    if (!existsSync(program)) throw new Ends(`${harnessName(harness)} ${DRIVERS[harness].version} is still not on this machine after it was fetched`, { kind: "not prepared", harness });
  }
  return path.dirname(program);
}

export function harnessNamed(words: string): Harness {
  const harness = HARNESSES.find((h) => h === words.toLowerCase());
  if (!harness) throw new Plain(`There is no harness ${JSON.stringify(words)}. The harnesses are: ${HARNESSES.join(", ")}.`);
  return harness;
}

