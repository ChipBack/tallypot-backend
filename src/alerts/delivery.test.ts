import { Networks } from "@stellar/stellar-sdk";
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Database } from "../database/database.ts";
import { migrate } from "../database/migrate.ts";
import { catchUp, claimDatabase } from "../indexer/indexer.ts";
import { TestChain } from "../testing/chain.ts";
import { createTestDatabase } from "../testing/database.ts";
import { createSubscription, TestPush } from "../testing/push.ts";
import {
  approvePayout,
  CONTRACT,
  fundedCollection,
  MEMBER_1,
  MEMBER_2,
  OFFICER_1,
  OFFICER_2,
  PAYEE,
  requestPayout,
} from "../testing/story.ts";
import { sendDueAlerts } from "./delivery.ts";
import { addDevice } from "./devices.ts";

const START = new Date("2026-12-24T12:00:00Z").getTime();
const APPROVED = "payout-0-approved";
const REMINDER = "payout-0-reminder";
const RESULT = "payout-0-result";

const database = createTestDatabase();
const phone1 = createSubscription("phone-1");
const phone2 = createSubscription("phone-2");
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

let chain: TestChain;
let push: TestPush;
let time: Date;

const at = (minutes: number) => new Date(START + minutes * 60_000);

const index = () =>
  catchUp({
    database,
    source: chain,
    contractId: CONTRACT,
    startLedger: 0,
    log,
    now: () => time,
  });

const send = (using: Database = database) =>
  sendDueAlerts({
    database: using,
    push,
    networkPassphrase: Networks.TESTNET,
    log,
    now: () => time,
  });

/** Moves the clock, then does what the background jobs do. */
async function runAt(minutes: number) {
  time = at(minutes);
  await index();
  await send();
}

beforeEach(async () => {
  vi.clearAllMocks();
  chain = new TestChain();
  push = new TestPush();
  time = at(0);
  await database.reset();
  await migrate(database);
  await claimDatabase({ database, contractId: CONTRACT, now: () => time });
  await addDevice(database, MEMBER_1, phone1);
  await addDevice(database, MEMBER_2, phone2);
  fundedCollection(chain, at(1));
  requestPayout(chain, 0, at(2));
});

afterAll(() => database.close());

function finish(type: "payout_failed" | "payout_cancelled", minutes: number) {
  chain.emit(type, { collection_id: 0, payout_id: 0 }, at(minutes));
}

function chipBack(member: string, minutes: number) {
  chain.emit("chipped_back", { collection_id: 0, member, amount: "50000000" }, at(minutes));
}

describe("what is sent, and when", () => {
  test("payers hear about the approval, get a reminder and learn the result", async () => {
    await runAt(5);
    expect(push.sent).toEqual([]);

    approvePayout(chain, 0, at(10));
    await runAt(10);
    expect(push.tags).toEqual([APPROVED, APPROVED]);

    await runAt(54);
    expect(push.sent).toHaveLength(2);
    await runAt(55); // A quarter of the hour is left.
    expect(push.tags.slice(2)).toEqual([REMINDER, REMINDER]);

    chain.emit(
      "payout_executed",
      { collection_id: 0, payout_id: 0, approved_by: OFFICER_2, payee: PAYEE, amount: "60000000" },
      at(71),
    );
    await runAt(71);
    expect(push.tags.slice(4)).toEqual([RESULT, RESULT]);
    expect(push.sent.at(-1)?.payload.status).toBe("executed");
  });

  test("only payers are told", async () => {
    await addDevice(database, OFFICER_1, createSubscription("officer"));
    approvePayout(chain, 0, at(10));
    await runAt(10);
    expect(push.sent.map(({ endpoint }) => endpoint).sort()).toEqual([
      phone1.endpoint,
      phone2.endpoint,
    ]);
  });

  test("someone who chipped back gets no more alerts", async () => {
    approvePayout(chain, 0, at(10));
    await runAt(10);
    chipBack(MEMBER_1, 20);
    await runAt(55);
    finish("payout_failed", 71);
    await runAt(71);

    const tagsFor = (endpoint: string) =>
      push.sent.filter((sent) => sent.endpoint === endpoint).map(({ payload }) => payload.tag);
    expect(tagsFor(phone1.endpoint)).toEqual([APPROVED]);
    expect(tagsFor(phone2.endpoint)).toEqual([APPROVED, REMINDER, RESULT]);
  });

  test("a cancelled payout sends no reminder", async () => {
    approvePayout(chain, 0, at(10));
    await runAt(10);
    finish("payout_cancelled", 20);
    await runAt(20);
    await runAt(60);
    expect(push.tags).toEqual([APPROVED, APPROVED, RESULT, RESULT]);
  });

  test("cancelling a payout that was never approved sends nothing", async () => {
    finish("payout_cancelled", 10);
    await runAt(10);
    expect(push.sent).toEqual([]);
  });

  test("a message that waits is replaced by newer news of the same payout", async () => {
    approvePayout(chain, 0, at(10));
    await runAt(10);
    expect(push.sent[0]?.message).toMatchObject({
      topic: "payout-0",
      urgent: true,
      ttlSeconds: 14 * 24 * 60 * 60 + 60 * 60,
    });
  });
});

