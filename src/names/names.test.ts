import {
  Asset,
  authorizeEntry,
  Keypair,
  nativeToScVal,
  Networks,
  xdr,
  Address,
} from "@stellar/stellar-sdk";
import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import { buildApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { migrate } from "../database/migrate.ts";
import { claimDatabase } from "../indexer/indexer.ts";
import { RelayError } from "../relay/errors.ts";
import type { RelayNetwork } from "../relay/network.ts";
import { createTestDatabase } from "../testing/database.ts";
import { CONTRACT, MEMBER_1, MEMBER_2 } from "../testing/story.ts";
import { cleanName } from "./name.ts";

const XLM = Asset.native().contractId(Networks.TESTNET);
const officer = Keypair.random();
const otherOfficer = Keypair.random();
const member = Keypair.random();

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

async function prove(
  signer: Keypair,
  { to = signer.publicKey(), amount = 0n, contract = XLM, name = "transfer" } = {},
) {
  const call = new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(contract).toScAddress(),
    functionName: name,
    args: [
      nativeToScVal(signer.publicKey(), { type: "address" }),
      nativeToScVal(to, { type: "address" }),
      nativeToScVal(amount, { type: "i128" }),
    ],
  });
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(signer.publicKey()).toScAddress(),
        nonce: 1n,
        signatureExpirationLedger: 100,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function:
        xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
      subInvocations: [],
    }),
  });
  const signed = await authorizeEntry(entry, signer, 100, Networks.TESTNET);
  return {
    func: xdr.HostFunction.hostFunctionTypeInvokeContract(call).toXdr("base64"),
    auth: [signed.toXdr("base64")],
  };
}

async function post(url: string, payload: object) {
  const response = await app.inject({ method: "POST", url, payload });
  return { status: response.statusCode, body: response.json() };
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
  test("every officer gets the same one, and nothing is sent", async () => {
    expect(await invite(otherOfficer)).toBe(await invite(officer));
    expect(network.submit).not.toHaveBeenCalled();
  });

  test("a member cannot, nor an officer of another group", async () => {
    expect(await post("/groups/0/invite", await prove(member))).toMatchObject({
      status: 403,
      body: { code: "NOT_OFFICER" },
    });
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
