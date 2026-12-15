import { BundleRefused, makeShared, readShared } from "@yourcanvas/protocol/bundle";
import type { LoadedPackage } from "@yourcanvas/protocol/format";
import { chars } from "@yourcanvas/protocol/memory";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import type { CatalogueEntry } from "@yourcanvas/protocol/widget";
import { NotFound } from "./errors.ts";
import { sealerOf } from "./at-rest.ts";
import type { Store } from "./store.ts";

type SourceState = "waiting" | "added" | "declined";

export interface SourceProposal {
  id: number;
  source: string;
  why: string;
  written?: true;
  state: SourceState;
  from: { task: string; run: number };
  at: number;
  settledAt: number | null;
}

export function factsOf(entry: CatalogueEntry) {
  return {
    id: entry.id, name: entry.name, kind: entry.kind, ...(entry.countries ? { countries: entry.countries } : {}), signIn: entry.kind !== "open",
    operations: entry.operations.map((o) => ({ title: o.title, effect: o.effect, ...(o.sends === undefined ? {} : { sends: o.sends }) })),
  };
}

export function factsOfPackage(pkg: LoadedPackage) {
  return {
    id: pkg.source.id, name: pkg.source.name, kind: pkg.kind, ...(pkg.source.countries ? { countries: pkg.source.countries } : {}), signIn: pkg.kind !== "open",
    operations: pkg.operations.map((o) => ({ title: o.manifest.title, effect: o.manifest.effect, ...("sends" in o.manifest && o.manifest.sends !== undefined ? { sends: o.manifest.sends as string } : {}) })),
  };
}

const SHARED_NAME = /^(source\.json|operations\/[^/]+\.json|words\.[^/]+\.json)$/;

export function sharedOfWritten(files: unknown): { file: string; id: string; pkg: LoadedPackage } {
  if (files === null || typeof files !== "object" || Array.isArray(files) || !Object.keys(files).length) {
    throw new Plain("Give files: { \"source.json\": {...}, \"operations/<id>.json\": {...} }, each file's JSON.");
  }
  const given = new Map<string, Buffer>();
  for (const [name, value] of Object.entries(files)) {
    if (!SHARED_NAME.test(name)) throw new Plain(`${name} is no file of a source: a source holds source.json, operations/<id>.json and words.<tag>.json.`);
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Plain(`Give ${name} as its JSON object.`);
    given.set(name, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8"));
  }
  const id = (files as Record<string, { id?: unknown }>)["source.json"]?.id;
  if (typeof id === "string" && id.startsWith("imported.")) throw new Plain("Give the source its own id, without imported.: the app adds that when the person imports it.");
  try {
    const file = makeShared(given).toString("utf8");
    const shared = readShared(Buffer.from(file, "utf8"));
    return { file, id: shared.id, pkg: shared.pkg };
  } catch (error) {
    if (error instanceof BundleRefused) throw new Plain(`The source does not pass the check: ${error.message}. Fix it and propose it again.`);
    throw error;
  }
}

const MOST_FOUND = 5;
const MOST_WORDS = 200;
const MOST_WHY = 300;

const wordsOf = (text: string) => text.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);

const matches = (looked: string, word: string) => looked === word || (looked.length >= 3 && (word.startsWith(looked) || (word.length >= 4 && looked.startsWith(word))));

export interface ServerEntry { id: string; name: string; address: string; about: string; added: boolean }

