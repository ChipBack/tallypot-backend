import { planApprovalAlerts, planClosedAlert, planResultAlert } from "../alerts/plan.ts";
import type { Queryable } from "../database/database.ts";
import type { ContractEvent } from "./events.ts";

/** Saves an event and what follows from it. Seeing it again changes nothing. */
export async function saveEvent(
  tx: Queryable,
  event: ContractEvent,
  now: Date,
): Promise<void> {
  const { id, type, at, txHash, data } = event;
  const saved = await tx.query(
    `INSERT INTO events (id, type, collection_id, payout_id, at, tx_hash, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT DO NOTHING RETURNING id`,
    [
      id,
      type,
      "collection_id" in data ? data.collection_id : null,
      "payout_id" in data ? data.payout_id : null,
      at,
      txHash,
      JSON.stringify(data),
    ],
  );
  if (saved.length > 0) await apply(tx, event, now);
}

async function apply(
  tx: Queryable,
  { type, at, data }: ContractEvent,
  now: Date,
): Promise<void> {
  switch (type) {
    case "group_created":
      await tx.query("INSERT INTO groups (id, token) VALUES ($1, $2)", [
        data.group_id,
        data.token,
      ]);
      for (const officer of data.officers) {
        await addRole(tx, data.group_id, officer, "officer");
      }
      return;

    case "member_added":
      return addRole(tx, data.group_id, data.member, "member");

    case "officer_changed":
      await tx.query(
        `DELETE FROM group_roles
         WHERE group_id = $1 AND address = $2 AND role = 'officer'`,
        [data.group_id, data.old],
      );
      return addRole(tx, data.group_id, data.new, "officer");

    case "collection_opened":
      await tx.query(
        `INSERT INTO collections (id, group_id, amount, target, deadline)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          data.collection_id,
          data.group_id,
          data.amount,
          data.target,
          fromSeconds(data.deadline),
        ],
      );
      return;

    case "paid":
      await tx.query(
        "INSERT INTO payers (collection_id, address) VALUES ($1, $2)",
        [data.collection_id, data.member],
      );
      return;

    case "refunded":
    case "chipped_back":
      await tx.query(
        `UPDATE payers SET has_left = true
         WHERE collection_id = $1 AND address = $2`,
        [data.collection_id, data.member],
      );
      return;

    case "collection_closed":
      await tx.query("UPDATE collections SET closed_at = $2 WHERE id = $1", [
        data.collection_id,
        at,
      ]);
      return planClosedAlert(tx, data.collection_id, at);

    case "payout_requested":
      await tx.query(
        `INSERT INTO payouts (id, collection_id, payee, amount, note,
           requested_by, requested_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          data.payout_id,
          data.collection_id,
          data.payee,
          data.amount,
          data.note,
          data.requested_by,
          at,
          fromSeconds(data.expires_at),
        ],
      );
      return;

    case "payout_approved": {
      const payableAt = fromSeconds(data.payable_at);
      await tx.query(
        `UPDATE payouts SET status = 'approved', approved_by = $2,
           payable_at = $3, expires_at = $4
         WHERE id = $1`,
        [data.payout_id, data.approved_by, payableAt, fromSeconds(data.expires_at)],
      );
      return planApprovalAlerts(tx, data.payout_id, { approvedAt: at, payableAt, now });
    }

    case "payout_executed":
      return finishPayout(tx, data.payout_id, "executed", at);
    case "payout_failed":
      return finishPayout(tx, data.payout_id, "failed", at);
    case "payout_cancelled":
      return finishPayout(tx, data.payout_id, "cancelled", at);

    // Kept in the events only: a proposal changes nothing until it is approved.
    case "officer_change_proposed":
      return;
  }
}

async function addRole(
  tx: Queryable,
  groupId: number,
  address: string,
  role: "officer" | "member",
): Promise<void> {
  await tx.query(
    `INSERT INTO group_roles (group_id, address, role) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING`,
    [groupId, address, role],
  );
}

async function finishPayout(
  tx: Queryable,
  payoutId: number,
  status: "executed" | "failed" | "cancelled",
  at: Date,
): Promise<void> {
  await planResultAlert(tx, payoutId, at);
  await tx.query("UPDATE payouts SET status = $2 WHERE id = $1", [payoutId, status]);
}

function fromSeconds(seconds: string): Date {
  return new Date(Number(seconds) * 1000);
}
