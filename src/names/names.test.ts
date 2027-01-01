import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import { buildApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { migrate } from "../database/migrate.ts";
import { catchUp, claimDatabase } from "../indexer/indexer.ts";
import { RelayError } from "../relay/errors.ts";
import type { RelayNetwork } from "../relay/network.ts";
import { TestChain } from "../testing/chain.ts";
import { createTestDatabase } from "../testing/database.ts";
import { signTransfer as prove } from "../testing/transfer.ts";
import { CONTRACT, MEMBER_1, MEMBER_2 } from "../testing/story.ts";
import { cleanName } from "./name.ts";

const officer = Keypair.random();
const otherOfficer = Keypair.random();
const member = Keypair.random();
const stranger = Keypair.random();
const groupOneMember = Keypair.random();

const database = createTestDatabase();
const network = {
  simulate: vi.fn<RelayNetwork["simulate"]>(),
  submit: vi.fn<RelayNetwork["submit"]>(),
};
const newApp = () =>
  buildApp({
    config: loadConfig({ CONTRACT_ID: CONTRACT }),
    database,
    // Only the parts these routes use.
    network: network as Partial<RelayNetwork> as RelayNetwork,
  });
let app = newApp();

async function post(url: string, payload: object) {
  const response = await app.inject({ method: "POST", url, payload });
  return {
    status: response.statusCode,
    body: response.body ? response.json() : undefined,
  };
}

async function getNames(code: string, group = 0) {
  const response = await app.inject({
    url: `/groups/${group}/names`,
    headers: { "x-invite-code": code },
  });
  return { status: response.statusCode, body: response.json() };
}

const invite = async (signer = officer, group = 0): Promise<string> =>
  (await post(`/groups/${group}/invite`, await prove(signer))).body.code;

const join = (code: string, address: string, name: string, group = 0) =>
  post(`/groups/${group}/join`, { code, address, name });

beforeEach(async () => {
  network.simulate.mockReset().mockResolvedValue(100n);
  network.submit.mockReset();
  app = newApp();
  await database.reset();
  await migrate(database);
  await claimDatabase({ database, contractId: CONTRACT });
  for (const [group, who, role] of [
    [0, officer, "officer"],
    [0, otherOfficer, "officer"],
    [0, member, "member"],
    [1, member, "officer"],
    [1, groupOneMember, "member"],
  ] as const) {
    await database.query("INSERT INTO group_roles (group_id, address, role) VALUES ($1, $2, $3)", [
      group,
      who.publicKey(),
      role,
    ]);
  }
});

afterAll(() => database.close());

test("someone joins with a code, and an officer sees the name by the address", async () => {
  const code = await invite();
  expect(code).toMatch(/^[\w-]{22}$/);

  expect(await join(code, MEMBER_1, "  Ada   Obi ")).toEqual({
    status: 200,
    body: { address: MEMBER_1, name: "Ada Obi" },
  });
  expect((await getNames(code)).body).toEqual([{ address: MEMBER_1, name: "Ada Obi" }]);
});

describe("who can get the code", () => {
  const notInGroup = { status: 403, body: { code: "NOT_IN_GROUP" } };

  test("officers and members get the same one, and nothing is sent", async () => {
    const code = await invite(member);
    expect(code).toMatch(/^[\w-]{22}$/);
    expect(await invite(officer)).toBe(code);
    expect(await invite(otherOfficer)).toBe(code);
    expect(network.submit).not.toHaveBeenCalled();
  });

  test.each([
    ["a stranger", stranger, 0],
    ["an officer of another group", officer, 1],
    ["a member of another group", groupOneMember, 0],
    ["anyone, for a group we have not seen", officer, 7],
  ])("%s cannot", async (_who, signer, group) => {
    expect(await post(`/groups/${group}/invite`, await prove(signer))).toMatchObject(notInGroup);
  });

  test("a replaced officer cannot, unless they are also a member", async () => {
    const chain = new TestChain();
    const [old, oldAndMember, next] = [Keypair.random(), Keypair.random(), Keypair.random()];
    const officers = [old.publicKey(), oldAndMember.publicKey()];
    chain.emit("group_created", { group_id: 2, creator: MEMBER_1, token: CONTRACT, officers });
    chain.emit("member_added", { group_id: 2, member: oldAndMember.publicKey() });
    const index = () =>
      catchUp({
        database,
        source: chain,
        contractId: CONTRACT,
        startLedger: 0,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });
    await index();
    const code = await invite(old, 2);
    expect(code).toMatch(/^[\w-]{22}$/);

    for (const address of officers) {
      chain.emit("officer_changed", { group_id: 2, old: address, new: next.publicKey() });
    }
    await index();
    expect(await post("/groups/2/invite", await prove(old))).toMatchObject(notInGroup);
    expect(await invite(oldAndMember, 2)).toBe(code);
  });

  test("the network must accept the signature", async () => {
    network.simulate.mockRejectedValue(new RelayError(400, "SIMULATION_FAILED", "bad"));
    expect((await post("/groups/0/invite", await prove(officer))).status).toBe(401);
  });

  test("a network problem is not blamed on the signature", async () => {
    network.simulate.mockRejectedValue(new Error("fetch failed"));
    expect((await post("/groups/0/invite", await prove(officer))).status).toBe(503);
  });

  test.each([
    ["a payment to someone else", { to: member.publicKey() }],
    ["an amount", { amount: 1n }],
    ["another token", { contract: CONTRACT }],
    ["another function", { name: "burn" }],
  ])("a signature for %s proves nothing", async (_what, change) => {
    const response = await post("/groups/0/invite", await prove(officer, change));
    expect(response.status).toBe(401);
    expect(network.simulate).not.toHaveBeenCalled();
  });

  test("nobody can use a signature by someone else", async () => {
    const { func } = await prove(officer);
    const { auth } = await prove(member);
    expect((await post("/groups/0/invite", { func, auth })).status).toBe(401);
    expect((await post("/groups/0/invite", { func, auth: [] })).status).toBe(401);
  });
});

describe("fixing a leak or a name", () => {
  const replace = async (signer = officer) =>
    post("/groups/0/invite/replace", await prove(signer));
  const remove = async (address: string, signer = officer) =>
    post("/groups/0/names/remove", { ...(await prove(signer)), address });

  test("a replaced code stops working, and the names stay", async () => {
    const old = await invite();
    await join(old, MEMBER_1, "Ada");
    const { status, body } = await replace(otherOfficer);
    expect(status).toBe(200);
    expect(body.code).toMatch(/^[\w-]{22}$/);
    expect(body.code).not.toBe(old);

    expect((await getNames(old)).status).toBe(403);
    expect((await join(old, MEMBER_2, "Ben")).status).toBe(403);
    expect(await invite()).toBe(body.code);
    expect(await invite(member)).toBe(body.code);
    expect((await getNames(body.code)).body).toEqual([{ address: MEMBER_1, name: "Ada" }]);
  });

  test("replacing a code before there is one makes one", async () => {
    const { body } = await replace();
    expect((await getNames(body.code)).body).toEqual([]);
  });

  test("a removed name can be entered again, and the others stay", async () => {
    const code = await invite();
    await join(code, MEMBER_1, "Rude");
    await join(code, MEMBER_2, "Ben");
    expect(await remove(MEMBER_1)).toEqual({ status: 204, body: undefined });
    expect((await remove(MEMBER_1)).status).toBe(204);
    expect((await getNames(code)).body).toEqual([{ address: MEMBER_2, name: "Ben" }]);
    expect((await join(code, MEMBER_1, "Ada")).body.name).toBe("Ada");
  });

  test("only this group's officers can do either", async () => {
    const code = await invite();
    await join(code, MEMBER_1, "Ada");
    expect((await replace(member)).body.code).toBe("NOT_OFFICER");
    expect((await remove(MEMBER_1, member)).body.code).toBe("NOT_OFFICER");
    network.simulate.mockRejectedValue(new RelayError(400, "SIMULATION_FAILED", "bad"));
    expect((await replace()).status).toBe(401);
    expect((await remove(MEMBER_1)).status).toBe(401);
    expect((await getNames(code)).body).toHaveLength(1);
  });

  test("removing needs a real address", async () => {
    expect((await remove("C".repeat(56))).body.code).toBe("BAD_ADDRESS");
    expect((await post("/groups/0/names/remove", await prove(officer))).status).toBe(400);
  });
});

describe("saving names", () => {
  test("the first name for an address stays", async () => {
    const code = await invite();
    await join(code, MEMBER_1, "Ada");
    expect((await join(code, MEMBER_1, "Someone else")).body.name).toBe("Ada");
    expect((await getNames(code)).body).toHaveLength(1);
  });

  test("the first name stays when two arrive at once", async () => {
    const code = await invite();
    const answers = await Promise.all(["Ada", "Ben"].map((name) => join(code, MEMBER_1, name)));
    const [saved] = (await getNames(code)).body;
    expect(answers.map(({ body }) => body.name)).toEqual([saved.name, saved.name]);
  });

  test("a wrong code can neither save nor read", async () => {
    await invite();
    expect((await join("wrong", MEMBER_1, "Ada")).status).toBe(403);
    expect((await getNames("wrong")).status).toBe(403);
    expect((await app.inject({ url: "/groups/0/names" })).statusCode).toBe(400);
  });

  test("a code works only for its own group", async () => {
    const code = await invite(officer, 0);
    const other = await invite(member, 1);
    expect(other).not.toBe(code);
    expect((await join(code, MEMBER_1, "Ada", 1)).status).toBe(403);
    expect((await getNames(code, 1)).status).toBe(403);
    expect((await getNames(code, 7)).status).toBe(403);
  });

  test("refuses bad addresses and names", async () => {
    const code = await invite();
    expect((await join(code, "C".repeat(56), "Ada")).body.code).toBe("BAD_ADDRESS");
    expect((await join(code, MEMBER_1, "   ")).body.code).toBe("BAD_NAME");
  });

  test("a group can hold 1,000 names, and people already in it still can join", async () => {
    const code = await invite();
    await join(code, MEMBER_1, "Ada");
    await database.query(
      `INSERT INTO names (group_id, address, name)
       SELECT 0, 'filler ' || n, 'x' FROM generate_series(1, 999) AS n`,
    );
    expect((await join(code, MEMBER_2, "Ben")).body.code).toBe("TOO_MANY_NAMES");
    expect((await join(code, MEMBER_1, "Ada")).status).toBe(200);
  });

  test("limits how often one address can ask", async () => {
    const proof = await prove(officer);
    for (let request = 0; request < 30; request += 1) await post("/groups/0/invite", proof);
    expect((await post("/groups/0/invite", proof)).status).toBe(429);

    for (let request = 0; request < 200; request += 1) await join("wrong", MEMBER_1, "Ada");
    expect((await join("wrong", MEMBER_1, "Ada")).status).toBe(429);
  });
});

describe("cleanName", () => {
  test.each([
    ["Ada", "Ada"],
    [" Ada \n Obi ", "Ada Obi"],
    ["Chukwuemeká", "Chukwuemeká"],
    ["e\u0301", "é"],
    ["李小龙", "李小龙"],
    ["🎉".repeat(40), "🎉".repeat(40)],
    ["x".repeat(41), undefined],
    ["", undefined],
    ["\u200b", undefined],
    ["Ada\u202eadA", undefined],
    ["Ada\u0000", undefined],
  ])("%j becomes %j", (text, name) => {
    expect(cleanName(text)).toBe(name);
  });
});
