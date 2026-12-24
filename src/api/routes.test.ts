import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { MAX_DEVICES } from "../alerts/devices.ts";
import { buildApp } from "../app.ts";
import { loadConfig } from "../config.ts";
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
  NEW_OFFICER,
  OFFICER_1,
  OFFICER_2,
  OFFICER_3,
  PAYEE,
  requestPayout,
} from "../testing/story.ts";

const NOW = new Date("2026-12-24T12:00:00Z");
const config = loadConfig({ CONTRACT_ID: CONTRACT });
const database = createTestDatabase();
const chain = new TestChain();
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const app = buildApp({ config, database, source: chain, push: new TestPush() });

const get = async (url: string) => {
  const response = await app.inject({ method: "GET", url });
  return { status: response.statusCode, body: response.json() };
};
const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload });

const index = () =>
  catchUp({ database, source: chain, contractId: CONTRACT, startLedger: 0, log });

function openCollection(id: number, groupId: number) {
  chain.emit(
    "collection_opened",
    {
      group_id: groupId,
      collection_id: id,
      title: "Kit",
      amount: "1",
      target: "1",
      deadline: "1",
      notice: "1",
    },
    NOW,
  );
}

beforeAll(async () => {
  await migrate(database);
  await claimDatabase({ database, contractId: CONTRACT });

  fundedCollection(chain, NOW);
  chain.emit("member_added", { group_id: 0, member: OFFICER_1 }, NOW);
  chain.emit("officer_changed", { group_id: 0, old: OFFICER_3, new: NEW_OFFICER }, NOW);
  requestPayout(chain, 5, NOW);
  approvePayout(chain, 5, NOW);
  await index();
});

afterAll(() => app.close());

describe("GET /wallets/:address/groups", () => {
  test.each([
    ["an officer who is also a member", OFFICER_1, ["officer", "member"]],
    ["an officer", OFFICER_2, ["officer"]],
    ["a member", MEMBER_1, ["member"]],
    ["a new officer", NEW_OFFICER, ["officer"]],
    ["a replaced officer", OFFICER_3, []],
    ["a stranger", PAYEE, []],
  ])("lists the groups of %s", async (_who, address, roles) => {
    const { body } = await get(`/wallets/${address}/groups`);
    expect(body).toEqual(roles.map((role) => ({ groupId: 0, role })));
  });

  test("refuses something that is not an address", async () => {
    expect((await get(`/wallets/${"C".repeat(56)}/groups`)).status).toBe(400);
    expect((await get("/wallets/short/groups")).status).toBe(400);
  });
});

