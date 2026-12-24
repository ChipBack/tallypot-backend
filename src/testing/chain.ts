import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { ContractEvent, EventType, RawEvent } from "../indexer/events.ts";
import type { EventPage, EventSource, TransactionResult } from "../indexer/source.ts";

export const contractAddress = (byte: number) =>
  Address.contract(new Uint8Array(32).fill(byte)).toString();

const TOPIC_FIELDS = new Set(["group_id", "collection_id", "payout_id", "member"]);
const U32_FIELDS = new Set(["group_id", "collection_id", "payout_id"]);
const TEXT_FIELDS = new Set(["title", "note"]);
const TIME_FIELDS = new Set(["deadline", "notice", "paid_at", "payable_at", "expires_at"]);
const AMOUNT_FIELDS = new Set(["amount", "target", "balance"]);

type DataOf<Type extends EventType> = Extract<ContractEvent, { type: Type }>["data"];

/** Plays the part of the RPC: a list of events, read a page at a time. */
export class TestChain implements EventSource {
  readonly events: RawEvent[] = [];
  pageSize = 1_000;
  oldest = 1;
  latest = 100;
  reads = 0;
  failure: Error | undefined;
  /** What became of each transaction. The others are unknown. */
  readonly results = new Map<string, TransactionResult>();

  emit<Type extends EventType>(type: Type, data: DataOf<Type>, at = new Date()): RawEvent {
    this.latest += 1;
    return this.add(type, data, at);
  }

  add(type: string, data: object, at: Date): RawEvent {
    const fields = Object.entries(data).map(
      ([name, value]) => [name, toScVal(name, value)] as const,
    );
    const isTopic = (name: string) =>
      TOPIC_FIELDS.has(name) || (type === "officer_change_proposed" && name === "proposer");
    const event = {
      id: position(this.latest),
      topic: [
        xdr.ScVal.scvSymbol(type),
        ...fields.filter(([name]) => isTopic(name)).map(([, value]) => value),
      ],
      value: xdr.ScVal.scvMap(
        fields
          .filter(([name]) => !isTopic(name))
          .map(([name, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val })),
      ),
      ledgerClosedAt: at.toISOString(),
      txHash: this.latest.toString(16).padStart(64, "0"),
    };
    this.events.push(event);
    return event;
  }

  async transaction(hash: string): Promise<TransactionResult> {
    if (this.failure) throw this.failure;
    return this.results.get(hash) ?? { status: "unknown" };
  }

  /** Makes a transaction succeed in a ledger of its own. */
  confirm(hash: string, at: Date): void {
    this.latest += 1;
    this.results.set(hash, { status: "succeeded", id: position(this.latest), at });
  }

  async range() {
    return { oldest: this.oldest, latest: this.latest };
  }

  async read(from: { cursor: string } | { startLedger: number }): Promise<EventPage> {
    this.reads += 1;
    if (this.failure) throw this.failure;
    const after = "cursor" in from ? from.cursor : position(from.startLedger);
    if (after < position(this.oldest) || after >= position(this.latest)) throw new Error("not within the ledger range");

    const waiting = this.events.filter(({ id }) => id > after || !("cursor" in from));
    const events = waiting.slice(0, this.pageSize);
    const caughtUp = events.length === waiting.length;
    return {
      events,
      cursor: caughtUp ? position(this.latest) : (events.at(-1)?.id ?? after),
      caughtUp,
      latestLedgerAt: new Date(),
    };
  }
}

function position(ledger: number): string {
  return `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-0000000000`;
}

function toScVal(name: string, value: unknown): xdr.ScVal {
  if (U32_FIELDS.has(name)) return nativeToScVal(value, { type: "u32" });
  if (TIME_FIELDS.has(name)) return nativeToScVal(BigInt(value as string), { type: "u64" });
  if (AMOUNT_FIELDS.has(name)) return nativeToScVal(BigInt(value as string), { type: "i128" });
  if (TEXT_FIELDS.has(name)) return xdr.ScVal.scvString(value as string | Uint8Array);
  if (Array.isArray(value)) return xdr.ScVal.scvVec(value.map((item) => toScVal(name, item)));
  return nativeToScVal(value, { type: "address" });
}
