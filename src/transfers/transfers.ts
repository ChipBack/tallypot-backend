import { MuxedAccount, scValToNative, StrKey, type xdr } from "@stellar/stellar-sdk";
import type { Database } from "../database/database.ts";
import type { EventSource } from "../indexer/source.ts";

/** Transfers checked each time. */
const BATCH_SIZE = 20;
/** Much longer than a transaction stays valid. */
const GIVE_UP_MS = 60 * 60_000;

export interface Transfer {
  sender: string;
  recipient: string;
  amount: string;
}

/** Reads a call the relay has approved. Nothing unless money moves between two wallets. */
export function readTransfer(func: xdr.HostFunction): Transfer | undefined {
  if (func.type !== "hostFunctionTypeInvokeContract") return undefined;
  const { functionName, args } = func.invokeContract;
  if (functionName.toString() !== "transfer") return undefined;

  const [sender, to, amount] = args.map((arg): unknown => scValToNative(arg));
  const recipient = accountOf(to as string);
  if (sender === recipient || amount === 0n) return undefined;
  return { sender: sender as string, recipient, amount: String(amount) };
}

/** A muxed address is an account with a number added, which wallets do not look up. */
function accountOf(address: string): string {
  return StrKey.isValidMed25519PublicKey(address)
    ? MuxedAccount.fromAddress(address, "0").baseAccount().accountId()
    : address;
}

/** Saves a transfer that was sent, before we know whether it worked. */
export async function saveTransfer(
  database: Database,
  { sender, recipient, amount }: Transfer,
  hash: string,
  now = new Date(),
): Promise<void> {
  await database.query(
    `INSERT INTO transfers (tx_hash, sender, recipient, amount, saved_at)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
    [hash, sender, recipient, amount, now],
  );
}

export interface TransferOptions {
  database: Database;
  source: EventSource;
  now?: () => Date;
}

/** Asks the network about saved transfers. Those that worked join the history. */
export async function confirmTransfers({
  database,
  source,
  now = () => new Date(),
}: TransferOptions): Promise<void> {
  const waiting = await database.query<{ hash: string; saved_at: Date }>(
    `SELECT tx_hash AS hash, saved_at FROM transfers
     WHERE id IS NULL ORDER BY saved_at LIMIT $1`,
    [BATCH_SIZE],
  );
  for (const { hash, saved_at } of waiting) {
    const result = await source.transaction(hash);
    if (result.status === "succeeded") {
      await database.query("UPDATE transfers SET id = $2, at = $3 WHERE tx_hash = $1", [
        hash,
        result.id,
        result.at,
      ]);
    } else if (
      result.status === "failed" ||
      now().getTime() - saved_at.getTime() > GIVE_UP_MS
    ) {
      await database.query("DELETE FROM transfers WHERE tx_hash = $1", [hash]);
    }
  }
}