describe("GET /groups/:id/history", () => {
  test("shows a collection that closed, with what is left for the others", async () => {
    chain.emit("group_created", { group_id: 1, creator: OFFICER_1, token: PAYEE, officers: [] }, NOW);
    openCollection(1, 1);
    chain.emit("collection_closed", { collection_id: 1, balance: "40" }, NOW);
    await index();

    expect((await get("/groups/1/history")).body).toEqual([
      expect.objectContaining({
        type: "collection_closed",
        collectionId: 1,
        payoutId: null,
        address: null,
        amount: "40",
      }),
    ]);
  });

  test("is newest first, with amounts as strings", async () => {
    const { body } = await get("/groups/0/history");
    expect(body.map(({ type }: { type: string }) => type)).toEqual([
      "payout_approved",
      "payout_requested",
      "paid",
      "paid",
    ]);
    expect(body[0]).toEqual({
      id: expect.stringMatching(/^\d{19}-\d{10}$/),
      type: "payout_approved",
      collectionId: 0,
      payoutId: 5,
      address: PAYEE,
      amount: "60000000",
      by: OFFICER_2,
      at: NOW.toISOString(),
      txHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(body[3]).toMatchObject({ payoutId: null, address: MEMBER_1, amount: "50000000" });
  });

  test("says which officer asked for a payout and who approved it, and nobody else", async () => {
    const payout = { collection_id: 2, payout_id: 9 };
    chain.emit("group_created", { group_id: 2, creator: OFFICER_1, token: PAYEE, officers: [] }, NOW);
    openCollection(2, 2);
    requestPayout(chain, 9, NOW, { collectionId: 2 });
    approvePayout(chain, 9, NOW, 2);
    chain.emit(
      "payout_executed",
      { ...payout, approved_by: OFFICER_2, payee: PAYEE, amount: "60000000" },
      NOW,
    );
    await index();

    const { body } = await get("/groups/2/history");
    expect(body.map(({ type, by }: { type: string; by: string }) => [type, by])).toEqual([
      ["payout_executed", null],
      ["payout_approved", OFFICER_2],
      ["payout_requested", OFFICER_1],
    ]);
  });

  test("continues from the last item of the page before", async () => {
    const { body: all } = await get("/groups/0/history");
    const { body: first } = await get("/groups/0/history?limit=3");
    const { body: second } = await get(`/groups/0/history?limit=3&before=${first[2].id}`);
    expect([...first, ...second]).toEqual(all);
  });

  test("is empty for a group that has none", async () => {
    expect(await get("/groups/99/history")).toEqual({ status: 200, body: [] });
  });

  test.each([
    "/groups/abc/history",
    "/groups/-1/history",
    "/groups/4294967296/history",
    "/groups/0/history?limit=0",
    "/groups/0/history?limit=101",
    "/groups/0/history?before=yesterday",
  ])("refuses %s", async (url) => {
    expect((await get(url)).status).toBe(400);
  });
});

test("GET /collections/:id/payouts lists the payouts", async () => {
  expect((await get("/collections/0/payouts")).body).toEqual([
    {
      payoutId: 5,
      status: "approved",
      payee: PAYEE,
      amount: "60000000",
      note: "Hall rent",
      requestedBy: OFFICER_1,
      requestedAt: "2026-12-24T12:00:00.000Z",
      approvedBy: OFFICER_2,
      payableAt: "2026-12-24T13:00:00.000Z",
      expiresAt: "2027-01-07T13:00:00.000Z",
    },
  ]);
  expect((await get("/collections/1/payouts")).body).toEqual([]);
});

test("GET /status says how far behind the indexer is", async () => {
  const { body } = await get("/status");
  expect(body.secondsBehind).toBeLessThan(60);
  expect(Date.parse(body.syncedAt)).not.toBeNaN();
});

describe("notifications", () => {
  const devices = (address: string) =>
    database.query("SELECT endpoint FROM devices WHERE address = $1", [address]);

  test("gives the public key", async () => {
    expect((await get("/notifications/key")).body).toEqual({ publicKey: "test-public-key" });
  });

  test("subscribing twice saves one device, and unsubscribing removes it", async () => {
    const subscription = createSubscription("one");
    const body = { address: MEMBER_1, subscription };
    expect((await post("/notifications/subscribe", body)).statusCode).toBe(204);
    expect((await post("/notifications/subscribe", body)).statusCode).toBe(204);
    expect(await devices(MEMBER_1)).toHaveLength(1);

    expect((await post("/notifications/unsubscribe", { subscription })).statusCode).toBe(204);
    expect(await devices(MEMBER_1)).toEqual([]);
  });

  test("refuses other servers, bad keys and bad addresses", async () => {
    const good = { address: MEMBER_1, subscription: createSubscription("two") };
    const bad = [
      {},
      { ...good, address: "C".repeat(56) },
      { ...good, subscription: { ...good.subscription, endpoint: "https://localhost/x" } },
      { ...good, subscription: { ...good.subscription, keys: { p256dh: "a", auth: "b" } } },
    ];
    for (const body of bad) {
      expect((await post("/notifications/subscribe", body)).statusCode).toBe(400);
    }
    expect(await devices(MEMBER_1)).toEqual([]);
  });

  test("limits the devices of one address, and keeps the ones it has", async () => {
    const subscribe = (name: string, remoteAddress: string) =>
      app.inject({
        method: "POST",
        url: "/notifications/subscribe",
        payload: { address: OFFICER_2, subscription: createSubscription(name) },
        remoteAddress,
      });
    for (let index = 0; index < MAX_DEVICES; index += 1) {
      expect((await subscribe(`device-${index}`, "203.0.113.1")).statusCode).toBe(204);
    }
    expect((await subscribe("one-more", "203.0.113.1")).statusCode).toBe(429);
    expect((await subscribe("one-more", "203.0.113.2")).statusCode).toBe(409);
    expect(await devices(OFFICER_2)).toHaveLength(MAX_DEVICES);
  });
});

describe("when it cannot answer", () => {
  const routes = [
    `/wallets/${MEMBER_1}/groups`,
    "/groups/0/history",
    "/collections/0/payouts",
    "/notifications/key",
    "/status",
  ];

  test.each(routes)("%s is 503 without a database, and /health still works", async (url) => {
    const relayOnly = buildApp({ config });
    expect((await relayOnly.inject({ url })).statusCode).toBe(503);
    expect((await relayOnly.inject({ url: "/health" })).json()).toEqual({ ok: true });
  });

  test("is 503 while the database holds another contract", async () => {
    const other = buildApp({ config: { ...config, contractId: PAYEE }, database });
    expect((await other.inject({ url: "/groups/0/history" })).statusCode).toBe(503);
  });

  test("is 503 and says nothing about the cause when the database fails", async () => {
    const broken = {
      ...database,
      query: () => Promise.reject(new Error("password=hunter2 refused")),
    };
    const response = await buildApp({ config, database: broken }).inject({ url: "/status" });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain("hunter2");
  });
});
