import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { testEngine } from "./engine.ts";

export const SOURCES = [process.env.YAE_SOURCES, path.join(import.meta.dirname, "../../../yourcanvas-gallery/sources")]
  .find((folder): folder is string => folder !== undefined && existsSync(folder));

export function sourceOperations(folder = SOURCES!): Array<Record<string, unknown>> {
  return readdirSync(folder).filter((p) => existsSync(path.join(folder, p, "source.json"))).flatMap((p) => {
    const source = JSON.parse(readFileSync(path.join(folder, p, "source.json"), "utf8")).id as string;
    const ops = path.join(folder, p, "operations");
    if (!existsSync(ops)) return [];
    return readdirSync(ops).filter((f) => f.endsWith(".json")).map((f) => {
      const op = JSON.parse(readFileSync(path.join(ops, f), "utf8"));
      return { source, id: op.id, title: op.title, description: op.description, effect: op.effect, digest: `digest-${source}-${op.id}`, input: op.input, output: op.output, on: [] };
    });
  });
}

const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const list = (item: Record<string, unknown>) => ({ type: "array", items: object(item) });
const op = (source: string, id: string, title: string, input: object, output: object, effect = "read") =>
  ({ source, id, title, description: title, effect, digest: `digest-${source}-${id}`, input, output, on: [] });
export const OPERATIONS = [
  op("weather", "forecast.now", "The weather now",
    object({ lat: { type: "number", minimum: -90, maximum: 90 }, lon: { type: "number", minimum: -180, maximum: 180 } }),
    object({ at: { type: "string" }, temperature: { type: "number" }, humidity: { type: "number" } })),
  op("places", "place.lookup", "Look up a place", object({ name: { type: "string", minLength: 1 } }), object({ places: list({ name: { type: "string" } }) })),
  op("gmail", "inbox.list", "List inbox", object({}), object({ items: list({ id: { type: "string" }, subject: { type: "string" }, unread: { type: "boolean" } }) })),
  op("gmail", "mail.send", "Send a mail", object({ to: { type: "string" } }), object({}), "action"),
  op("feeds", "items.list", "The newest items", object({ limit: { type: "integer", minimum: 1, maximum: 50 } }, []), object({ items: list({ title: { type: "string" }, published: { type: ["string", "null"] } }) })),
  op("reddit", "feed.list", "List a feed",
    object({ subreddit: { type: "string", pattern: "^[A-Za-z0-9_]{2,21}$" }, sort: { enum: ["hot", "new", "top", "rising"] }, limit: { type: "integer", minimum: 1, maximum: 100 } }, ["limit"]),
    object({ items: list({ title: { type: "string" }, score: { type: ["number", "null"] } }) })),
  op("x", "home.list", "List your timeline", object({ limit: { type: "integer", minimum: 1, maximum: 100 } }), object({ items: list({ text: { type: "string" }, name: { type: "string" } }) })),
];

const FILES = path.join(import.meta.dirname, "../fixtures/widgets");
export const WIDGETS: Record<string, any> = Object.fromEntries(readdirSync(FILES).filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(readFileSync(path.join(FILES, f), "utf8"))).map((w) => [w.id, w]));

export const FEED = "https://nos.nl/feeds/nieuws.xml";
export const ACCOUNTS = {
  weather: { id: "acc-weather", source: "weather", name: "Weather", settings: {}, addedAt: "2026-11-20T10:00:00.000Z" },
  gmail: { id: "acc-gmail", source: "gmail", name: "anna@example.com", settings: {}, addedAt: "2026-11-20T10:00:00.000Z" },
  feeds: { id: "acc-feed", source: "feeds", name: "nos.nl", settings: { feed: FEED }, addedAt: "2026-11-20T10:00:00.000Z" },
  reddit: { id: "acc-reddit", source: "reddit", name: "u/anna", settings: {}, addedAt: "2026-11-20T10:00:00.000Z" },
  x: { id: "acc-x", source: "x", name: "@anna", settings: {}, addedAt: "2026-11-20T10:00:00.000Z" },
};

export async function withWidgets(t: TestContext, operations: unknown[] = OPERATIONS) {
  const e = await testEngine(t);
  const ce = e.connectionEngine;
  ce.accounts.push(...structuredClone(Object.values(ACCOUNTS)));
  ce.operations.push(...structuredClone(operations).map((o: any) => ({ ...o, on: ce.accounts.filter((a: any) => a.source === o.source).map((a: any) => a.id) })));
  await e.listed();
  return e;
}
