// Checked when taken in by its words alone, and again at each dial on every address its name resolves to: a name that
// resolved to an allowed address when taken in may resolve elsewhere later.
import dns from "node:dns";
import type { LookupAddress } from "node:dns";
import net from "node:net";
import { networkInterfaces } from "node:os";

export type Resolve = (hostname: string) => Promise<LookupAddress[]>;
const systemResolve: Resolve = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });

const list = (ranges: Array<[string, number, "ipv4" | "ipv6"]>) => {
  const b = new net.BlockList();
  for (const [at, prefix, type] of ranges) b.addSubnet(at, prefix, type);
  return b;
};
/** Never dialled; link-local is where cloud metadata lives. */
const NEVER = list([["169.254.0.0", 16, "ipv4"], ["fe80::", 10, "ipv6"], ["0.0.0.0", 8, "ipv4"], ["::", 128, "ipv6"]]);
const LOOPBACK = list([["127.0.0.0", 8, "ipv4"], ["::1", 128, "ipv6"]]);
const LOCAL = list([
  ["127.0.0.0", 8, "ipv4"], ["::1", 128, "ipv6"],
  ["10.0.0.0", 8, "ipv4"], ["172.16.0.0", 12, "ipv4"], ["192.168.0.0", 16, "ipv4"], ["fc00::", 7, "ipv6"],
]);

function plain(ip: string): { ip: string; type: "ipv4" | "ipv6" } | undefined {
  let bare = ip.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  // An IPv6 address in the one form a URL writes it (`::ffff:7f00:1` for every spelling of a mapped address).
  if (net.isIPv6(bare)) bare = new URL(`http://[${bare}]`).hostname.slice(1, -1);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(bare);
  const at = hex ? [parseInt(hex[1]!, 16) >> 8, parseInt(hex[1]!, 16) & 255, parseInt(hex[2]!, 16) >> 8, parseInt(hex[2]!, 16) & 255].join(".") : bare;
  const family = net.isIP(at);
  return family === 0 ? undefined : { ip: at, type: family === 4 ? "ipv4" : "ipv6" };
}
const inList = (b: net.BlockList, ip: string) => {
  const p = plain(ip);
  return p !== undefined && b.check(p.ip, p.type);
};

function hostAddresses(): Set<string> {
  const out = new Set<string>();
  for (const all of Object.values(networkInterfaces())) for (const a of all ?? []) out.add(plain(a.address)?.ip ?? a.address);
  return out;
}

export const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");

const portOf = (url: URL) => Number(url.port || (url.protocol === "https:" ? 443 : 80));

const localName = (host: string) => /^localhost$|\.localhost$|\.local$/i.test(host);

export interface ModelAddressGuard {
  wrongWords(url: URL): string | undefined;
  wrongNow(url: URL): Promise<string | undefined>;
  lookup(url: URL): net.LookupFunction;
}

const PLAIN_HTTP = "A model address with http must be on this computer or your home network. Anywhere else it needs https.";
const NOT_THERE = "That model address points at a place the engine never reaches.";
const OWN = "That model address is one of Your Canvas's own. Choose the address of your model.";

export function modelAddressGuard({ own, resolve = systemResolve }: { own: string[]; resolve?: Resolve }): ModelAddressGuard {
  const ownPorts = new Set(own.flatMap((a) => {
    try {
      return [portOf(new URL(a))];
    } catch {
      return [];
    }
  }));
  const wrongAt = (url: URL, ip: string): string | undefined => {
    if (inList(NEVER, ip)) return NOT_THERE;
    const p = plain(ip)?.ip ?? ip;
    if (ownPorts.has(portOf(url)) && (inList(LOOPBACK, ip) || hostAddresses().has(p))) return OWN;
    if (url.protocol === "http:" && !inList(LOCAL, ip)) return PLAIN_HTTP;
    return undefined;
  };
  const guard: ModelAddressGuard = {
    wrongWords(url) {
      if (url.protocol !== "https:" && url.protocol !== "http:") return "A model address starts with https, or http on this computer or your home network.";
      const host = url.hostname.replace(/^\[|\]$/g, "");
      if (net.isIP(plain(host)?.ip ?? "") !== 0) return wrongAt(url, host);
      if (url.protocol === "http:" && !localName(host)) return PLAIN_HTTP;
      if (/^localhost$|\.localhost$/i.test(host)) return wrongAt(url, "127.0.0.1");
      return undefined;
    },
    async wrongNow(url) {
      const words = guard.wrongWords(url);
      if (words !== undefined) return words;
      const host = url.hostname.replace(/^\[|\]$/g, "");
      if (net.isIP(plain(host)?.ip ?? "") !== 0) return undefined;
      let found: LookupAddress[];
      try {
        found = await resolve(host);
      } catch {
        return undefined;
      }
      for (const a of found) {
        const why = wrongAt(url, a.address);
        if (why !== undefined) return why;
      }
      return undefined;
    },
    lookup(url) {
      return ((hostname: string, options: dns.LookupOptions, callback: (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void) => {
        resolve(hostname).then((found) => {
          const why = found.length === 0 ? "not found" : found.map((a) => wrongAt(url, a.address)).find((w) => w !== undefined);
          if (why !== undefined) {
            const error: NodeJS.ErrnoException = new Error(why);
            error.code = "EMODELADDRESS";
            return callback(error, "", 0);
          }
          const wanted = options.family === 4 || options.family === 6 ? found.filter((a) => a.family === options.family) : found;
          const pick = wanted.length ? wanted : found;
          if (options.all) callback(null, pick);
          else callback(null, pick[0]!.address, pick[0]!.family);
        }, (error: NodeJS.ErrnoException) => callback(error, "", 0));
      }) as net.LookupFunction;
    },
  };
  return guard;
}

export const refusedByGuard = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | undefined)?.code === "EMODELADDRESS" ? (error as Error).message : undefined;
