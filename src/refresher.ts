// Both vendors replace the refresh token on use: the new one is kept at once, whole or not at all. The guest's
// stand-in never looks expired, so the harness in the agent VM never tries to refresh.
import type { Clock } from "./clock.ts";
import { Ends } from "./errors.ts";
import { plainTime } from "./log.ts";
import { harnessName, HARNESSES, providerIdOf, providerOf, type Harness, type SignIn } from "./driver.ts";
import type { ProviderId } from "./providers/provider.ts";
import { isKey, type SignIns } from "./sign-ins.ts";

const SIGN_IN_AGAIN = "sign in again";

export const signInAgain = () => new Ends(SIGN_IN_AGAIN, { kind: "sign in again" });

const AHEAD_MS = 10 * 60_000;
const RETRY_MS = 5 * 60_000;
const REFUSALS = new Set([400, 401, 403]);
// Only these OAuth answers mean the sign-in is gone for good; any other refusal (a firewall, a hiccup) is tried again.
const GONE = new Set(["invalid_grant", "invalid_client", "unauthorized_client", "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated"]);

function oauthError(text: string): unknown {
  try {
    const error = (JSON.parse(text) as { error?: unknown } | null)?.error;
    return typeof error === "object" && error !== null ? (error as { code?: unknown }).code : error;
  } catch {
    return undefined;
  }
}

const protocol = (harness: Harness, signIn: SignIn) => providerOf(harness, signIn).refresh!;
export const goodUntil = (harness: Harness, signIn: SignIn) => protocol(harness, signIn).refreshBy(signIn);
const dueAt = (harness: Harness, signIn: SignIn) => protocol(harness, signIn).refreshBy(signIn) - AHEAD_MS;

export interface Refresher {
  start(): void;
  stop(): Promise<void>;
  ready(harness: Harness, until: number): Promise<void>;
  held(harness: Harness): boolean;
  taken(harness: Harness): void;
}

export function refresher({ signIns, clock, addresses, operatorLog }: {
  signIns: SignIns;
  clock: Clock;
  addresses: Partial<Record<ProviderId, string>>;
  operatorLog: (line: string) => void;
}): Refresher {
  const timers = new Map<Harness, () => void>();
  let queue: Promise<unknown> = Promise.resolve();
  let stopped = false;

  function oneAtATime(fn: () => Promise<void>): Promise<void> {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  }

  const stillKept = (harness: Harness, signIn: SignIn) => {
    const kept = signIns.get(harness);
    return kept !== undefined && !kept.refused && !isKey(harness, kept) && protocol(harness, kept).refreshToken(kept) === protocol(harness, signIn).refreshToken(signIn);
  };

  async function refresh(harness: Harness, signIn: SignIn): Promise<void> {
    const name = harnessName(harness);
    const failed = (reason: string): never => {
      operatorLog(`The sign-in of ${name} could not be refreshed: ${reason}.`);
      throw new Ends(`could not refresh the sign-in of ${name}: ${reason}`, { kind: "sign-in not renewed", harness, detail: reason });
    };
    let status: number;
    let text: string;
    try {
      const address = addresses[providerIdOf(harness, signIn)];
      if (address === undefined) return failed("its provider has no refresh address");
      const answer = await fetch(address, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(protocol(harness, signIn).request(signIn)),
        signal: AbortSignal.timeout(protocol(harness, signIn).timeoutMs),
      });
      status = answer.status;
      text = await answer.text();
    } catch {
      return failed("its refresh address could not be reached");
    }
    if (!stillKept(harness, signIn)) return;
    if (REFUSALS.has(status) && GONE.has(oauthError(text) as string)) {
      signIns.replace(harness, { ...signIn, refused: new Date(clock.now()).toISOString() });
      cancel(harness);
      operatorLog(`The vendor refused to refresh the sign-in of ${name} (HTTP ${status}): its tasks hold until a new sign-in is taken in with: sign-in take ${harness} <file>`);
      throw signInAgain();
    }
    if (status < 200 || status > 299) return failed(`its refresh address answered HTTP ${status}`);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return failed("its refresh address answered with no JSON");
    }
    const renewed = body !== null && typeof body === "object" ? protocol(harness, signIn).renewed(signIn, body as Record<string, unknown>, clock.now()) : undefined;
    if (!renewed) return failed("its refresh address answered with no access token");
    signIns.replace(harness, { ...renewed, renewed: new Date(clock.now()).toISOString() });
    // Kept even when it lasts less than the lead (the old refresh token is used up), but not asked again at once.
    arm(harness, Math.max(dueAt(harness, renewed), clock.now() + RETRY_MS));
    operatorLog(`Refreshed the sign-in of ${name}; it lasts until ${plainTime(protocol(harness, renewed).refreshBy(renewed))}.`);
  }

  const refreshIfDue = (harness: Harness, until: number) =>
    oneAtATime(async () => {
      const signIn = stopped ? undefined : signIns.get(harness);
      if (!signIn || isKey(harness, signIn)) return;
      if (signIn.refused) throw signInAgain();
      if (dueAt(harness, signIn) > until) return;
      await refresh(harness, signIn);
    });

  function cancel(harness: Harness) {
    timers.get(harness)?.();
    timers.delete(harness);
  }

  function arm(harness: Harness, at?: number) {
    cancel(harness);
    const signIn = stopped ? undefined : signIns.get(harness);
    if (!signIn || signIn.refused || isKey(harness, signIn)) return;
    timers.set(harness, clock.at(at ?? dueAt(harness, signIn), () => {
      timers.delete(harness);
      refreshIfDue(harness, clock.now()).then(() => timers.has(harness) || arm(harness), () => arm(harness, clock.now() + RETRY_MS));
    }));
  }

  return {
    start: () => HARNESSES.forEach((h) => arm(h)),
    async stop() {
      stopped = true;
      HARNESSES.forEach(cancel);
      await queue;
    },
    ready: refreshIfDue,
    held: (harness) => signIns.get(harness)?.refused !== undefined,
    taken: (harness) => arm(harness),
  };
}
