import type { Queryable } from "../database/database.ts";

export type AlertKind = "approved" | "reminder" | "result";

export async function planApprovalAlerts(
  tx: Queryable,
  payoutId: number,
  { approvedAt, payableAt, now }: Record<"approvedAt" | "payableAt" | "now", Date>,
): Promise<void> {
  await plan(tx, payoutId, "approved", approvedAt);

  const wait = payableAt.getTime() - approvedAt.getTime();
  const remindAt = new Date(payableAt.getTime() - wait / 4);
  // After an outage the first alert can be this late. One is then enough.
  if (remindAt > now) await plan(tx, payoutId, "reminder", remindAt);
}

/** Call before the payout's status changes: only an approved one was announced. */
export async function planResultAlert(
  tx: Queryable,
  payoutId: number,
  finishedAt: Date,
): Promise<void> {
  const announced = await tx.query(
    "SELECT id FROM payouts WHERE id = $1 AND status = 'approved'",
    [payoutId],
  );
  if (announced.length > 0) await plan(tx, payoutId, "result", finishedAt);
}

/** Skips what was due before the first sync, so a rebuild sends nothing old. */
async function plan(
  tx: Queryable,
  payoutId: number,
  kind: AlertKind,
  dueAt: Date,
): Promise<void> {
  await tx.query(
    `INSERT INTO alerts (payout_id, kind, due_at)
     SELECT $1, $2, $3 FROM indexer WHERE started_at < $3
     ON CONFLICT DO NOTHING`,
    [payoutId, kind, dueAt],
  );
}
