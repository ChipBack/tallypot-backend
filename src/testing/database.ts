import { PGlite, type Transaction } from "@electric-sql/pglite";
import type { Database, Queryable } from "../database/database.ts";

/** A real Postgres engine that runs inside the test process. */
export function createTestDatabase(): Database & { reset(): Promise<void> } {
  const pglite = new PGlite();
  return {
    ...queryable(pglite),
    transaction: (work) => pglite.transaction((tx) => work(queryable(tx))),
    close: () => pglite.close(),
    reset: async () => {
      await pglite.exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    },
  };
}

function queryable(client: PGlite | Transaction): Queryable {
  return {
    async query<Row>(text: string, values?: unknown[]) {
      if (values) return (await client.query<Row>(text, values)).rows;
      return ((await client.exec(text)).at(-1)?.rows ?? []) as Row[];
    },
  };
}
