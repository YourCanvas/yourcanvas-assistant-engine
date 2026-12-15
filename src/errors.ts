import type { Coded, Outcome } from "@yourcanvas/protocol/codes";
import { OUTCOMES } from "@yourcanvas/protocol/codes";
import { Plain, type ErrorKind } from "@yourcanvas/protocol/widget/errors";

export class NotFound extends Plain {
  constructor(message: string, coded?: Coded) {
    super(message, "not found", coded);
  }
}

export class Ends extends Plain {
  readonly outcome: Outcome;
  constructor(message: string, outcome: Outcome, kind: ErrorKind = "refused", coded?: Coded) {
    super(message, kind, coded);
    this.outcome = outcome;
  }
}

export const stoppedAtLimit = () => new Ends("stopped at its limit", { kind: "at limit" });

export class Cancelled extends Ends {
  constructor() {
    super("cancelled", { kind: "cancelled" });
  }
}

const isOutcomeKind = (code: string): code is Outcome["kind"] => (OUTCOMES as readonly string[]).includes(code);

export function outcomeOf(error: unknown): Outcome | null {
  if (error instanceof Ends) return error.outcome;
  if (!(error instanceof Plain)) return null;
  if (error.coded && isOutcomeKind(error.coded.code)) {
    const { code, kind: _, ...values } = error.coded as Coded & { kind?: unknown };
    return { kind: code, ...values } as Outcome;
  }
  return { kind: "failed", detail: error.message.replace(/\.$/, "") };
}

export const fine = (outcome: Outcome) => ["done", "nothing new", "first look", "waiting for you", "tool changed"].includes(outcome.kind);

export function outcomeLine(outcome: Outcome | null): string {
  if (outcome === null) return "running";
  return valuesLine(outcome.kind, outcome);
}

export function refusalLine(error: { message?: string; code?: string }): string {
  return error.message ?? valuesLine(error.code!, error, ["code", "kind"]);
}

function valuesLine(kind: string, given: object, leave = ["kind"]): string {
  const values = Object.fromEntries(Object.entries(given).filter(([k]) => !leave.includes(k)));
  const said = Object.entries(values).map(([k, v]) => `${k} ${Array.isArray(v) ? v.join(", ") : typeof v === "number" && k === "until" ? new Date(v).toISOString() : String(v)}`);
  return said.length ? `${kind} (${said.join("; ")})` : kind;
}
