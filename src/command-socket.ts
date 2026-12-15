import { existsSync, readFileSync, unlinkSync } from "node:fs";
import net from "node:net";
import { Ajv, type ValidateFunction } from "ajv";
import { answerOf, Plain, type ErrorKind } from "@yourcanvas/protocol/widget/errors";
import { homePaths, ownSocketFolder } from "./home.ts";
import { TASK_SCHEMA } from "@yourcanvas/protocol/widget/tasks";

export const INTERFACE = JSON.parse(readFileSync(new URL(import.meta.resolve("@yourcanvas/protocol/contracts/interface.json")), "utf8"));
export const CODES_SCHEMA = JSON.parse(readFileSync(new URL(import.meta.resolve("@yourcanvas/protocol/contracts/codes.json")), "utf8"));

export type Answer = { ok: true; data: unknown } | { ok: false; error: { kind: ErrorKind; message?: string; code?: string; [value: string]: unknown } };

export type Commands = Record<string, (input: any) => Promise<unknown>>;

export type Streams = Record<string, (input: any, send: (event: unknown) => void, closed: AbortSignal) => Promise<unknown>>;

const MAX_REQUEST = 17 << 20;

const ajv = new Ajv({ strict: false, useDefaults: true, allErrors: false });
ajv.addSchema(TASK_SCHEMA);
ajv.addSchema({ ...CODES_SCHEMA, $id: new URL("codes.json", INTERFACE.$id).href });
ajv.addSchema(INTERFACE);
const inputs = new Map<string, ValidateFunction>(
  Object.keys(INTERFACE.commands).map((name) => [name, ajv.compile({ $ref: `${INTERFACE.$id}#/commands/${name.replace(/~/g, "~0").replace(/\//g, "~1")}/input` })]),
);

function canConnect(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const c = net.connect(socket, () => (c.end(), resolve(true)));
    c.on("error", () => resolve(false));
  });
}

const refusal = (kind: ErrorKind, message: string): Answer => ({ ok: false, error: { kind, message } });

function parse(line: string, known: string[]): { name: string; input: object } | Answer {
  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    return refusal("bad request", "The request is not JSON.");
  }
  const { command: name, input = {} } = (request ?? {}) as { command?: unknown; input?: unknown };
  if (typeof name !== "string" || !known.includes(name)) {
    return refusal("bad request", `There is no command ${JSON.stringify(name ?? "")}. The commands are: ${known.join(", ")}.`);
  }
  const check = inputs.get(name)!;
  if (!check(input)) {
    const [error] = check.errors!;
    return refusal("bad request", `The input of ${name} does not match its schema: ${error.instancePath || "the input"} ${error.message}.`);
  }
  return { name, input: input as object };
}

export async function serveCommands(socket: string, { commands, streams }: { commands: Commands; streams: Streams }, log: (line: string) => void): Promise<{ close(): Promise<void> }> {
  const known = Object.keys(INTERFACE.commands);
  for (const name of known) if (!Object.hasOwn(commands, name) && !Object.hasOwn(streams, name)) throw new Error(`the command ${name} has no handler`);
  if (existsSync(socket)) {
    if (await canConnect(socket)) throw new Plain("Another engine is already running with this home.");
    unlinkSync(socket);
  }
  const failed = (name: string, error: unknown): Answer => {
    if (error instanceof Plain) return { ok: false, error: answerOf(error) };
    log(`internal error in ${name}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    return { ok: false, error: { kind: "internal", code: "internal", where: "assistant engine" } };
  };
  const open = new Set<net.Socket>();
  const server = net.createServer((conn) => {
    open.add(conn);
    const closed = new AbortController();
    conn.on("close", () => (open.delete(conn), closed.abort()));
    let buffer = "";
    conn.setEncoding("utf8");
    conn.on("error", () => {});
    conn.on("data", async (chunk: string) => {
      const from = buffer.length;
      buffer += chunk;
      if (buffer.length > MAX_REQUEST) return void conn.destroy();
      const end = buffer.indexOf("\n", from);
      if (end < 0) return;
      conn.removeAllListeners("data");
      const request = parse(buffer.slice(0, end), known);
      if ("ok" in request) return void conn.end(`${JSON.stringify(request)}\n`);
      const write = (value: unknown) => {
        if (!closed.signal.aborted && conn.writable) conn.write(`${JSON.stringify(value)}\n`);
      };
      if (Object.hasOwn(streams, request.name)) {
        conn.resume(); // a paused stream never emits end: the client may write nothing more, and its end closes the stream
        try {
          const events: unknown[] = [];
          let answered = false;
          const send = (event: unknown) => (answered ? write(event) : events.push(event));
          write({ ok: true, data: await streams[request.name](request.input, send, closed.signal) });
          answered = true;
          events.forEach(write);
        } catch (error) {
          conn.end(`${JSON.stringify(failed(request.name, error))}\n`);
        }
        return;
      }
      let answer: Answer;
      try {
        answer = { ok: true, data: await commands[request.name](request.input) };
      } catch (error) {
        answer = failed(request.name, error);
      }
      conn.end(`${JSON.stringify(answer)}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  return {
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const conn of open) conn.destroy();
    }),
  };
}

const notRunning = () => new Plain("The engine is not running with this home.");

const unreached = (error: NodeJS.ErrnoException) => (error.code === "ENOENT" || error.code === "ECONNREFUSED" ? notRunning() : error);

export function request(home: string, command: string, input: object = {}): Promise<Answer> {
  const socket = homePaths(home).socket;
  return new Promise((resolve, reject) => {
    if (!ownSocketFolder(home)) return reject(notRunning());
    let reply = "";
    const conn = net.connect(socket, () => conn.write(`${JSON.stringify({ command, input })}\n`));
    conn.setEncoding("utf8");
    conn.on("data", (chunk: string) => (reply += chunk));
    conn.on("error", (error: NodeJS.ErrnoException) => reject(unreached(error)));
    conn.on("end", () => {
      try {
        resolve(JSON.parse(reply));
      } catch {
        reject(new Plain("The engine gave no answer."));
      }
    });
  });
}

export function openStream(home: string, command: string, input: object, event: (event: any) => void): Promise<{ answer: Answer; stop(): void; ended: Promise<void> }> {
  const socket = homePaths(home).socket;
  return new Promise((resolve, reject) => {
    if (!ownSocketFolder(home)) return reject(notRunning());
    let buffer = "";
    let answered = false;
    let end!: () => void;
    const ended = new Promise<void>((done) => (end = done));
    const conn = net.connect(socket, () => conn.write(`${JSON.stringify({ command, input })}\n`));
    conn.setEncoding("utf8");
    conn.on("data", (chunk: string) => {
      buffer += chunk;
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const line = JSON.parse(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
        if (answered) event(line);
        else {
          answered = true;
          resolve({ answer: line, stop: () => conn.end(), ended });
        }
      }
    });
    conn.on("error", (error: NodeJS.ErrnoException) => void (answered || reject(unreached(error))));
    conn.on("close", () => {
      end();
      if (!answered) reject(new Plain("The engine gave no answer."));
    });
  });
}
