import type { Database } from "../database/database.ts";
import type { Log } from "../jobs.ts";
import { saveEvent } from "./apply.ts";
import { decodeEvent } from "./events.ts";
import { type EventPage, type EventSource, ledgerOf } from "./source.ts";

export interface IndexerOptions {
  database: Database;
  source: EventSource;
  contractId: string;
  /** The first ledger to read. 0 means as far back as the RPC goes. */
  startLedger: number;
  log: Log;
  now?: () => Date;
}

/** Ties the database to one contract, because two would mix up their ids. */
export async function claimDatabase({
  database,
  contractId,
  now = () => new Date(),
}: Pick<IndexerOptions, "database" | "contractId" | "now">): Promise<void> {
  if (!contractId) throw new Error("CONTRACT_ID is not set");

  await database.query(
    `INSERT INTO indexer (contract_id, started_at) VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [contractId, now()],
  );
  const [row] = await database.query<{ contract_id: string }>(
    "SELECT contract_id FROM indexer",
  );
  if (row?.contract_id !== contractId) {
    throw new Error(
      `This database belongs to contract ${row?.contract_id}. ` +
        `Use a new, empty database for ${contractId}.`,
    );
  }
}

/** Reads pages of events until there are no more. */
export async function catchUp(options: IndexerOptions): Promise<void> {
  while (await readPage(options));
}

/** Returns whether there is more to read. */
async function readPage(options: IndexerOptions): Promise<boolean> {
  const { database, contractId, log, now = () => new Date() } = options;

  return database.transaction(async (tx) => {
    // Holding this row until the page is saved keeps other copies of the app out.
    const [row] = await tx.query<{ cursor: string | null }>(
      "SELECT cursor FROM indexer WHERE contract_id = $1 FOR UPDATE SKIP LOCKED",
      [contractId],
    );
    if (!row) return false;

    const page = await fetchPage(row.cursor, options);
    if (!page) return false;

    for (const raw of page.events) {
      const event = decodeEvent(raw);
      if (event) await saveEvent(tx, event, now());
      else log.warn(`Skipped event ${raw.id}: its type is not known`);
    }
    await tx.query(
      `UPDATE indexer SET cursor = $1, synced_at = coalesce($2, synced_at)`,
      [page.cursor, page.caughtUp ? page.latestLedgerAt : null],
    );
    return !page.caughtUp;
  });
}

/** Returns nothing if no ledger has closed since the last read. */
async function fetchPage(
  cursor: string | null,
  { source, startLedger, log }: IndexerOptions,
): Promise<EventPage | undefined> {
  if (cursor === null) {
    const { oldest } = await source.range();
    return source.read({ startLedger: Math.max(startLedger, oldest) });
  }
  try {
    return await source.read({ cursor });
  } catch (error) {
    // The RPC answers a cursor outside its range, on either side, with an error.
    const { oldest, latest } = await source.range();
    const ledger = ledgerOf(cursor);
    // One apart, because a ledger can close between the two requests.
    if (Math.abs(ledger - latest) <= 1) return undefined;
    if (ledger >= oldest) throw error;
    log.error(
      `History has a gap: events from ledger ${ledger} to ${oldest} ` +
        "are no longer on the RPC. Continuing from the oldest one it has.",
    );
    return source.read({ startLedger: oldest });
  }
}
