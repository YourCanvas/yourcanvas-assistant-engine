import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { DRIVERS, harnessName, type Harness, type SignIn } from "./driver.ts";
import { Invalid } from "@yourcanvas/protocol/widget/errors";
import { homePaths } from "./home.ts";
import { record } from "./providers/values.ts";
import { readSealed, sealedPath, writeSealed, writeWhole } from "@yourcanvas/protocol/sealed";

export const isKey = (harness: Harness, signIn: object): boolean => DRIVERS[harness].signIn.isKey(signIn);

export interface SignIns {
  take(harness: Harness, given: unknown): void;
  get(harness: Harness): SignIn | undefined;
  inUse(harness: Harness): SignIn | undefined;
  replace(harness: Harness, signIn: SignIn): void;
  remove(harness: Harness): void;
}

export function signIns(home: string, { now, changed, key }: { now: () => number; changed: () => void; key?: Buffer }): SignIns {
  const write = (harness: Harness, signIn: object) => {
    const target = homePaths(home).signIn(harness);
    const text = `${JSON.stringify(signIn, null, 2)}\n`;
    if (key) writeSealed(target, key, text);
    else writeWhole(target, text);
    changed();
  };
  const self: SignIns = {
    take(harness, given) {
      const shape = DRIVERS[harness].signIn;
      const kept = record(given) && shape.keep(record(given)!);
      if (!kept) throw new Invalid(`That is not a sign-in of ${harnessName(harness)}: it needs ${shape.needs}.`, { code: "harness sign-in invalid", harness, detail: `it needs ${shape.needs}` });
      write(harness, { ...kept, renewed: new Date(now()).toISOString() });
    },
    replace: write,
    remove(harness) {
      const file = homePaths(home).signIn(harness);
      rmSync(file, { force: true });
      rmSync(sealedPath(file), { force: true });
      changed();
    },
    inUse(harness) {
      return self.get(harness) ?? DRIVERS[harness].signIn.none;
    },
    get(harness) {
      let text: string;
      try {
        text = key ? readSealed(homePaths(home).signIn(harness), key) : readFileSync(homePaths(home).signIn(harness), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`the kept sign-in of ${harnessName(harness)} is not JSON`);
      }
    },
  };
  return self;
}

export function tokenLike(like: string): string {
  const kind = /^sk-ant-[a-z]+\d+-|^sk-or-v\d+-|^sk-(?:proj-|svcacct-|admin-)?|^oc_sk_/.exec(like)?.[0] ?? "";
  const length = Math.max(like.length - kind.length, 43);
  return kind + randomBytes(length).toString("base64url").slice(0, length);
}

export const YEAR = 365 * 24 * 3600_000;

export function claimsOf(jwt: string | undefined): Record<string, unknown> {
  try {
    return record(JSON.parse(Buffer.from(jwt?.split(".")[1] ?? "", "base64url").toString("utf8"))) ?? {};
  } catch {
    return {};
  }
}
