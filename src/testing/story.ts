import { Asset, Networks } from "@stellar/stellar-sdk";
import { contractAddress, type TestChain } from "./chain.ts";

export const CONTRACT = contractAddress(1);
export const [OFFICER_1, OFFICER_2, OFFICER_3, MEMBER_1, MEMBER_2, PAYEE, NEW_OFFICER] = [
  2, 3, 4, 5, 6, 7, 8,
].map(contractAddress) as [string, string, string, string, string, string, string];

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const seconds = (date: Date) => String(Math.floor(date.getTime() / 1000));

/** Group 0 with collection 0, which both members have paid. */
export function fundedCollection(chain: TestChain, at: Date): void {
  chain.emit(
    "group_created",
    {
      group_id: 0,
      creator: OFFICER_1,
      token: Asset.native().contractId(Networks.TESTNET),
      officers: [OFFICER_1, OFFICER_2, OFFICER_3],
    },
    at,
  );
  for (const member of [MEMBER_1, MEMBER_2]) {
    chain.emit("member_added", { group_id: 0, member }, at);
  }
  chain.emit(
    "collection_opened",
    {
      group_id: 0,
      collection_id: 0,
      title: "Kit",
      amount: "50000000",
      target: "100000000",
      deadline: seconds(new Date(at.getTime() + DAY)),
      notice: "3600",
    },
    at,
  );
  for (const member of [MEMBER_1, MEMBER_2]) {
    chain.emit(
      "paid",
      { collection_id: 0, member, amount: "50000000", paid_at: seconds(at) },
      at,
    );
  }
}

/** A note is text, but the contract accepts any bytes. */
export function requestPayout(
  chain: TestChain,
  id: number,
  at: Date,
  { note = "Hall rent", collectionId = 0 }: { note?: string | Uint8Array; collectionId?: number } = {},
): void {
  chain.emit(
    "payout_requested",
    {
      collection_id: collectionId,
      payout_id: id,
      requested_by: OFFICER_1,
      payee: PAYEE,
      amount: "60000000",
      note: note as string,
      expires_at: seconds(new Date(at.getTime() + 14 * DAY)),
    },
    at,
  );
}

/** The wait is one hour, so the reminder is due after 45 minutes. */
export function approvePayout(
  chain: TestChain,
  id: number,
  at: Date,
  collectionId = 0,
): void {
  const payableAt = new Date(at.getTime() + 60 * MINUTE);
  chain.emit(
    "payout_approved",
    {
      collection_id: collectionId,
      payout_id: id,
      approved_by: OFFICER_2,
      payable_at: seconds(payableAt),
      expires_at: seconds(new Date(payableAt.getTime() + 14 * DAY)),
    },
    at,
  );
}
