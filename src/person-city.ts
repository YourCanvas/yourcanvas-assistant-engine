import { Invalid } from "@yourcanvas/protocol/widget/errors";
import { sealerOf } from "./at-rest.ts";
import type { Store } from "./store.ts";

const MOST = 100;

export function personCity(db: Store) {
  const sealer = sealerOf(db);
  return {
    get(): string | null {
      return sealer.out("person_city", "city", (db.prepare("select city from person_city where id = 1").get() as { city: string | null } | undefined)?.city ?? null);
    },
    set(given: string | null): string | null {
      const city = given === null ? null : given.trim();
      if (city !== null && ([...city].length < 1 || [...city].length > MOST || /[\p{Cc}\u2028\u2029]/u.test(city))) {
        throw new Invalid(`A city is one line of 1 to ${MOST} characters.`, { code: "city invalid", max: MOST });
      }
      db.prepare("insert into person_city (id, city) values (1, ?) on conflict (id) do update set city = excluded.city").run(sealer.in("person_city", "city", city));
      return city;
    },
  };
}
