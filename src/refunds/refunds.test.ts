import { Networks, scValToNative, xdr } from "@stellar/stellar-sdk";
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import { migrate } from "../database/migrate.ts";
import { catchUp, claimDatabase } from "../indexer/indexer.ts";
import { RelayError } from "../relay/errors.ts";
import type { RelayNetwork } from "../relay/network.ts";
import { contractAddress, TestChain } from "../testing/chain.ts";
import { createTestDatabase } from "../testing/database.ts";
import {
  approvePayout,
  CONTRACT,
  fundedCollection,
  MEMBER_1,
  MEMBER_2,
  requestPayout,
} from "../testing/story.ts";
import { sendDueRefunds } from "./refunds.ts";

const START = new Date("2026-12-24T12:00:00Z").getTime();
const FAILED = 1;
/** Collection 1 closes ten minutes after the start. */
const DEADLINE = 10;

const database = createTestDatabase();
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

let chain: TestChain;
let time: Date;
let status: string;
let refunded: Set<string>;
/** What the contract answers for someone who already has their money. */
let refusal: number;
/** Stands in for the network, with the contract's own refund rules. */
let network: { [Name in keyof RelayNetwork]: ReturnType<typeof vi.fn<RelayNetwork[Name]>> };

const at = (minutes: number) => new Date(START + minutes * 60_000);

function argumentsOf(func: xdr.HostFunction) {
  if (func.type !== "hostFunctionTypeInvokeContract") throw new Error("Not a call");
  const { functionName, args } = func.invokeContract;
  return { name: functionName.toString(), args: args.map((arg) => scValToNative(arg)) };
}

const sent = () =>
  network.submit.mock.calls.map(
    ([func]) => argumentsOf(xdr.HostFunction.fromXdr(func, "base64")).args[1],
  );

/** Moves the clock, then does what the background jobs do. */
async function runAt(minutes: number, { indexing = true } = {}) {
  time = at(minutes);
  if (indexing) {
    await catchUp({ database, source: chain, contractId: CONTRACT, startLedger: 0, log, now: () => time });
  }
  await sendDueRefunds({
    database,
    network,
    contractId: CONTRACT,
    networkPassphrase: Networks.TESTNET,
    maxResourceFee: 1_000n,
    log,
    now: () => time,
  });
}

function openCollection(id: number, groupId = 0) {
  chain.emit(
    "collection_opened",
    {
      group_id: groupId,
      collection_id: id,
      title: "Nets",
      amount: "50000000",
      target: "5000000000",
      deadline: String(at(DEADLINE).getTime() / 1000),
      notice: "3600",
    },
    at(0),
  );
}

function pay(collectionId: number, member: string) {
  chain.emit(
    "paid",
    { collection_id: collectionId, member, amount: "50000000", paid_at: "1" },
    at(1),
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  chain = new TestChain();
  time = at(0);
  status = "Failed";
  refunded = new Set();
  refusal = 16;
  network = {
    simulate: vi.fn(async (func) => {
      if (refunded.has(argumentsOf(func).args[1])) {
        throw new RelayError(400, "SIMULATION_FAILED", `HostError: Error(Contract, #${refusal})\n\nEvent log`);
      }
      return 100n;
    }),
    read: vi.fn(async () =>
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("status"),
          val: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(status)]),
        }),
      ]),
    ),
    submit: vi.fn(async (func) => {
      const [id, member] = argumentsOf(xdr.HostFunction.fromXdr(func, "base64")).args;
      refunded.add(member);
      chain.emit("refunded", { collection_id: id, member, amount: "50000000" }, time);
      return { transactionId: "id", hash: "ab", status: "confirmed" };
    }),
  };
  await database.reset();
  await migrate(database);
  await claimDatabase({ database, contractId: CONTRACT, now: () => time });
  // Collection 0 reaches its target. Its deadline is a day later.
  fundedCollection(chain, at(0));
  openCollection(FAILED);
  pay(FAILED, MEMBER_1);
  pay(FAILED, MEMBER_2);
});

