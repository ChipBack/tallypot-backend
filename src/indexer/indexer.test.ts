import { afterAll, beforeEach, expect, test, vi } from "vitest";
import { migrate } from "../database/migrate.ts";
import { TestChain } from "../testing/chain.ts";
import { createTestDatabase } from "../testing/database.ts";
import {
  approvePayout,
  CONTRACT,
  fundedCollection,
  MEMBER_1,
  NEW_OFFICER,
  OFFICER_1,
  OFFICER_3,
  PAYEE,
  requestPayout,
} from "../testing/story.ts";
import { catchUp, claimDatabase, type IndexerOptions } from "./indexer.ts";

const NOW = new Date("2026-12-24T12:00:00Z");
const database = createTestDatabase();
let chain: TestChain;
let options: IndexerOptions;

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

async function prepare() {
  await database.reset();
  await migrate(database);
  await claimDatabase(options);
}

/** Everything the indexer worked out, to compare two runs. */
async function snapshot() {
  const tables = ["events", "groups", "group_roles", "collections", "payers", "payouts"];
  return Promise.all(tables.map((table) => database.query(`SELECT * FROM ${table} ORDER BY 1, 2`)));
}

const eventCount = async () =>
  (await database.query<{ count: number }>("SELECT count(*) FROM events"))[0]?.count;

const cursor = async () =>
  (await database.query<{ cursor: string }>("SELECT cursor FROM indexer"))[0]?.cursor;

beforeEach(async () => {
  vi.clearAllMocks();
  chain = new TestChain();
  options = { database, source: chain, contractId: CONTRACT, startLedger: 0, log, now: () => NOW };
  await prepare();
});

afterAll(() => database.close());

function wholeStory() {
  fundedCollection(chain, NOW);
  requestPayout(chain, 0, NOW);
  approvePayout(chain, 0, NOW);
  chain.emit("chipped_back", { collection_id: 0, member: MEMBER_1, amount: "50000000" }, NOW);
  chain.emit("payout_failed", { collection_id: 0, payout_id: 0 }, NOW);
  requestPayout(chain, 1, NOW);
  chain.emit("payout_cancelled", { collection_id: 0, payout_id: 1 }, NOW);
  requestPayout(chain, 2, NOW);
  approvePayout(chain, 2, NOW);
  chain.emit(
    "payout_executed",
    { collection_id: 0, payout_id: 2, approved_by: OFFICER_3, payee: PAYEE, amount: "60000000" },
    NOW,
  );
  chain.emit("collection_closed", { collection_id: 0, balance: "1" }, NOW);
  chain.emit("refunded", { collection_id: 0, member: MEMBER_1, amount: "1" }, NOW);
  const change = { group_id: 0, old: OFFICER_3, new: NEW_OFFICER };
  chain.emit("officer_change_proposed", { ...change, proposer: OFFICER_1 }, NOW);
  chain.emit("officer_changed", change, NOW);
}

test("saves every kind of event and what follows from it", async () => {
  wholeStory();
  await catchUp(options);

  const types = await database.query<{ type: string }>("SELECT DISTINCT type FROM events");
  expect(types).toHaveLength(14);
  expect(log.warn).not.toHaveBeenCalled();
  expect(await database.query("SELECT id, status FROM payouts ORDER BY id")).toEqual([
    { id: 0, status: "failed" },
    { id: 1, status: "cancelled" },
    { id: 2, status: "executed" },
  ]);
  expect(await database.query("SELECT address FROM payers WHERE has_left")).toEqual([
    { address: MEMBER_1 },
  ]);
});

test("reading everything again changes nothing", async () => {
  wholeStory();
  await catchUp(options);
  const before = await snapshot();

  await database.query("UPDATE indexer SET cursor = NULL");
  await catchUp(options);

  expect(await snapshot()).toEqual(before);
});

test("a rebuild from an empty database, in smaller pages, gives the same result", async () => {
  wholeStory();
  await catchUp(options);
  const before = await snapshot();

  chain.pageSize = 3;
  await prepare();
  await catchUp(options);

  expect(await snapshot()).toEqual(before);
});

test("stopping halfway through a page saves none of it, and a restart finishes it", async () => {
  fundedCollection(chain, NOW);
  await catchUp(options);
  const [events, position] = [await eventCount(), await cursor()];

  requestPayout(chain, 0, NOW);
  approvePayout(chain, 0, NOW);
  const crashing: typeof database = {
    ...database,
    transaction: (work) =>
      database.transaction((tx) =>
        work({
          query: (text, values) =>
            text.includes("status = 'approved'")
              ? Promise.reject(new Error("crash"))
              : tx.query(text, values),
        }),
      ),
  };
  await expect(catchUp({ ...options, database: crashing })).rejects.toThrow("crash");
  expect(await eventCount()).toBe(events);
  expect(await cursor()).toBe(position);

  await catchUp(options);
  expect(await eventCount()).toBe(chain.events.length);
});

test("an RPC error changes nothing, and the next run continues", async () => {
  fundedCollection(chain, NOW);
  chain.failure = new Error("RPC is down");
  await expect(catchUp(options)).rejects.toThrow("RPC is down");
  expect(await eventCount()).toBe(0);

  chain.failure = undefined;
  await catchUp(options);
  expect(await eventCount()).toBe(chain.events.length);
});

test("an RPC error is not mistaken for having nothing new", async () => {
  await catchUp(options);
  await catchUp(options);
  chain.latest += 2;
  chain.failure = new Error("RPC is down");
  await expect(catchUp(options)).rejects.toThrow("RPC is down");
});

test("starts at the configured ledger", async () => {
  const read = vi.spyOn(chain, "read");
  await catchUp({ ...options, startLedger: 60 });
  expect(read).toHaveBeenCalledWith({ startLedger: 60 });
});

test("a cursor the RPC no longer has logs an error and continues from the oldest", async () => {
  await catchUp(options);
  chain.latest = 5_000;
  chain.oldest = 4_000;
  fundedCollection(chain, NOW);

  await catchUp(options);

  expect(log.error).toHaveBeenCalledWith(expect.stringContaining("History has a gap"));
  expect(await eventCount()).toBe(chain.events.length);
});

test("skips an event type it does not know, and keeps going", async () => {
  chain.add("something_new", {}, NOW);
  fundedCollection(chain, NOW);
  await catchUp(options);

  expect(log.warn).toHaveBeenCalledOnce();
  expect(await eventCount()).toBe(chain.events.length - 1);
});

test("saves a note that is not valid text", async () => {
  fundedCollection(chain, NOW);
  requestPayout(chain, 0, NOW, { note: "a\0b" });
  requestPayout(chain, 1, NOW, { note: new Uint8Array([0x61, 0xff]) });

  await catchUp(options);

  expect(await database.query("SELECT note FROM payouts ORDER BY id")).toEqual([
    { note: "ab" },
    { note: "a\uFFFD" },
  ]);
});

test("refuses a database that belongs to another contract", async () => {
  await expect(claimDatabase({ ...options, contractId: PAYEE })).rejects.toThrow(
    "belongs to contract",
  );
  await catchUp({ ...options, contractId: PAYEE });
  expect(chain.reads).toBe(0);
});

test("migrating again changes nothing", async () => {
  await migrate(database);
  expect(await database.query("SELECT count(*) FROM indexer")).toEqual([{ count: 1 }]);
});
