import type { Store } from "./store.ts";

export interface AccountSources {
  seen(accounts: unknown): void;
  of(account: string): string | undefined;
}

export function accountSources(db: Store): AccountSources {
  return {
    seen(accounts) {
      if (!Array.isArray(accounts) || !db.isOpen) return;
      const keep = db.prepare("insert into account_sources (account, source) values (?, ?) on conflict (account) do update set source = excluded.source where source != excluded.source");
      for (const a of accounts) if (typeof a?.id === "string" && typeof a?.source === "string") keep.run(a.id, a.source);
    },
    of(account) {
      return (db.prepare("select source from account_sources where account = ?").get(account) as { source: string } | undefined)?.source;
    },
  };
}