afterAll(() => database.close());

test("refunds every payer once the deadline has passed, and never twice", async () => {
  await runAt(DEADLINE - 1);
  expect(network.read).not.toHaveBeenCalled();

  await runAt(DEADLINE + 1);
  expect(sent().sort()).toEqual([MEMBER_1, MEMBER_2].sort());
  const [func, auth] = network.submit.mock.calls[0]!;
  expect(argumentsOf(xdr.HostFunction.fromXdr(func, "base64"))).toMatchObject({
    name: "refund",
    args: [FAILED, expect.any(String)],
  });
  expect(auth).toEqual([]);

  // The funded collection's deadline has passed by now too.
  await runAt(DEADLINE + 2);
  await runAt(2 * 24 * 60);
  expect(network.submit).toHaveBeenCalledTimes(2);
  expect(network.read).toHaveBeenCalledTimes(1);
  expect(log.error).not.toHaveBeenCalled();
});

test("asks the contract first, and sends nothing if it has not failed", async () => {
  status = "Open";
  await runAt(DEADLINE + 1);
  expect(network.submit).not.toHaveBeenCalled();

  status = "Failed";
  await runAt(DEADLINE + 2);
  expect(network.submit).toHaveBeenCalledTimes(2);
});

test("one refund that fails does not stop the others, and is tried again", async () => {
  const send = network.submit.getMockImplementation()!;
  let broken = true;
  network.submit.mockImplementation(async (func, auth) => {
    const member = argumentsOf(xdr.HostFunction.fromXdr(func, "base64")).args[1];
    if (member === MEMBER_1 && broken) throw new Error("no channel is free");
    return send(func, auth);
  });

  await runAt(DEADLINE + 1);
  expect([...refunded]).toEqual([MEMBER_2]);
  expect(log.error).toHaveBeenCalledExactlyOnceWith(
    `The refund of ${MEMBER_1} from collection 1 failed, trying again later: no channel is free`,
  );

  broken = false;
  await runAt(DEADLINE + 1.5);
  expect(refunded.size).toBe(1);
  await runAt(DEADLINE + 2);
  expect([...refunded]).toEqual([MEMBER_2, MEMBER_1]);
  expect(network.submit).toHaveBeenCalledTimes(3);
});

test("waits longer after each failure, up to ten minutes", async () => {
  network.submit.mockRejectedValue(new Error("down"));
  const attempts: number[] = [];
  for (let minute = 1; minute <= 40; minute += 1) {
    const before = network.submit.mock.calls.length;
    await runAt(DEADLINE + minute);
    if (network.submit.mock.calls.length > before) attempts.push(minute);
  }
  expect(attempts).toEqual([1, 2, 4, 8, 16, 26, 36]);
});

test("a payer who already has their money back counts as refunded", async () => {
  refunded.add(MEMBER_1);
  await runAt(DEADLINE + 1);
  await runAt(DEADLINE + 60);

  expect(sent()).toEqual([MEMBER_2]);
  // Once each: the first member is not asked about again.
  expect(network.simulate).toHaveBeenCalledTimes(2);
  expect(log.error).not.toHaveBeenCalled();
});

test("running again before the indexer sees the refunds sends nothing more", async () => {
  await runAt(DEADLINE + 1);
  await runAt(DEADLINE + 1.1, { indexing: false });
  await runAt(DEADLINE + 5, { indexing: false });
  expect(network.submit).toHaveBeenCalledTimes(2);
});

test("two copies of the app running at once send each refund once", async () => {
  await runAt(DEADLINE - 1);
  await Promise.all([
    runAt(DEADLINE + 1, { indexing: false }),
    runAt(DEADLINE + 1, { indexing: false }),
  ]);
  expect(network.submit).toHaveBeenCalledTimes(2);
});