export function findIn(catalogue: CatalogueEntry[], words: unknown, servers: ServerEntry[] = []) {
  const looked = typeof words === "string" && words.length <= MOST_WORDS ? [...new Set(wordsOf(words))] : [];
  if (!looked.length) throw new Plain("Give a few words to look for, such as a site's or service's name or what it shows.");
  const scored = catalogue.map((entry, at) => {
    const own = wordsOf(`${entry.id} ${entry.name}`);
    const titles = wordsOf(entry.operations.map((o) => o.title).join(" "));
    const score = looked.reduce((sum, w) => sum + (own.some((o) => matches(w, o)) ? 2 : titles.some((t) => matches(w, t)) ? 1 : 0), 0);
    return { entry, at, score };
  });
  const sources = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score || a.at - b.at).slice(0, MOST_FOUND).map(({ entry }) => ({
    id: entry.id, name: entry.name, kind: entry.kind, ...(entry.countries ? { countries: entry.countries } : {}),
    reads: entry.operations.filter((o) => o.effect === "read").map((o) => o.title), added: entry.added, signIn: entry.kind !== "open",
  }));
  const found = servers.filter((s) => looked.some((w) => wordsOf(`${s.id} ${s.name} ${s.about}`).some((o) => matches(w, o)))).slice(0, MOST_FOUND).map((s) => ({
    id: s.id, name: s.name, kind: "mcp server" as const, address: s.address, about: s.about, added: s.added,
  }));
  const mcp = found.length ? { mcpServers: found, mcpNote: "An MCP server is added as one of the person's MCP servers: suggest one with propose_mcp_server and its address, never with propose_source." } : {};
  return sources.length || found.length ? { sources, ...mcp } : { sources, note: "No source in the list matches these words. Try other words; if none fits, tell the person it is not in the list." };
}

interface SourceProposals {
  propose(catalogue: CatalogueEntry[], args: Record<string, unknown>, from: { task: string; run: number }, servers?: ServerEntry[]): SourceProposal;
  proposeWritten(args: Record<string, unknown>, from: { task: string; run: number }): { proposal: SourceProposal; pkg: LoadedPackage };
  fileOf(id: number): string | undefined;
  addedWritten(id: number, have: (file: string) => Promise<string>): Promise<SourceProposal>;
  get(id: number): SourceProposal | undefined;
  waiting(): SourceProposal[];
  added(id: number, catalogue: CatalogueEntry[]): SourceProposal;
  settle(catalogue: CatalogueEntry[]): void;
  declined(id: number): SourceProposal;
  untold(task: string): SourceProposal[];
  told(ids: number[]): void;
}

type Row = { id: number; source: string; why: string; state: SourceState; from_task: string; from_run: number; at: number; settled_at: number | null; file: string | null };
const toProposalPlain = (r: Row): SourceProposal => ({
  id: r.id, source: r.source, why: r.why, ...(r.file === null ? {} : { written: true as const }), state: r.state, from: { task: r.from_task, run: r.from_run }, at: r.at, settledAt: r.settled_at,
});

export const whyOf = (why: unknown) => {
  if (typeof why !== "string" || !/\S/.test(why) || chars(why) > MOST_WHY || /[\r\n]/.test(why)) {
    throw new Plain(`Give why in one sentence of at most ${MOST_WHY} characters, on one line.`);
  }
  return why.trim();
};

