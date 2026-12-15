import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { looseCanonical as canonical } from "@yourcanvas/protocol/widget/values";
import { CallToolRequestSchema, isInitializeRequest, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export interface McpToken {
  id: string;
  kind: "run";
  accounts: string[];
  expiresAt: number;
  secret: string;
  session: string | null;
  endedWhy: string | null;
  issuedBy: string;
  scope?: string;
}

export interface McpCall {
  token: string;
  tool: string;
  arguments: Record<string, any>;
}

export interface McpSession {
  id: string;
  token: string;
  closed: boolean;
}

export type AnswerRead = (call: { account: string; operation: string; input: Record<string, unknown>; cursor?: string }) => unknown;

export interface McpState {
  tokens: McpToken[];
  accounts: any[];
  operations: any[];
  actions: Array<{ id: string } & Record<string, unknown>>;
  mcpCalls: McpCall[];
  mcpSessions: McpSession[];
  answerRead: AnswerRead;
  refuseTool?: (tool: string, args: Record<string, any>) => { text: string; coded?: Record<string, unknown> } | undefined;
  refuseSessions: boolean;
  askGate?: Promise<void>;
  answerGate?: Promise<void>;
}

export class McpRefusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const object = (properties: Record<string, unknown>, required: string[]) => ({ type: "object" as const, properties, required });
const callShape = object({
  account: { type: "string", description: "An account id, from list_operations." },
  operation: { type: "string", description: "An operation id, from list_operations." },
  input: { type: "object", description: "The input, matching the operation's input schema." },
}, ["account", "operation"]);

const TOOLS = [
  { name: "list_operations", description: "The accounts this token may use, and per account the operations you can call.", inputSchema: object({}, []) },
  { name: "run_read", description: "Run a read on one account.", inputSchema: callShape },
  { name: "ask_action", description: "Ask for an action on one account. It waits for the person's approval.", inputSchema: callShape },
  { name: "get_action", description: "The state of an action you asked for, by its id.", inputSchema: object({ id: { type: "string" } }, ["id"]) },
];

const iso = (ms: number) => new Date(ms).toISOString();

function asked(a: Record<string, any>) {
  const seen: Record<string, unknown> = { id: a.id, status: a.status, account: a.account, operation: a.operation, expiresAt: a.expiresAt };
  if (a.status === "failed") Object.assign(seen, { reason: a.reason, detail: a.detail });
  if (a.status === "done" && a.receipt) seen.receipt = a.receipt;
  return seen;
}

export function expireDue(actions: Array<Record<string, unknown>>, at: number): void {
  for (const a of actions) if (a.status === "pending" && Date.parse(String(a.expiresAt)) <= at) a.status = "expired";
}

export type Conforms = (name: string, data: unknown, where: string) => boolean;

export function standInMcp(state: McpState, now: () => number, conforms: Conforms) {
  const open = new Map<string, StreamableHTTPServerTransport>();

  function holder(req: IncomingMessage): McpToken {
    const secret = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!secret) throw new McpRefusal(401, "MCP needs a run token as a bearer in the Authorization header.");
    const token = state.tokens.find((t) => t.secret === secret);
    if (!token) throw new McpRefusal(401, "This token is not known to the engine.");
    if (token.endedWhy) throw new McpRefusal(401, `This token has ended (${token.endedWhy}). Ask the person for a new one.`);
    if (now() >= token.expiresAt) throw new McpRefusal(401, "This token has expired. Ask the person for a new one.");
    return token;
  }

  function tools(token: McpToken) {
    const server = new Server({ name: "stand-in connection engine", version: "0.0.0" }, { capabilities: { tools: {} } });
    const reply = (data: object) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }], structuredContent: data as Record<string, unknown> });
    const refuse = (text: string, coded?: Record<string, unknown>) => ({ content: [{ type: "text" as const, text }], isError: true, ...(coded ? { structuredContent: coded } : {}) });
    const target = (accountId: string, operationId: string) => {
      if (!token.accounts.includes(accountId)) return "This token is not for this account.";
      const account = state.accounts.find((a) => a.id === accountId);
      const operation = account && state.operations.find((o) => (o.source === account.source || o.source === account.entry) && o.id === operationId);
      if (!operation) return "There is no operation with this id on this account's source.";
      return { account, operation };
    };
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: TOOLS }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const args = (params.arguments ?? {}) as Record<string, any>;
      state.mcpCalls.push({ token: token.id, tool: params.name, arguments: args });
      const refused = state.refuseTool?.(params.name, args);
      if (refused) return refuse(refused.text, refused.coded);
      switch (params.name) {
        case "list_operations": {
          const accounts = state.accounts.filter((a) => token.accounts.includes(a.id));
          const operations = accounts.flatMap((a) => state.operations
            .filter((o) => o.source === a.source && (o.effect === "action" || o.on?.includes(a.id)))
            .map((o) => ({ account: a.id, operation: o.id, effect: o.effect, title: o.title, description: o.description, input: o.input })));
          return reply({ accounts: accounts.map(({ id, source, name }) => ({ id, source, name })), operations });
        }
        case "run_read": {
          const t = target(args.account, args.operation);
          if (typeof t === "string") return refuse(t);
          if (t.operation.effect !== "read") return refuse("This operation is an action: use ask_action.");
          if (!t.operation.on?.includes(t.account.id)) return refuse("This read is switched off for this account. Switch it on under Sources.");
          const result = await state.answerRead({ account: args.account, operation: args.operation, input: args.input ?? {}, ...(typeof args.cursor === "string" ? { cursor: args.cursor } : {}) });
          if (!conforms("ReadResult", result, `run_read's answer for ${args.operation}`)) return refuse("The stand-in's read result does not match the protocol.");
          return reply(result as object);
        }
        case "ask_action": {
          await state.askGate;
          const t = target(args.account, args.operation);
          if (typeof t === "string") return refuse(t);
          if (t.operation.effect !== "action") return refuse("This operation is a read: use run_read.");
          const input = JSON.stringify(args.input ?? {});
          // As the connection engine: the same key from the same issuer gives back its action, unless that one ended unasked-for.
          if (args.key !== undefined) expireDue(state.actions, now());
          const keyed = args.key === undefined ? undefined : state.actions.find((a) => a.key === args.key && state.tokens.find((tk) => `token:${tk.id}` === a.askedBy)?.issuedBy === token.issuedBy);
          if (keyed && (keyed.account !== t.account.id || keyed.operation !== t.operation.id || canonical(JSON.parse(keyed.input as string)) !== canonical(args.input ?? {}))) return refuse("This key was given with another action already: give each action a key of its own.");
          if (keyed && !["denied", "expired", "failed"].includes(keyed.status as string)) return reply(asked(keyed));
          if (keyed) delete keyed.key;
          const free =args.first !== true && Array.isArray(t.operation.free) && t.operation.free.includes(t.account.id);
          const action = {
            ...(free ? { standing: true } : {}),
            id: randomUUID(), status: free ? "running" : "pending", account: t.account.id, source: t.account.source, operation: t.operation.id, digest: t.operation.digest,
            askedBy: `token:${token.id}`, askedAt: iso(now()), expiresAt: iso(now() + 15 * 60_000),
            fields: createHash("sha256").update(input).digest("hex"), input, approvedBy: free ? "laptop" : null, deniedBy: null, reason: null, reasonInput: null, detail: null,
            receipt: null, after: null, settledBy: null, askedAgain: null,
            ...(args.key === undefined ? {} : { key: args.key }),
          };
          if (!conforms("Action", action, "the action ask_action made")) return refuse("The stand-in's action does not match the protocol.");
          state.actions.push(action);
          const answer = asked(action);
          await state.answerGate;
          return reply(answer);
        }
        case "get_action": {
          expireDue(state.actions, now());
          const askedWith = (a: Record<string, unknown>) => state.tokens.find((tk) => `token:${tk.id}` === a.askedBy);
          const action = state.actions.find((a) => a.id === args.id && (a.askedBy === `token:${token.id}`
            || (token.scope !== undefined && askedWith(a)?.scope === token.scope && askedWith(a)?.issuedBy === token.issuedBy)));
          return action ? reply(asked(action)) : refuse("There is no action with this id.");
        }
        default:
          return refuse(`There is no tool ${params.name}.`);
      }
    });
    return server;
  }

  return {
    async handle(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
      const token = holder(req);
      const header = req.headers["mcp-session-id"];
      const sessionId = typeof header === "string" ? header : undefined;
      if (sessionId) {
        const transport = open.get(sessionId);
        if (token.session !== sessionId) throw new McpRefusal(401, "This token is bound to another MCP session.");
        if (!transport) throw new McpRefusal(404, "This MCP session is not open (the engine may have restarted). The token was bound to it: ask the person for a new one.");
        return transport.handleRequest(req, res, body);
      }
      if (req.method !== "POST" || !isInitializeRequest(body)) throw new McpRefusal(400, "Start an MCP session with initialize.");
      if (token.session !== null) throw new McpRefusal(401, "This token is bound to another MCP session.");
      if (state.refuseSessions) throw new McpRefusal(503, "The stand-in refuses to open a session.");
      const id = randomUUID();
      token.session = id;
      const session: McpSession = { id, token: token.id, closed: false };
      state.mcpSessions.push(session);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => id,
        onsessionclosed: () => {
          session.closed = true;
          if (token.endedWhy === null) token.endedWhy = "session closed";
        },
      });
      transport.onclose = () => open.delete(id);
      open.set(id, transport);
      await tools(token).connect(transport);
      await transport.handleRequest(req, res, body);
    },
    async end(tokenId: string): Promise<void> {
      const session = state.mcpSessions.find((s) => s.token === tokenId && !s.closed);
      if (session) await open.get(session.id)?.close();
    },
    async close(): Promise<void> {
      await Promise.all([...open.values()].map((t) => t.close()));
      open.clear();
    },
  };
}
