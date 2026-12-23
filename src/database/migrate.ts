import { readdir, readFile } from "node:fs/promises";
import type { Database } from "./database.ts";

const MIGRATIONS = new URL("../../migrations/", import.meta.url);
/** Any fixed number: it stops two copies of the app migrating at once. */
const MIGRATION_LOCK = 7_265_001;

/** Runs the SQL files that have not run yet, in name order. */
export async function migrate(database: Database): Promise<void> {
  const files = (await readdir(MIGRATIONS)).filter((name) => name.endsWith(".sql"));

  await database.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
    await tx.query("CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY)");
    const done = await tx.query<{ name: string }>("SELECT name FROM migrations");

    for (const name of files.sort()) {
      if (done.some((migration) => migration.name === name)) continue;
      await tx.query(await readFile(new URL(name, MIGRATIONS), "utf8"));
      await tx.query("INSERT INTO migrations (name) VALUES ($1)", [name]);
    }
  });
}
