import { rpc } from "@stellar/stellar-sdk";
import type { RawEvent } from "./events.ts";

const PAGE_SIZE = 1_000;
const TIMEOUT_MS = 10_000;

export interface EventPage {
  events: RawEvent[];
  /** Where to continue from. It moves on even when there are no events. */
  cursor: string;
  /** False when there is more to read right away. */
  caughtUp: boolean;
  latestLedgerAt: Date;
}

export type TransactionResult =
  /** The id sorts with those of events, by the order things happened. */
  | { status: "succeeded"; id: string; at: Date }
  | { status: "failed" }
  /** Not in a ledger yet, or it never will be. */
  | { status: "unknown" };

export interface EventSource {
  /** The ledgers the RPC has now. */
  range(): Promise<{ oldest: number; latest: number }>;
  read(from: { cursor: string } | { startLedger: number }): Promise<EventPage>;
  transaction(hash: string): Promise<TransactionResult>;
}

export function connectEvents(rpcUrl: string, contractId: string): EventSource {
  const server = new rpc.Server(rpcUrl, { timeout: TIMEOUT_MS });
  const filters: rpc.Api.EventFilter[] = [
    { type: "contract", contractIds: [contractId] },
  ];

  return {
    async range() {
      const { oldestLedger, latestLedger } = await server.getHealth();
      return { oldest: oldestLedger, latest: latestLedger };
    },

    async read(from) {
      const page = await server.getEvents({ ...from, filters, limit: PAGE_SIZE });
      return {
        events: page.events,
        cursor: page.cursor,
        // One request looks through a limited number of ledgers, so a page that
        // is not full can still stop short of the newest one.
        caughtUp:
          page.events.length < PAGE_SIZE &&
          ledgerOf(page.cursor) >= page.latestLedger,
        latestLedgerAt: new Date(Number(page.latestLedgerCloseTime) * 1000),
      };
    },

    async transaction(hash) {
      const result = await server.getTransaction(hash);
      switch (result.status) {
        case rpc.Api.GetTransactionStatus.SUCCESS:
          return {
            status: "succeeded",
            id: transactionId(result.ledger, result.applicationOrder),
            at: new Date(Number(result.createdAt) * 1000),
          };
        case rpc.Api.GetTransactionStatus.FAILED:
          return { status: "failed" };
        case rpc.Api.GetTransactionStatus.NOT_FOUND:
          return { status: "unknown" };
      }
    },
  };
}

/** Written like the RPC writes the id of an event: ledger, place in it, then zeros. */
function transactionId(ledger: number, order: number): string {
  const position = (BigInt(ledger) << 32n) | (BigInt(order) << 12n);
  return `${position.toString().padStart(19, "0")}-0000000000`;
}

/** The top 32 bits of a cursor's first number are the ledger. */
export function ledgerOf(cursor: string): number {
  return Number(BigInt(cursor.split("-")[0] ?? "") >> 32n);
}