export function sourceProposals(db: Store, now: () => number, changed: () => void): SourceProposals {
  const sealer = sealerOf(db);
  const toProposal = (r: Row) => toProposalPlain({ ...r, why: sealer.out("source_proposals", "why", r.why) });
  const get = (id: number) => {
    const row = db.prepare("select * from source_proposals where id = ?").get(id) as Row | undefined;
    return row && toProposal(row);
  };
  const known = (id: number) => {
    const found = get(id);
    if (!found) throw new NotFound(`There is no source proposal ${id}.`);
    return found;
  };
  const settle = (id: number, state: SourceState) => {
    db.prepare("update source_proposals set state = ?, settled_at = ? where id = ? and state = 'waiting'").run(state, now(), id);
    changed();
    return known(id);
  };
  const fileOf = (id: number) => sealer.out("source_proposals", "file", (db.prepare("select file from source_proposals where id = ?").get(id) as { file: string | null } | undefined)?.file ?? null) ?? undefined;
  const waiting = () => (db.prepare("select * from source_proposals where state = 'waiting' order by id").all() as unknown as Row[]).map(toProposal);
  return {
    propose(catalogue, { source, why }, from, servers = []) {
      if (typeof source !== "string" || !source) throw new Plain("Give the source's id, as find_source gives it.");
      whyOf(why);
      const server = servers.find((s) => s.id === source);
      if (server) throw new Plain(`${server.name} is an MCP server, not a source: suggest it with propose_mcp_server and its address, ${server.address}.`);
      const entry = catalogue.find((e) => e.id === source);
      if (!entry) throw new Plain(`There is no source ${source} in the list: find one with find_source.`);
      if (entry.added) throw new Plain(`The source ${source} is added already: the person can use it now.`);
      const open = db.prepare("select id from source_proposals where source = ? and state = 'waiting'").get(source) as { id: number } | undefined;
      if (open) throw new Plain(`Source proposal ${open.id} for ${source} waits already for the person's answer.`);
      const row = db.prepare("insert into source_proposals (source, why, state, from_task, from_run, at) values (?, ?, 'waiting', ?, ?, ?) returning *")
        .get(source, sealer.in("source_proposals", "why", whyOf(why)), from.task, from.run, now()) as Row;
      changed();
      return toProposal(row);
    },
    proposeWritten({ files, why }, from) {
      const said = whyOf(why);
      const { file, id, pkg } = sharedOfWritten(files);
      const open = db.prepare("select id from source_proposals where source = ? and state = 'waiting'").get(id) as { id: number } | undefined;
      if (open) throw new Plain(`Source proposal ${open.id} of ${id} waits already for the person: they import it or say no first.`);
      const row = db.prepare("insert into source_proposals (source, why, state, from_task, from_run, at, file) values (?, ?, 'waiting', ?, ?, ?, ?) returning *")
        .get(id, sealer.in("source_proposals", "why", said), from.task, from.run, now(), sealer.in("source_proposals", "file", file)) as Row;
      changed();
      return { proposal: toProposal(row), pkg };
    },
    fileOf,
    async addedWritten(id, have) {
      const p = known(id);
      const file = fileOf(id);
      if (!file) throw new Plain(`Source proposal ${p.id} is from the list: say so with source-proposal.added.`, "refused");
      if (p.state === "added") return p;
      if (p.state === "declined") throw new Plain(`Source proposal ${p.id} was declined: the assistant may propose the source again.`, "refused", { code: "source proposal declined" });
      if ((await have(file)) !== "same") {
        throw new Plain(`The connection engine does not have this copy of ${p.source} imported: import it there first, then say so again.`, "refused", { code: "source not added", source: p.source });
      }
      return settle(p.id, "added");
    },
    get,
    waiting,
    added(id, catalogue) {
      const p = known(id);
      if (p.written) throw new Plain(`Source proposal ${p.id} is a source the assistant wrote: it is added once the connection engine has its copy imported.`, "refused");
      if (p.state === "added") return p;
      if (p.state === "declined") throw new Plain(`Source proposal ${p.id} was declined: the assistant may propose the source again.`, "refused", { code: "source proposal declined" });
      if (!catalogue.some((e) => e.id === p.source && e.added)) {
        throw new Plain(`The connection engine does not list the source ${p.source} as added: add it there first, then say so again.`, "refused", { code: "source not added", source: p.source });
      }
      return settle(p.id, "added");
    },
    settle(catalogue) {
      for (const p of waiting()) if (!p.written && catalogue.some((e) => e.id === p.source && e.added)) settle(p.id, "added");
    },
    declined(id) {
      const p = known(id);
      if (p.state === "declined") return p;
      if (p.state === "added") throw new Plain(`Source proposal ${p.id} was added already: remove the source on the Sources screen.`, "refused", { code: "source proposal added" });
      return settle(p.id, "declined");
    },
    untold(task) {
      return (db.prepare("select * from source_proposals where from_task = ? and state = 'added' and told = 0 order by id").all(task) as unknown as Row[]).map(toProposal);
    },
    told(ids) {
      for (const id of ids) db.prepare("update source_proposals set told = 1 where id = ?").run(id);
    },
  };
}
