import type { Database } from "../database/database.ts";
import type { Log } from "../jobs.ts";
import { removeDevice } from "./devices.ts";
import { type AnnouncedPayout, buildAlert } from "./message.ts";
import type { AlertKind } from "./plan.ts";
import type { PushSender } from "./push.ts";
import type { Subscription } from "./subscription.ts";

const BATCH_SIZE = 50;

/**
 * Who an alert goes to. Refunds start right after a collection closes, so those who
 * already have theirs are still told. Someone who chipped back never is.
 */
const IS_TOLD = `CASE WHEN alert.kind = 'closed' THEN NOT EXISTS (
    SELECT 1 FROM events
    WHERE events.collection_id = payers.collection_id
      AND events.type = 'chipped_back' AND events.data->>'member' = payers.address
  ) ELSE NOT payers.has_left END`;

/** Longer than sending a batch can take. After a crash, the wait to try again. */
const CLAIM_MS = 30_000;
const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 60 * 60_000;
/** How long the result of a payout, or a closed collection, is still news. */
const NEWS_MS = 24 * 60 * 60_000;
/** The longest a push service has to keep a message. */
const MAX_TTL_SECONDS = 28 * 24 * 60 * 60;

export interface DeliveryOptions {
  database: Database;
  push: PushSender;
  networkPassphrase: string;
  log: Log;
  now?: () => Date;
}

interface Delivery {
  id: number;
  kind: AlertKind;
  subscription: Subscription;
  payout: AnnouncedPayout;
  usefulUntil: Date;
  /** Times this was tried before. */
  failures: number;
}

export async function sendDueAlerts(options: DeliveryOptions): Promise<void> {
  const now = options.now ?? (() => new Date());
  await queueDueAlerts(options.database, now());

  for (;;) {
    const deliveries = await claimDeliveries(options.database, now());
    // `deliver` never throws, so one bad device cannot stop the others.
    await Promise.all(
      deliveries.map((delivery) => deliver(delivery, options, now())),
    );
    if (deliveries.length < BATCH_SIZE) return;
  }
}

/** Gives each due alert, once, to every device of everyone it is for. */
async function queueDueAlerts(database: Database, now: Date): Promise<void> {
  await database.query(
    `WITH alert AS (
       UPDATE alerts SET queued_at = $1
       WHERE queued_at IS NULL AND due_at <= $1
       RETURNING payout_id, kind
     )
     INSERT INTO deliveries (payout_id, kind, endpoint, address, next_attempt_at)
     SELECT alert.payout_id, alert.kind, devices.endpoint, devices.address, $1
     FROM alert
     JOIN payouts ON payouts.id = alert.payout_id
     JOIN payers ON payers.collection_id = payouts.collection_id
     JOIN devices ON devices.address = payers.address
     WHERE ${IS_TOLD}
     ON CONFLICT DO NOTHING`,
    [now],
  );
}

/**
 * Takes deliveries that are due and still useful. Each stays claimed for a while,
 * so nobody else sends it, and comes back if we crash before saving the result.
 */
