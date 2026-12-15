import { Invalid } from "@yourcanvas/protocol/widget/errors";
import { sealerOf } from "./at-rest.ts";
import type { Store } from "./store.ts";

function personName(given: string | null): string | null {
  if (given === null) return null;
  const name = given.trim();
  const length = [...name].length;
  if (length < 1 || length > 40 || /[\p{Cc}\u2028\u2029]/u.test(name)) throw new Invalid("A name is one line of 1 to 40 characters.", { code: "name invalid", max: 40 });
  return name;
}

export function personNames(db: Store, now: () => number, changed: () => void) {
  const sealer = sealerOf(db);
  return {
    get(): string | null {
      return sealer.out("person_name", "name", (db.prepare("select name from person_name where id = 1").get() as { name: string | null } | undefined)?.name ?? null);
    },
    set(given: string | null): string | null {
      const name = personName(given);
      db.prepare(`insert into person_name (id, name, changed_at, changes) values (1, ?, ?, 1)
                  on conflict (id) do update set name = excluded.name, changed_at = excluded.changed_at, changes = changes + 1`).run(sealer.in("person_name", "name", name), now());
      changed();
      return name;
    },
  };
}
