import { isTimeZone } from "@yourcanvas/protocol/format/templates";
import { Invalid } from "@yourcanvas/protocol/widget/errors";
import { sealerOf } from "./at-rest.ts";
import type { Store } from "./store.ts";

export function personZone(db: Store) {
  const sealer = sealerOf(db);
  let kept: string | null | undefined;
  const stored = (): string | null =>
    kept !== undefined ? kept : (kept = sealer.out("person_zone", "zone", (db.prepare("select zone from person_zone where id = 1").get() as { zone: string | null } | undefined)?.zone ?? null));
  return {
    get: stored,
    now: (): string => stored() ?? Temporal.Now.timeZoneId(),
    set(given: string, ifUnset = false): string {
      if (typeof given !== "string" || given.length > 60 || !isTimeZone(given)) throw new Invalid("A time zone is an IANA name, such as Europe/Amsterdam.", { code: "zone invalid" });
      const zone = Temporal.Instant.fromEpochMilliseconds(0).toZonedDateTimeISO(given).timeZoneId;
      const was = stored();
      if (was !== null && (ifUnset || was === zone)) return was;
      db.prepare("insert into person_zone (id, zone) values (1, ?) on conflict (id) do update set zone = excluded.zone").run(sealer.in("person_zone", "zone", zone));
      kept = zone;
      return zone;
    },
  };
}

export const taskZone = (task: { when: "by hand" | { timeZone: string } } | undefined, person: string): string =>
  task && task.when !== "by hand" ? task.when.timeZone : person;
