import http from "node:http";
import net from "node:net";
import { rmSync } from "node:fs";

export interface Address {
  host: string;
  port: number;
}

export interface Asked extends Address {
  allowed: boolean;
}

const NOT_AN_ADDRESS: Address = { host: "", port: 0 };

interface FilterOptions {
  socket: string;
  allow: Address[];
  asked: (asked: Asked) => void;
}

export interface Filter {
  close(): Promise<void>;
}

const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function parse(host: string, port: string): Address | undefined {
  const name = host.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  const number = Number(port);
  if (!/^\d{1,5}$/.test(port) || number < 1 || number > 65535) return undefined;
  if (net.isIP(name) === 0 && (name.length > 253 || !HOST.test(name))) return undefined;
  return { host: name, port: number };
}

export function addressOf(url: string): Address {
  const u = new URL(url);
  const address = parse(u.hostname, u.port || (u.protocol === "https:" ? "443" : "80"));
  if (!address) throw new Error(`not an address: ${u.host}`);
  return address;
}

export async function startFilter({ socket, allow, asked }: FilterOptions): Promise<Filter> {
  const allowed = (a: Address) => allow.some((x) => x.host === a.host && x.port === a.port);
  const open = new Set<net.Socket>();
  const track = (s: net.Socket) => (open.add(s), s.once("close", () => open.delete(s)));
  const ask = (a: Address | undefined): boolean => {
    const ok = a !== undefined && allowed(a);
    asked({ ...(a ?? NOT_AN_ADDRESS), allowed: ok });
    return ok;
  };

  const server = http.createServer((req, res) => {
    let target: Address | undefined;
    let url: URL | undefined;
    try {
      url = new URL(req.url ?? "");
      target = url.protocol === "http:" ? parse(url.hostname, url.port || "80") : undefined;
    } catch {
      target = undefined;
    }
    if (!ask(target) || !url || !target) {
      res.writeHead(403, { "content-type": "text/plain" }).end("Refused by the agent VM's filter.\n");
      return;
    }
    const headers = { ...req.headers };
    for (const name of ["proxy-authorization", "proxy-connection"]) delete headers[name];
    const up = http.request({ host: target.host, port: target.port, method: req.method, path: url.pathname + url.search, headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    up.on("socket", track);
    up.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502, { "content-type": "text/plain" }).end("The agent VM's filter could not reach it.\n")));
    req.pipe(up);
  });
  server.on("connection", track);

  server.on("connect", (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    const m = /^(\[[^\]]*\]|[^:]+):(\d+)$/.exec(req.url ?? "");
    const target = m ? parse(m[1], m[2]) : undefined;
    if (!ask(target) || !target) return void client.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
    let established = false;
    const up = net.connect(target.port, target.host, () => {
      established = true;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) up.write(head);
      up.pipe(client).pipe(up);
    });
    track(up);
    up.on("error", () => (established ? client.destroy() : client.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n")));
    up.on("close", () => established && client.destroy());
    client.on("error", () => up.destroy());
    client.on("close", () => up.destroy());
  });

  rmSync(socket, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
        for (const s of open) s.destroy();
        rmSync(socket, { force: true });
      }),
  };
}