test("refunds a large group in batches", async () => {
  const others = Array.from({ length: 30 }, (_, index) => contractAddress(100 + index));
  for (const member of others) pay(FAILED, member);

  let running = 0;
  let most = 0;
  const send = network.submit.getMockImplementation()!;
  network.submit.mockImplementation(async (func, auth) => {
    running += 1;
    most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, 1));
    running -= 1;
    return send(func, auth);
  });

  await runAt(DEADLINE + 1);
  expect(refunded).toEqual(new Set([MEMBER_1, MEMBER_2, ...others]));
  expect(most).toBe(10);
});

test("a problem with one collection does not stop the next", async () => {
  openCollection(2);
  pay(2, MEMBER_1);
  network.read.mockRejectedValueOnce(new Error("fetch failed"));

  await runAt(DEADLINE + 1);
  expect(network.submit).toHaveBeenCalled();
  expect(log.error).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/^Refunding collection \d failed, trying again soon: fetch failed$/),
  );
});

test("does not pay for a refund over the fee limit", async () => {
  network.simulate.mockResolvedValue(1_001n);
  await runAt(DEADLINE + 1);
  expect(network.submit).not.toHaveBeenCalled();
});

test("leaves groups that use another token alone", async () => {
  chain.emit(
    "group_created",
    { group_id: 1, creator: MEMBER_1, token: contractAddress(9), officers: [MEMBER_1] },
    at(0),
  );
  openCollection(2, 1);
  pay(2, MEMBER_1);

  await runAt(DEADLINE + 1);
  expect(network.read).toHaveBeenCalledTimes(1);
  expect(argumentsOf(network.read.mock.calls[0]![0])).toEqual({
    name: "get_collection",
    args: [FAILED],
  });
});

describe("a collection that closes because someone chipped back", () => {
  const OTHERS = [MEMBER_2, ...[10, 11, 12].map(contractAddress)];
  const chipBack = (member: string, minutes: number) =>
    chain.emit("chipped_back", { collection_id: 2, member, amount: "50000000" }, at(minutes));

  /** Five people pay 5 XLM each, and a payout waits. The deadline is far away. */
  function fivePaid(target: string) {
    chain.emit(
      "collection_opened",
      {
        group_id: 0,
        collection_id: 2,
        title: "Football",
        amount: "50000000",
        target,
        deadline: String(at(10_000).getTime() / 1000),
        notice: "3600",
      },
      at(0),
    );
    for (const member of [MEMBER_1, ...OTHERS]) pay(2, member);
    requestPayout(chain, 0, at(1), { collectionId: 2 });
    approvePayout(chain, 0, at(1), 2);
  }

  beforeEach(() => {
    status = "Closed";
  });

  test("refunds the four who are still in, once, before the deadline", async () => {
    fivePaid("250000000");
    await runAt(2);
    expect(network.read).not.toHaveBeenCalled();

    chipBack(MEMBER_1, 3);
    chain.emit("collection_closed", { collection_id: 2, balance: "200000000" }, at(3));
    await runAt(3);
    expect(sent().sort()).toEqual([...OTHERS].sort());

    await database.query("UPDATE indexer SET cursor = NULL");
    await runAt(4);
    await runAt(9);
    expect(network.submit).toHaveBeenCalledTimes(4);
    expect(log.error).not.toHaveBeenCalled();
  });

  test("does nothing while enough people are still in", async () => {
    fivePaid("200000000");
    chipBack(MEMBER_1, 3);
    await runAt(4);
    expect(network.read).not.toHaveBeenCalled();
    expect(network.submit).not.toHaveBeenCalled();
  });

  test("someone who chips back just before their refund counts as done", async () => {
    fivePaid("250000000");
    chipBack(MEMBER_1, 3);
    chain.emit("collection_closed", { collection_id: 2, balance: "200000000" }, at(3));
    refunded.add(MEMBER_2);
    refusal = 28;

    await runAt(3);
    await runAt(5, { indexing: false });
    expect(sent()).not.toContain(MEMBER_2);
    expect(network.simulate).toHaveBeenCalledTimes(4 + 3);
    expect(log.error).not.toHaveBeenCalled();
  });
});