async function claimDeliveries(database: Database, now: Date): Promise<Delivery[]> {
  return database.transaction(async (tx) => {
    const rows = await tx.query<DeliveryRow>(
      `SELECT deliveries.id, deliveries.kind, deliveries.endpoint, deliveries.attempts,
         devices.p256dh, devices.auth, alert.due_at, groups.token,
         opened.data->>'title' AS title,
         payouts.id AS payout_id, payouts.collection_id, payouts.payee, payouts.amount,
         payouts.note, payouts.status, payouts.payable_at, payouts.expires_at
       FROM deliveries
       JOIN devices USING (address, endpoint)
       JOIN alerts AS alert USING (payout_id, kind)
       JOIN payouts ON payouts.id = deliveries.payout_id
       JOIN payers ON payers.collection_id = payouts.collection_id
         AND payers.address = deliveries.address
       LEFT JOIN collections ON collections.id = payouts.collection_id
       LEFT JOIN groups ON groups.id = collections.group_id
       LEFT JOIN events AS opened ON opened.collection_id = collections.id
         AND opened.type = 'collection_opened'
       WHERE deliveries.finished_at IS NULL AND deliveries.next_attempt_at <= $1
         AND ${IS_TOLD}
         -- Once a collection is closed, only a payout that was sent is still news.
         AND (deliveries.kind = 'closed' OR collections.closed_at IS NULL
           OR payouts.status = 'executed')
         AND CASE WHEN deliveries.kind IN ('result', 'closed') THEN alert.due_at > $2
             ELSE payouts.status = 'approved' AND payouts.expires_at > $1 END
       ORDER BY deliveries.next_attempt_at
       LIMIT $3 FOR UPDATE OF deliveries SKIP LOCKED`,
      [now, new Date(now.getTime() - NEWS_MS), BATCH_SIZE],
    );
    await tx.query(
      `UPDATE deliveries SET attempts = attempts + 1, next_attempt_at = $2
       WHERE id = ANY($1::bigint[])`,
      [rows.map((row) => row.id), new Date(now.getTime() + CLAIM_MS)],
    );
    return rows.map(toDelivery);
  });
}

interface DeliveryRow {
  id: number;
  kind: AlertKind;
  endpoint: string;
  attempts: number;
  p256dh: string;
  auth: string;
  due_at: Date;
  token: string | null;
  title: string | null;
  payout_id: number;
  collection_id: number;
  payee: string;
  amount: string;
  note: string;
  status: AnnouncedPayout["status"];
  payable_at: Date;
  expires_at: Date;
}

function toDelivery(row: DeliveryRow): Delivery {
  return {
    id: row.id,
    kind: row.kind,
    subscription: {
      endpoint: row.endpoint,
      keys: { p256dh: row.p256dh, auth: row.auth },
    },
    failures: row.attempts,
    usefulUntil:
      row.kind === "result" || row.kind === "closed"
        ? new Date(row.due_at.getTime() + NEWS_MS)
        : row.expires_at,
    payout: {
      id: row.payout_id,
      collectionId: row.collection_id,
      title: row.title,
      payee: row.payee,
      amount: row.amount,
      note: row.note,
      status: row.status,
      payableAt: row.payable_at,
      token: row.token,
    },
  };
}

async function deliver(
  delivery: Delivery,
  { database, push, networkPassphrase, log }: DeliveryOptions,
  now: Date,
): Promise<void> {
  const { id, kind, payout, subscription } = delivery;
  const name = `The ${kind} alert for payout ${payout.id}`;
  try {
    const secondsLeft = Math.ceil(
      (delivery.usefulUntil.getTime() - now.getTime()) / 1000,
    );
    const { result, answer } = await push.send(subscription, {
      payload: JSON.stringify(buildAlert(kind, payout, { networkPassphrase, now })),
      ttlSeconds: Math.min(secondsLeft, MAX_TTL_SECONDS),
      topic: `payout-${payout.id}`,
      urgent: kind !== "result",
    });

    if (result === "gone") {
      log.info(`${name} found a device that is gone. Removing it.`);
      await removeDevice(database, subscription.endpoint);
      return;
    }
    if (result === "retry") {
      log.warn(`${name} was not accepted by a push service (${answer}). Trying again soon.`);
      await retryLater(database, delivery, now);
      return;
    }
    if (result === "refused") {
      log.error(`${name} was refused by a push service (${answer})`);
    }
    await database.query("UPDATE deliveries SET finished_at = $2 WHERE id = $1", [
      id,
      now,
    ]);
  } catch (error) {
    // Unsaved, so it stays claimed and is tried again when the claim runs out.
    log.error(`${name} failed: ${error instanceof Error ? error.message : error}`);
  }
}

async function retryLater(
  database: Database,
  { id, failures }: Delivery,
  now: Date,
): Promise<void> {
  const wait = Math.min(FIRST_RETRY_MS * 2 ** failures, MAX_RETRY_MS);
  await database.query("UPDATE deliveries SET next_attempt_at = $2 WHERE id = $1", [
    id,
    new Date(now.getTime() + wait),
  ]);
}
