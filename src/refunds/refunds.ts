import {
  Address,
  Asset,
  nativeToScVal,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import type { Database } from "../database/database.ts";
import type { Log } from "../jobs.ts";
import { RelayError } from "../relay/errors.ts";
import type { RelayNetwork } from "../relay/network.ts";

/** Refunds sent at the same time. */
const BATCH_SIZE = 10;
/** `AlreadyRefunded`, and `AlreadyLeft` for someone who chipped back. */
const HAS_MONEY_BACK = /^HostError: Error\(Contract, #(16|28)\)/;

export interface RefundOptions {
  database: Database;
  network: RelayNetwork;
  contractId: string;
  networkPassphrase: string;
  /** The most one refund may cost us, in stroops. */
  maxResourceFee: bigint;
  log: Log;
  now?: () => Date;
}

/** Sends everyone's money back from the collections that failed or closed. */
export async function sendDueRefunds(options: RefundOptions): Promise<void> {
  const { log } = options;
  for (const id of await findRefundableCollections(options)) {
    try {
      if (await isRefundable(id, options)) await refundPayers(id, options);
    } catch (error) {
      log.error(`Refunding collection ${id} failed, trying again soon: ${describe(error)}`);
    }
  }
}

/**
 * Finds collections that closed, or look like they missed their target, and have a
 * refund to try. What was paid in never goes down, so the payers who left still
 * count towards the target. Only XLM, because another token's code could run up our
 * fees.
 */
async function findRefundableCollections({
  database,
  networkPassphrase,
  now = () => new Date(),
}: RefundOptions): Promise<number[]> {
  const rows = await database.query<{ id: number }>(
    `SELECT collections.id
     FROM collections
     JOIN groups ON groups.id = collections.group_id
     JOIN payers ON payers.collection_id = collections.id
     WHERE groups.token = $2 AND (closed_at IS NOT NULL OR deadline < $1)
     GROUP BY collections.id
     HAVING (closed_at IS NOT NULL OR count(*) * collections.amount < collections.target)
       AND bool_or(NOT has_left AND (next_refund_at IS NULL OR next_refund_at <= $1))
     ORDER BY collections.deadline`,
    [now(), Asset.native().contractId(networkPassphrase)],
  );
  return rows.map(({ id }) => id);
}

/** Asks the contract, because our own records can be behind or incomplete. */
async function isRefundable(
  id: number,
  { network, contractId }: RefundOptions,
): Promise<boolean> {
  const result = await network.read(call(contractId, "get_collection", [u32(id)]));
  const { status } = scValToNative(result) as { status: [string] };
  return status[0] === "Failed" || status[0] === "Closed";
}

async function refundPayers(id: number, options: RefundOptions): Promise<void> {
  for (;;) {
    const payers = await claimPayers(id, options);
    // `refund` never throws, so one bad refund cannot stop the others.
    await Promise.all(payers.map((payer) => refund(id, payer, options)));
    if (payers.length < BATCH_SIZE) return;
  }
}

/**
 * Takes payers who are due a refund, and sets when each may be tried again: after
 * 1 minute, then 2, 4, 8 and every 10. By then the indexer has seen the refunds
 * that worked.
 */
async function claimPayers(
  id: number,
  { database, now = () => new Date() }: RefundOptions,
): Promise<string[]> {
  const rows = await database.query<{ address: string }>(
    `UPDATE payers SET
       refund_attempts = refund_attempts + 1,
       next_refund_at = $2::timestamptz
         + least(power(2, least(refund_attempts, 4)), 10) * interval '1 minute'
     WHERE collection_id = $1 AND address IN (
       SELECT address FROM payers
       WHERE collection_id = $1 AND NOT has_left
         AND (next_refund_at IS NULL OR next_refund_at <= $2)
       ORDER BY next_refund_at NULLS FIRST, address
       LIMIT $3 FOR UPDATE SKIP LOCKED
     )
     RETURNING address`,
    [id, now(), BATCH_SIZE],
  );
  return rows.map(({ address }) => address);
}

async function refund(
  id: number,
  payer: string,
  { database, network, contractId, maxResourceFee, log }: RefundOptions,
): Promise<void> {
  const name = `The refund of ${payer} from collection ${id}`;
  try {
    const func = call(contractId, "refund", [
      u32(id),
      Address.fromString(payer).toScVal(),
    ]);
    const fee = await network.simulate(func, []);
    if (fee > maxResourceFee) throw new Error("it costs too much");
    const { hash } = await network.submit(func.toXdr("base64"), []);
    log.info(`${name} was sent: ${hash}`);
  } catch (error) {
    if (error instanceof RelayError && HAS_MONEY_BACK.test(error.message)) {
      // They have it already, and the indexer has not seen it or never will.
      await markLeft(database, id, payer).catch(() => {});
      return;
    }
    log.error(`${name} failed, trying again later: ${describe(error)}`);
  }
}

async function markLeft(
  database: Database,
  id: number,
  payer: string,
): Promise<void> {
  await database.query(
    "UPDATE payers SET has_left = true WHERE collection_id = $1 AND address = $2",
    [id, payer],
  );
}

function call(contractId: string, name: string, args: xdr.ScVal[]): xdr.HostFunction {
  return xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(contractId).toScAddress(),
      functionName: name,
      args,
    }),
  );
}

const u32 = (value: number) => nativeToScVal(value, { type: "u32" });

/** Only the first line: the rest of a contract error is a long log. */
function describe(error: unknown): string {
  const text = error instanceof Error ? error.message || error.name : JSON.stringify(error);
  return text.split("\n", 1)[0] ?? "";
}