describe("a collection that closes", () => {
  const CLOSED = "payout-0-closed";
  const close = (minutes: number) => {
    chipBack(MEMBER_1, minutes);
    chain.emit("collection_closed", { collection_id: 0, balance: "50000000" }, at(minutes));
  };
  const refund = (minutes: number) =>
    chain.emit("refunded", { collection_id: 0, member: MEMBER_2, amount: "50000000" }, at(minutes));

  beforeEach(async () => {
    approvePayout(chain, 0, at(10));
    await runAt(10);
    push.sent.length = 0;
  });

  test("tells everyone still in, once, and says nothing more about the payout", async () => {
    close(20);
    await runAt(20);
    expect(push.sent.map(({ endpoint }) => endpoint)).toEqual([phone2.endpoint]);
    expect(push.sent[0]?.payload).toMatchObject({
      tag: CLOSED,
      body: '"Kit" is closed. Someone chipped back, so everyone is getting their share back.',
    });

    await database.query("UPDATE indexer SET cursor = NULL");
    await runAt(55); // When the reminder would be due.
    finish("payout_failed", 71);
    await runAt(71);
    expect(push.tags).toEqual([CLOSED]);
  });

  test("still tells someone whose refund came first", async () => {
    close(20);
    refund(20);
    await runAt(20);
    expect(push.tags).toEqual([CLOSED]);
    expect(push.sent[0]?.endpoint).toBe(phone2.endpoint);
  });

  test("keeps trying a phone that failed, after its owner was refunded", async () => {
    push.results.set(phone2.endpoint, "retry");
    close(20);
    await runAt(20);
    push.results.clear();
    refund(21);
    await runAt(21);
    expect(push.tags).toEqual([CLOSED]);
  });

  test("a payout that failed without closing it still sends its result", async () => {
    chipBack(MEMBER_1, 20);
    finish("payout_failed", 71);
    await runAt(71);
    expect(push.tags).toEqual([RESULT]);
  });
});

describe("the first sync and outages", () => {
  test("events from before the first sync send nothing, but a coming reminder does", async () => {
    approvePayout(chain, 0, at(-30));
    await runAt(0);
    expect(push.sent).toEqual([]);

    await runAt(15);
    expect(push.tags).toEqual([REMINDER, REMINDER]);
  });

  test("after an outage a waiting payout is announced once, without a second alert", async () => {
    await runAt(5);
    approvePayout(chain, 0, at(10));
    await runAt(65);
    await runAt(66);
    expect(push.tags).toEqual([APPROVED, APPROVED]);
  });

  test("a payout that ended during an outage only sends its result", async () => {
    await runAt(5);
    approvePayout(chain, 0, at(10));
    finish("payout_cancelled", 20);
    await runAt(30);
    expect(push.tags).toEqual([RESULT, RESULT]);
  });
});

describe("never twice", () => {
  beforeEach(async () => {
    approvePayout(chain, 0, at(10));
    await runAt(10);
    push.sent.length = 0;
  });

  test("not after a restart or when the events are read again", async () => {
    await database.query("UPDATE indexer SET cursor = NULL");
    await runAt(11);
    await runAt(12);
    expect(push.sent).toEqual([]);
  });

  test("not to one device that has two paying wallets", async () => {
    await addDevice(database, MEMBER_2, phone1);
    await runAt(55);
    expect(push.tags).toEqual([REMINDER, REMINDER]);
  });

  test("not when two copies of the app send at once", async () => {
    time = at(55);
    await Promise.all([send(), send()]);
    expect(push.sent).toHaveLength(2);
  });
});

describe("failures", () => {
  test("a dead device is removed and does not stop the rest", async () => {
    push.results.set(phone1.endpoint, "gone");
    approvePayout(chain, 0, at(10));
    await runAt(10);

    expect(push.sent.map(({ endpoint }) => endpoint)).toEqual([phone2.endpoint]);
    expect(await database.query("SELECT address FROM devices")).toEqual([{ address: MEMBER_2 }]);
  });

  test("a device that throws does not stop the rest", async () => {
    push.results.set(phone1.endpoint, new Error("unexpected"));
    approvePayout(chain, 0, at(10));
    await runAt(10);
    expect(push.sent.map(({ endpoint }) => endpoint)).toEqual([phone2.endpoint]);
  });

  test("a busy push service is tried again, then not after it worked", async () => {
    push.results.set(phone1.endpoint, "retry");
    approvePayout(chain, 0, at(10));
    await runAt(10);
    await send();
    expect(push.sent).toHaveLength(1);

    push.results.clear();
    await runAt(10.1);
    await runAt(12);
    expect(push.sent.map(({ endpoint }) => endpoint)).toEqual([phone2.endpoint, phone1.endpoint]);
  });

  test("a retry stops once the payout has ended", async () => {
    push.results.set(phone1.endpoint, "retry");
    push.results.set(phone2.endpoint, "retry");
    approvePayout(chain, 0, at(10));
    await runAt(10);

    push.results.clear();
    finish("payout_cancelled", 11);
    await runAt(11);
    expect(push.tags).toEqual([RESULT, RESULT]);
  });

  test("a refused message is not tried again", async () => {
    push.results.set(phone1.endpoint, "refused");
    approvePayout(chain, 0, at(10));
    await runAt(10);
    push.results.clear();
    await runAt(50);
    expect(push.sent).toHaveLength(1);
    expect(log.error).toHaveBeenCalledWith(
      "The approved alert for payout 0 was refused by a push service (test refused)",
    );
  });

  test("a crash between sending and saving sends again, with the same tag", async () => {
    approvePayout(chain, 0, at(10));
    time = at(10);
    await index();
    await send({
      ...database,
      query: (text, values) =>
        text.includes("finished_at = $2")
          ? Promise.reject(new Error("crash"))
          : database.query(text, values),
    });
    expect(push.sent).toHaveLength(2);

    await runAt(11);
    await runAt(12);
    expect(push.tags).toEqual(Array(4).fill(APPROVED));
  });
});
