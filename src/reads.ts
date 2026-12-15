import { ConnectionLost, engineRefused, Refused, type ConnectionEngine, type RunToken, type ToolSession } from "./connection-engine.ts";
import { Ends } from "./errors.ts";
import type { UsedOperation } from "./log.ts";
import type { OperationCall } from "@yourcanvas/protocol/widget/tasks";

export const cutOff = () => new ConnectionLost("cut off by a restart of the connection engine", { kind: "cut off by a restart", of: "connection engine" });

export const toolChanged = (account: string, operation: string) =>
  new Ends(`the MCP server changed its tool ${operation}: it waits until the person looks at it`, { kind: "tool changed", account, operation });

export const onlyViaBrowser = (account: string, operation: string) =>
  new Ends(`the operation ${operation} on ${account} works only Via browser`, { kind: "only via browser", account, operation });

export async function changedTool(connection: ConnectionEngine, calls: Array<{ account: string; operation: string }>): Promise<void> {
  if (!calls.length) return;
  let servers: Array<{ account: string; tools: Array<{ name: string; state: string }> }>;
  try {
    servers = await connection.request("GET", "/mcp-servers");
  } catch (error) {
    if (error instanceof Refused) throw engineRefused(`its list of MCP servers: ${error.message}`);
    throw error;
  }
  const changed = calls.find((c) => servers.find((s) => s.account === c.account)?.tools.find((t) => t.name === c.operation)?.state === "changed");
  if (changed) throw toolChanged(changed.account, changed.operation);
}

export interface ReadOutput extends OperationCall {
  output: unknown;
  end?: unknown;
  cursor?: string;
}

export interface SessionParts {
  connection: ConnectionEngine;
  operatorLog: (line: string) => void;
}

function failedRead(call: OperationCall, account: string, result: { reason?: unknown }): Ends {
  switch (result.reason) {
    case "signed-out": return new Ends(`signed out of ${account}`, { kind: "signed out", account });
    case "challenge": return new Ends(`a check on the website of ${account} waits for you`, { kind: "site check", account });
    case "other-account": return new Ends(`signed in to another account than ${account}`, { kind: "other account", account });
    case "changed": return toolChanged(call.account, call.operation);
    case "only via browser": return onlyViaBrowser(call.account, call.operation);
    default: {
      const reason = typeof result.reason === "string" && /^[a-z][a-z -]{0,39}$/.test(result.reason) ? result.reason : null;
      return new Ends(`the read ${call.operation} on ${account} did not complete${reason ? ` (${reason})` : ""}`, { kind: "read failed", operation: call.operation, account, reason });
    }
  }
}

export async function accountName(session: ToolSession, id: string): Promise<string> {
  try {
    const listed = await session.call("list_operations", {});
    const name = listed.refused === undefined ? listed.data?.accounts?.find((a: { id: string }) => a.id === id)?.name : undefined;
    return typeof name === "string" ? name : id;
  } catch {
    return id;
  }
}

export async function callRead(session: ToolSession, call: OperationCall, used: (o: UsedOperation) => void, cursor?: string): Promise<ReadOutput> {
  let answer;
  try {
    answer = await session.call("run_read", { account: call.account, operation: call.operation, input: call.input, ...(cursor === undefined ? {} : { cursor }) });
  } catch (error) {
    used({ account: call.account, operation: call.operation, outcome: "no answer" });
    throw error instanceof ConnectionLost ? cutOff() : error;
  }
  if (answer.refused !== undefined) {
    used({ account: call.account, operation: call.operation, outcome: "refused" });
    if (answer.code === "only via browser") throw onlyViaBrowser(call.account, call.operation);
    throw engineRefused(`${call.operation} on ${await accountName(session, call.account)}: ${answer.refused}`);
  }
  const result = answer.data;
  used({ account: call.account, operation: call.operation, outcome: result?.outcome === "verified" ? "verified" : "failed" });
  if (result?.outcome !== "verified") throw failedRead(call, await accountName(session, call.account), result ?? {});
  return { account: call.account, operation: call.operation, input: call.input, output: result.output, ...(result.end === undefined ? {} : { end: result.end }), ...(typeof result.cursor === "string" ? { cursor: result.cursor } : {}) };
}

interface Sessions {
  get(ms: number): Promise<{ session: ToolSession; token: RunToken }>;
  close(): Promise<void>;
}

export function sessions(parts: SessionParts, accounts: string[], o: { person?: boolean; timeZone?: string; signal?: AbortSignal } = {}): Sessions {
  let open: { session: ToolSession; token: RunToken } | undefined;
  return {
    async get(ms) {
      if (open) return open;
      const { connection } = parts;
      let token: RunToken;
      try {
        token = await connection.issueToken(accounts, ms, undefined, o.person, o.timeZone);
      } catch (error) {
        if (error instanceof Refused) throw engineRefused(`the run's token: ${error.message}`);
        throw error;
      }
      try {
        open = { session: await connection.openSession(token, o.signal), token };
      } catch (error) {
        await revoke(parts, token);
        if (error instanceof ConnectionLost) throw cutOff();
        throw error;
      }
      return open;
    },
    async close() {
      const was = open;
      open = undefined;
      if (!was) return;
      try {
        await was.session.close();
      } catch {
        await revoke(parts, was.token);
      }
    },
  };
}

export async function withSession<T>(parts: SessionParts & { person?: boolean; timeZone?: string; signal?: AbortSignal }, accounts: string[], ms: number, work: (session: ToolSession) => Promise<T>): Promise<T> {
  const held = sessions(parts, accounts, { person: parts.person, ...(parts.timeZone ? { timeZone: parts.timeZone } : {}), ...(parts.signal ? { signal: parts.signal } : {}) });
  const { session } = await held.get(ms);
  try {
    return await work(session);
  } finally {
    await held.close();
  }
}

export async function revoke(parts: SessionParts, token: RunToken): Promise<void> {
  try {
    await parts.connection.revokeToken(token.id);
  } catch (error) {
    parts.operatorLog(`could not revoke run token ${token.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
