import type { FastifyInstance } from "fastify";
import { addressSchema, checkAddress, idParams } from "../api/requests.ts";
import type { Database } from "../database/database.ts";
import type { EventType } from "../indexer/events.ts";

/** The events that show up in a group's history. */
const HISTORY_TYPES: EventType[] = [
  "paid",
  "refunded",
  "chipped_back",
  "collection_closed",
  "payout_requested",
  "payout_approved",
  "payout_executed",
  "payout_failed",
  "payout_cancelled",
];

const pageSchema = {
  type: "object",
  properties: {
    limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
    before: { type: "string", pattern: "^\\d{19}-\\d{10}$" },
  },
};

const addressParams = {
  type: "object",
  required: ["address"],
  properties: { address: addressSchema },
};

export function historyRoutes(
  app: FastifyInstance,
  { database }: { database: Database },
  done: () => void,
) {
  app.get<{ Params: { address: string } }>(
    "/wallets/:address/groups",
    { schema: { params: addressParams } },
    ({ params: { address } }) => {
      checkAddress(address);
      return database.query(
        `SELECT group_id AS "groupId", role FROM group_roles
         WHERE address = $1 ORDER BY group_id, role DESC`,
        [address],
      );
    },
  );

  app.get<{ Params: { id: number }; Querystring: { limit: number; before?: string } }>(
    "/groups/:id/history",
    { schema: { params: idParams, querystring: pageSchema } },
    ({ params: { id }, query: { limit, before } }) =>
      database.query(
        `SELECT events.id, events.type,
           events.collection_id AS "collectionId", events.payout_id AS "payoutId",
           coalesce(events.data->>'member', payouts.payee) AS address,
           coalesce(events.data->>'amount', events.data->>'balance',
             payouts.amount::text) AS amount,
           CASE events.type
             WHEN 'payout_requested' THEN events.data->>'requested_by'
             WHEN 'payout_approved' THEN events.data->>'approved_by'
           END AS by,
           events.at, events.tx_hash AS "txHash"
         FROM events
         JOIN collections ON collections.id = events.collection_id
         LEFT JOIN payouts ON payouts.id = events.payout_id
         WHERE collections.group_id = $1 AND events.type = ANY($2)
           AND ($3::text IS NULL OR events.id < $3)
         ORDER BY events.id DESC LIMIT $4`,
        [id, HISTORY_TYPES, before ?? null, limit],
      ),
  );

  app.get<{ Params: { id: number } }>(
    "/collections/:id/payouts",
    { schema: { params: idParams } },
    ({ params: { id } }) =>
      database.query(
        `SELECT id AS "payoutId", status, payee, amount::text, note,
           requested_by AS "requestedBy", requested_at AS "requestedAt",
           approved_by AS "approvedBy", payable_at AS "payableAt",
           expires_at AS "expiresAt"
         FROM payouts WHERE collection_id = $1 ORDER BY id DESC LIMIT 100`,
        [id],
      ),
  );

  done();
}
