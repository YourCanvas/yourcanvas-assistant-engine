import type { McpServer } from "@yourcanvas/protocol/contracts/connection-engine";
import { secretInAddress } from "@yourcanvas/protocol/format/origins";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import { whyOf } from "./source-proposals.ts";

const SIGN_IN = new Set(["mcp needs key", "mcp needs sign-in"]);
const MOST_ADDRESS = 2000;

const STATUS = { works: "works", signIn: "needs sign-in", error: "error (<its code>)", unlisted: "not listed yet" } as const;
const STATE = { ask: "ask first", free: "without asking", off: "off", gone: "gone from the server" } as const;
const WAITS = "off until the person looks at it";

export const SERVERS_LISTED = `each one's name, address, status (${Object.values(STATUS).join(", ")}) and its tools with their state (${Object.values(STATE).join(", ")}); ` +
  `a tool that is new or changed waits: ${WAITS}`;

export function serversForAssistant(servers: McpServer[]) {
  return servers.map((s) => ({
    name: s.name,
    address: s.url,
    status: s.problem ? (SIGN_IN.has(s.problem.code) ? STATUS.signIn : STATUS.error.replace("<its code>", s.problem.code)) : s.listedAt ? STATUS.works : STATUS.unlisted,
    tools: s.tools.map((t) => ({
      name: t.name,
      state: t.state === "removed" ? STATE.gone : !t.on ? STATE.off : t.mode === "free" ? STATE.free : STATE.ask,
      ...(t.state === "new" || t.state === "changed" ? { waits: `${t.state}: ${WAITS}` } : {}),
    })),
  }));
}

const sameServer = (a: string, b: string) => {
  const [x, y] = [URL.parse(a), URL.parse(b)];
  return !!x && !!y && x.origin === y.origin && x.pathname.replace(/\/$/, "") === y.pathname.replace(/\/$/, "");
};

export function mcpProposalOf(args: Record<string, unknown>, servers: McpServer[]): { kind: "mcp proposal"; address: string; why: string } {
  const { address } = args;
  const why = whyOf(args.why);
  const url = typeof address === "string" && address.length <= MOST_ADDRESS ? URL.parse(address.trim()) : null;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname) throw new Plain("Give the server's address: an https address, such as https://mcp.example.com/mcp.");
  if (url.hash || secretInAddress(url.href)) {
    throw new Plain("Give the address without a key, a password or anything secret in it: the person gives a key or signs in on the app's own screen, never in chat.");
  }
  const there = servers.find((s) => sameServer(s.url, url.href));
  if (there) throw new Plain(`The person added this server already, as ${JSON.stringify(there.name)}: list_mcp_servers says how it stands.`);
  return { kind: "mcp proposal", address: url.href, why };
}
