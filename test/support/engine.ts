import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { openStream, request, type Answer } from "../../src/command-socket.ts";
import type { Resolve } from "../../src/model-address.ts";
import { startEngine, type Engine } from "../../src/engine.ts";
import type { Harness } from "../../src/driver.ts";
import type { Starter } from "../../src/starter.ts";
import { startStandInConnectionEngine } from "../stand-ins/connection-engine.ts";
import { standInImage, standInStarter } from "../stand-ins/starter.ts";
import { noVendorSecret, REFRESH_PATHS, startStandInVendor, type StandInVendor } from "../stand-ins/vendor.ts";
import { command, type Said } from "../../src/words.ts";
import { socketFolder } from "@yourcanvas/protocol/socket-folder";
import { testClock } from "./clock.ts";
import { checkAnswer } from "./interface.ts";

function makeTempHome(bytes?: number): { home: string; remove: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), "yae-"));
  const home = bytes === undefined ? root : path.join(root, "h".repeat(bytes - Buffer.byteLength(root) - 1));
  if (bytes !== undefined) mkdirSync(home, { mode: 0o700 });
  return {
    home,
    remove: () => [root, socketFolder("assistant engine", home)].forEach((folder) => rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })),
  };
}

export function tempHome(t: TestContext, bytes?: number): string {
  const { home, remove } = makeTempHome(bytes);
  t.after(remove);
  return home;
}

export function inZone(t: TestContext, zone: string): void {
  const before = process.env.TZ;
  process.env.TZ = zone;
  t.after(() => {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  });
}

export async function testEngine(t: TestContext, { agentVm, image, fetch, agentVms, before, key, introduction = true, homeBytes, startAt, frontDoor, resolve }: { agentVm?: { starter: Starter; image: string }; image?: string; fetch?: (harness: Harness) => Promise<void>; agentVms?: number; before?: (home: string, vendor: StandInVendor) => void; key?: Buffer; introduction?: boolean; homeBytes?: number; startAt?: number; frontDoor?: string; resolve?: Resolve } = {}) {
  const { home, remove } = makeTempHome(homeBytes);
  const clock = testClock(startAt);
  const connectionEngine = await startStandInConnectionEngine({ now: clock.now });
  const vendor = await startStandInVendor({ now: clock.now });
  const starter = standInStarter();
  const operatorLog: string[] = [];
  let engine: Engine | undefined;
  t.after(async () => {
    try {
      try {
        await engine?.stop();
      } finally {
        try {
          await starter.stopAll();
        } finally {
          await Promise.allSettled([vendor.close(), connectionEngine.close()]);
        }
      }
      for (const line of operatorLog) noVendorSecret(line, "the operator's log");
    } finally {
      remove();
    }
  });
  before?.(home, vendor);
  const start = () =>
    startEngine({
      home,
      clock,
      addresses: {
        connectionEngine: connectionEngine.url,
        vendors: { anthropic: vendor.url, openai: vendor.url, openrouter: vendor.url, go: vendor.url, free: vendor.url, own: vendor.url },
        refresh: { anthropic: vendor.url + REFRESH_PATHS["claude code"], openai: vendor.url + REFRESH_PATHS.codex, go: vendor.url + REFRESH_PATHS.opencode },
        agentVm: agentVm ?? { starter, image: image ?? standInImage(), ...(fetch ? { fetch } : {}) },
        ...(frontDoor ? { frontDoor } : {}),
        ...(resolve ? { resolve } : {}),
      },
      log: (line) => operatorLog.push(line),
      ...(agentVms ? { agentVms } : {}),
      ...(key ? { key } : {}),
    });
  engine = await start();
  return {
    home,
    clock,
    connectionEngine,
    vendor,
    starter,
    operatorLog,
    async command(...args: string[]): Promise<Said> {
      const said = await command(home, args, process.cwd(), async (name, input) => checkAnswer(name, await request(home, name, input)));
      if (introduction && said.ok && args[0] === "sign-in" && args[1] === "take") {
        const got = checkAnswer("default.get", await request(home, "default.get", {}));
        if (got.ok && (got.data as { harness: unknown }).harness === null) await this.useHarness(args.slice(2, -1).join(" ") as Harness);
      }
      return said;
    },
    async useHarness(harness: Harness) {
      const set = checkAnswer("default.set", await request(home, "default.set", { harness }));
      if (!set.ok) throw new Error(`default.set: ${JSON.stringify(set)}`);
    },
    async listed() {
      const got = checkAnswer("key.get", await request(home, "key.get", {}));
      if (!got.ok) throw new Error(`key.get: ${JSON.stringify(got)}`);
      const { id, publicKey } = got.data as { id: string; publicKey: string };
      connectionEngine.keys = [...(connectionEngine.keys ?? []).filter((k) => k.id !== id), { id, publicKey, role: "engine" }];
    },
    call: async (name: string, input: object = {}): Promise<Answer> => checkAnswer(name, await request(home, name, input)),
    async events(input: object = {}) {
      const events: any[] = [];
      const stream = await openStream(home, "events", input, (event) => events.push(checkAnswer("event", event)));
      t.after(() => stream.stop());
      return { ...stream, answer: checkAnswer("events", stream.answer), events };
    },
    async restart() {
      await engine?.stop();
      engine = undefined;
      engine = await start();
    },
    async stop() {
      await engine?.stop();
      engine = undefined;
    },
    async start() {
      engine = await start();
    },
  };
}

export async function until(check: () => boolean | Promise<boolean>, what = "the engine"): Promise<void> {
  const end = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Waited 5 seconds for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
