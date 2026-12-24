import { type rpc, scValToNative } from "@stellar/stellar-sdk";

/** What each contract event holds. Amounts and times are strings of digits. */
interface EventData {
  group_created: {
    group_id: number;
    creator: string;
    token: string;
    officers: string[];
  };
  member_added: { group_id: number; member: string };
  collection_opened: {
    group_id: number;
    collection_id: number;
    title: string;
    amount: string;
    target: string;
    deadline: string;
    notice: string;
  };
  paid: { collection_id: number; member: string; amount: string; paid_at: string };
  refunded: { collection_id: number; member: string; amount: string };
  chipped_back: { collection_id: number; member: string; amount: string };
  collection_closed: { collection_id: number; balance: string };
  payout_requested: {
    collection_id: number;
    payout_id: number;
    requested_by: string;
    payee: string;
    amount: string;
    note: string;
    expires_at: string;
  };
  payout_approved: {
    collection_id: number;
    payout_id: number;
    approved_by: string;
    payable_at: string;
    expires_at: string;
  };
  payout_executed: {
    collection_id: number;
    payout_id: number;
    approved_by: string;
    payee: string;
    amount: string;
  };
  payout_failed: { collection_id: number; payout_id: number };
  payout_cancelled: { collection_id: number; payout_id: number };
  officer_change_proposed: {
    group_id: number;
    proposer: string;
    old: string;
    new: string;
  };
  officer_changed: { group_id: number; old: string; new: string };
}

export type EventType = keyof EventData;

export type ContractEvent = {
  [Type in EventType]: {
    id: string;
    type: Type;
    at: Date;
    txHash: string;
    data: EventData[Type];
  };
}[EventType];

/** The fields each event keeps in its topics, after its name. */
const TOPICS: Record<EventType, string[]> = {
  group_created: ["group_id"],
  member_added: ["group_id", "member"],
  collection_opened: ["group_id", "collection_id"],
  paid: ["collection_id", "member"],
  refunded: ["collection_id", "member"],
  chipped_back: ["collection_id", "member"],
  collection_closed: ["collection_id"],
  payout_requested: ["collection_id", "payout_id"],
  payout_approved: ["collection_id", "payout_id"],
  payout_executed: ["collection_id", "payout_id"],
  payout_failed: ["collection_id", "payout_id"],
  payout_cancelled: ["collection_id", "payout_id"],
  officer_change_proposed: ["group_id", "proposer"],
  officer_changed: ["group_id"],
};

export type RawEvent = Pick<
  rpc.Api.EventResponse,
  "id" | "topic" | "value" | "ledgerClosedAt" | "txHash"
>;

/** Returns nothing for an event type this version does not know. */
export function decodeEvent(raw: RawEvent): ContractEvent | undefined {
  const [type, ...topics] = raw.topic.map((topic) => plain(scValToNative(topic)));
  if (typeof type !== "string" || !Object.hasOwn(TOPICS, type)) return undefined;

  const names = TOPICS[type as EventType];
  const data = {
    ...Object.fromEntries(names.map((name, index) => [name, topics[index]])),
    ...(plain(scValToNative(raw.value)) as object),
  };
  return {
    id: raw.id,
    type,
    at: new Date(raw.ledgerClosedAt),
    txHash: raw.txHash,
    data,
  } as ContractEvent;
}

/** Turns decoded values into ones that JSON and Postgres can hold. */
function plain(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  // Contract text can be any bytes. Postgres refuses the zero character, and one
  // event it cannot save would block every event after it.
  if (value instanceof Uint8Array) return plain(new TextDecoder().decode(value));
  if (typeof value === "string") return value.replaceAll("\0", "");
  if (Array.isArray(value)) return value.map(plain);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, plain(item)]),
    );
  }
  return value;
}
