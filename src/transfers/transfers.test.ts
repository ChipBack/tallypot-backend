import { Account, Keypair, MuxedAccount } from "@stellar/stellar-sdk";
import { afterAll, beforeEach, expect, test, vi } from "vitest";
import { buildApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import type { Database } from "../database/database.ts";
import { migrate } from "../database/migrate.ts";
import { catchUp, claimDatabase } from "../indexer/indexer.ts";
import { RelayError } from "../relay/errors.ts";
import type { RelayNetwork } from "../relay/network.ts";
import { TestChain } from "../testing/chain.ts";
import { createTestDatabase } from "../testing/database.ts";
import {
  approvePayout,
  CONTRACT,
  fundedCollection,
  MEMBER_1,
  OFFICER_1,
  OFFICER_2,
  PAYEE,
  requestPayout,
} from "../testing/story.ts";
import { signTransfer, XLM } from "../testing/transfer.ts";
import { confirmTransfers } from "./transfers.ts";

const NOW = new Date("2026-12-24T12:00:00Z");
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const FIVE_XLM = 50_000_000n;
const HASH = "ab".repeat(32);

const ada = Keypair.random();
const ben = Keypair.random().publicKey();
const database = createTestDatabase();
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const network = {
  simulate: vi.fn<RelayNetwork["simulate"]>(),
  read: vi.fn<RelayNetwork["read"]>(),
  submit: vi.fn<RelayNetwork["submit"]>(),
};
let chain: TestChain;
let app: ReturnType<typeof newApp>;

const newApp = (using: Database = database) =>
  buildApp({
    config: loadConfig({ CONTRACT_ID: CONTRACT, RELAYER_API_KEY: "key" }),
    database: using,
    network,
  });

async function send(to: string, amount = FIVE_XLM) {
  const payload = await signTransfer(ada, { to, amount });
  return app.inject({ method: "POST", url: "/relay", payload });
}

/** The relay does not wait for the save, so this does. */
const saved = (count: number) =>
  vi.waitFor(async () =>
    expect(await database.query("SELECT 1 FROM transfers")).toHaveLength(count),
  );

const confirm = (now = NOW) =>
  confirmTransfers({ database, source: chain, now: () => now });

const index = () =>
  catchUp({ database, source: chain, contractId: CONTRACT, startLedger: 0, log });

async function historyOf(address: string, query = "") {
  const response = await app.inject({ url: `/wallets/${address}/history${query}` });
  expect(response.statusCode).toBe(200);
  return response.json();
}

beforeEach(async () => {
  vi.clearAllMocks();
  network.simulate.mockResolvedValue(100n);
  network.submit.mockResolvedValue({ transactionId: "id", hash: HASH, status: "confirmed" });
  chain = new TestChain();
  app = newApp();
  await database.reset();
  await migrate(database);
  await claimDatabase({ database, contractId: CONTRACT });
});

afterAll(() => database.close());

test("both wallets see money that was sent, once the network confirms it", async () => {
  expect((await send(ben)).json()).toMatchObject({ success: true, data: { hash: HASH } });
  await saved(1);
  await confirm();
  expect(await historyOf(ben)).toEqual([]);

  chain.confirm(HASH, NOW);
  await confirm();
  const row = {
    id: expect.stringMatching(/^\d{19}-\d{10}$/),
    groupId: null,
    collectionId: null,
    payoutId: null,
    amount: "50000000",
    by: null,
    token: XLM,
    at: NOW.toISOString(),
    txHash: HASH,
  };
  expect(await historyOf(ada.publicKey())).toEqual([{ ...row, type: "sent", address: ben }]);
  expect(await historyOf(ben)).toEqual([
    { ...row, type: "received", address: ada.publicKey() },
  ]);
  expect(await historyOf(MEMBER_1)).toEqual([]);
});

test("a transfer that timed out is listed if it still went through", async () => {
  network.submit.mockRejectedValue(
    new RelayError(400, "WAIT_TIMEOUT", "It may still submit.", { id: "id", hash: HASH }),
  );
  expect((await send(ben)).json()).toMatchObject({ success: false });
  await saved(1);
  chain.confirm(HASH, NOW);
  await confirm();
  expect(await historyOf(ben)).toHaveLength(1);
});

test("a transfer that failed, or never arrived, is dropped", async () => {
  await send(ben);
  await saved(1);
  await database.query("UPDATE transfers SET saved_at = $1", [NOW]);
  await confirm(later(59));
  await saved(1);
  await confirm(later(61));
  await saved(0);

  await send(ben);
  await saved(1);
  chain.results.set(HASH, { status: "failed" });
  await confirm();
  await saved(0);
});

test("a transfer refused before it was sent is not saved", async () => {
  network.submit.mockRejectedValue(new RelayError(400, "SUBMISSION_FAILED", "no"));
  await send(ben);
  network.submit.mockRejectedValue(new Error("fetch failed"));
  await send(ben);
  await new Promise((resolve) => setTimeout(resolve, 50));
  await saved(0);
});

test("sending nothing, or to yourself, is not money sent", async () => {
  await send(ben, 0n);
  await send(ada.publicKey());
  await new Promise((resolve) => setTimeout(resolve, 50));
  await saved(0);
});

test("money sent to an address with a number added shows for its account", async () => {
  const muxed = new MuxedAccount(new Account(ben, "0"), "42").accountId();
  await send(muxed);
  await saved(1);
  chain.confirm(HASH, NOW);
  await confirm();
  expect(await historyOf(ben)).toHaveLength(1);
});

test("a payment still works when the list cannot be saved", async () => {
  app = newApp({ ...database, query: () => Promise.reject(new Error("down")) });
  expect((await send(ben)).statusCode).toBe(200);
});

test("lists only events where this wallet's money moved, with their group and token", async () => {
  fundedCollection(chain, NOW);
  requestPayout(chain, 0, NOW);
  approvePayout(chain, 0, NOW);
  chain.emit("chipped_back", { collection_id: 0, member: MEMBER_1, amount: "50000000" }, NOW);
  chain.emit(
    "payout_executed",
    { collection_id: 0, payout_id: 0, approved_by: OFFICER_2, payee: PAYEE, amount: "50000000" },
    NOW,
  );
  chain.emit("refunded", { collection_id: 0, member: MEMBER_1, amount: "7" }, NOW);
  await index();

  const types = async (address: string) =>
    (await historyOf(address)).map(({ type }: { type: string }) => type);
  expect(await types(MEMBER_1)).toEqual(["refunded", "chipped_back", "paid"]);
  expect(await types(OFFICER_1)).toEqual([]);
  expect(await historyOf(PAYEE)).toEqual([
    {
      id: expect.any(String),
      type: "payout_executed",
      groupId: 0,
      collectionId: 0,
      payoutId: 0,
      address: PAYEE,
      amount: "50000000",
      by: null,
      token: XLM,
      at: NOW.toISOString(),
      txHash: expect.any(String),
    },
  ]);
});

test("pages through events and transfers together, newest first", async () => {
  const wallet = ada.publicKey();
  fundedCollection(chain, NOW);
  const pay = () =>
    chain.emit("paid", { collection_id: 0, member: wallet, amount: "1", paid_at: "1" }, NOW);
  const transfer = async (hash: string) => {
    network.submit.mockResolvedValue({ transactionId: "id", hash, status: "confirmed" });
    await send(ben);
    chain.confirm(hash, NOW);
  };
  await transfer("01".repeat(32));
  pay();
  await transfer("02".repeat(32));
  await saved(2);
  await index();
  await confirm();
  chain.emit("refunded", { collection_id: 0, member: wallet, amount: "1" }, NOW);
  await index();

  const all = await historyOf(wallet);
  expect(all.map(({ type }: { type: string }) => type)).toEqual([
    "refunded",
    "sent",
    "paid",
    "sent",
  ]);
  const first = await historyOf(wallet, "?limit=2");
  const second = await historyOf(wallet, `?limit=2&before=${first[1].id}`);
  expect([...first, ...second]).toEqual(all);
});

test("refuses something that is not an address", async () => {
  expect((await app.inject({ url: `/wallets/${"C".repeat(56)}/history` })).statusCode).toBe(400);
  expect((await app.inject({ url: `/wallets/${ben}/history?limit=101` })).statusCode).toBe(400);
});
