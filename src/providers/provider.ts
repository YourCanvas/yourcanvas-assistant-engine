import type http from "node:http";
import { anthropic } from "./anthropic.ts";
import { free } from "./free.ts";
import { go } from "./go.ts";
import { openai } from "./openai.ts";
import { openrouter } from "./openrouter.ts";
import { own } from "./own.ts";

export interface Refresh<S = any> {
  timeoutMs: number;
  refreshBy(signIn: S): number;
  refreshToken(signIn: S): string;
  request(signIn: S): object;
  renewed(signIn: S, answer: Record<string, unknown>, now: number): S | undefined;
}

interface LimitSeen {
  reached?: { backAt?: number };
  nearly: boolean;
}

export interface VendorModel {
  model: string;
  label: string;
  efforts?: string[];
  defaultEffort?: string;
}

interface ModelList {
  kinds: ReadonlyArray<"subscription" | "key">;
  path: string;
  query?(version: string): string;
  headers: Record<string, string>;
  keyHeader?: "authorization" | "x-api-key";
  read(answer: unknown): VendorModel[] | undefined;
  note?: string;
  /** A public list, asked without the sign-in (OpenCode's free models: with a key it would list a workspace's). */
  public?: boolean;
  fallback?: { models: readonly VendorModel[]; note: string };
}

export interface Provider {
  name: string;
  address: string;
  subscription?: boolean;
  refreshAddress?: string;
  modelCalls: ReadonlySet<string>;
  notCounted?: ReadonlySet<string>;
  modelRoot: string;
  accountHeader?: string;
  accountCheck?: string;
  webSocket?: { path: string; limit(event: unknown): LimitSeen };
  refusal(type: string, message: string): object;
  /** In the shape and status its harness takes without retrying (429 unless `status` says otherwise). */
  limitRefusal(backAt: number): { status?: number; headers: Record<string, string>; body: object };
  limitReached(headers: http.IncomingHttpHeaders, body: () => unknown): { backAt?: number } | undefined;
  nearlyUsed(headers: Record<string, unknown>): boolean;
  effortSent(call: Record<string, unknown>): string | undefined;
  models?: ModelList;
  modelsNamed?(call: Record<string, unknown>): unknown[];
  tools: {
    own: ReadonlySet<string | undefined>;
    lists(call: Record<string, unknown>): unknown[];
    nested?: string;
    fields?: readonly string[];
  };
  refresh?: Refresh;
  keyHeader?: "authorization" | "x-api-key";
  vendorRoot?: string;
  shapes?: readonly Provider[];
  notPassed?: ReadonlyArray<{ path: RegExp; why: string }>;
}

export const PROVIDERS = { anthropic, openai, openrouter, go, free, own } satisfies Record<string, Provider>;

export type ProviderId = keyof typeof PROVIDERS;
