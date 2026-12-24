import { Asset } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { addressSchema, checkAddress, idParams } from "../api/requests.ts";
import type { Database } from "../database/database.ts";
import type { EventType } from "../indexer/events.ts";
import type { PolicyOptions } from "../relay/policy.ts";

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

interface Page {
  limit: number;
  before?: string;
}

const addressParams = {
  type: "object",
  required: ["address"],
  properties: { address: addressSchema },
};

export function historyRoutes(
  app: FastifyInstance,
  { database, policy }: { database: Database; policy: PolicyOptions },
  done: () => void,
) {
  const xlm = Asset.native().contractId(policy.networkPassphrase);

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

  app.get<{ Params: { address: string }; Querystring: Page }>(
    "/wallets/:address/history",
    { schema: { params: addressParams, querystring: pageSchema } },
    ({ params: { address }, query: { limit, before } }) => {
      checkAddress(address);
      // Each half is cut to one page first, so neither reads more than it has to.
      return database.query(
        `(SELECT events.id, events.type, collections.group_id AS "groupId",
            events.collection_id AS "collectionId", events.payout_id AS "payoutId",
            $1 AS address, events.data->>'amount' AS amount, NULL AS by,
            groups.token, events.at, events.tx_hash AS "txHash"
          FROM events
          JOIN collections ON collections.id = events.collection_id
          JOIN groups ON groups.id = collections.group_id
          WHERE (events.data->>'member' = $1
                 AND events.type IN ('paid', 'refunded', 'chipped_back')
              OR events.data->>'payee' = $1 AND events.type = 'payout_executed')
            AND ($2::text IS NULL OR events.id < $2)
          ORDER BY events.id DESC LIMIT $3)
         UNION ALL
         (SELECT id, CASE WHEN sender = $1 THEN 'sent' ELSE 'received' END,
            NULL, NULL, NULL,
            CASE WHEN sender = $1 THEN recipient ELSE sender END, amount::text, NULL,
            $4, at, tx_hash
          FROM transfers
          WHERE (sender = $1 OR recipient = $1) AND id IS NOT NULL
            AND ($2::text IS NULL OR id < $2)
          ORDER BY id DESC LIMIT $3)
         ORDER BY id DESC LIMIT $3`,
        [address, before ?? null, limit, xlm],
      );
    },
  );

  app.get<{ Params: { id: number }; Querystring: Page }>(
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
