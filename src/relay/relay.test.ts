import { Address, Asset, hash, Keypair, Networks, xdr } from "@stellar/stellar-sdk";
import { describe, expect, test, vi } from "vitest";
import { buildApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { RelayError } from "./errors.ts";
import type { RelayNetwork } from "./network.ts";
import { KIT_DEPLOYER } from "./policy.ts";

const contractAddress = (byte: number) =>
  Address.contract(new Uint8Array(32).fill(byte)).toString();

const TALLYPOT = contractAddress(1);
const OTHER_CONTRACT = contractAddress(2);
const WALLET = contractAddress(3);
const OTHER_WALLET = contractAddress(4);
const XLM = Asset.native().contractId(Networks.TESTNET);
const WASM_HASH = "ab".repeat(32);
const SUBMITTED = { transactionId: "id", hash: "cd".repeat(32), status: "confirmed" };

const address = (value: string) =>
  xdr.ScVal.scvAddress(Address.fromString(value).toScAddress());

function call(contract: string, name: string, args: xdr.ScVal[] = []) {
  return new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(contract).toScAddress(),
    functionName: name,
    args,
  });
}

function sign(
  signer: string,
  authorized: xdr.SorobanAuthorizedFunction,
  subInvocations: xdr.SorobanAuthorizedInvocation[] = [],
) {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(signer).toScAddress(),
        nonce: 1n,
        signatureExpirationLedger: 100,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: authorized,
      subInvocations,
    }),
  });
}

const contractFn = (args: xdr.InvokeContractArgs) =>
  xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(args);

function body(func: xdr.HostFunction, auth: xdr.SorobanAuthorizationEntry[]) {
  return {
    func: func.toXdr("base64"),
    auth: auth.map((entry) => entry.toXdr("base64")),
  };
}

const invoke = (
  args: xdr.InvokeContractArgs,
  auth = [sign(WALLET, contractFn(args))],
) => body(xdr.HostFunction.hostFunctionTypeInvokeContract(args), auth);

const pay = (wallet = WALLET) => {
  const args = call(TALLYPOT, "pay", [address(wallet), xdr.ScVal.scvU32(0)]);
  return invoke(args, [sign(wallet, contractFn(args))]);
};

const executePayout = (id: number) =>
  invoke(call(TALLYPOT, "execute_payout", [xdr.ScVal.scvU32(id)]), []);

const transfer = (from: string, contract = XLM) =>
  call(contract, "transfer", [address(from), address(OTHER_WALLET), xdr.ScVal.scvVoid()]);

function createWallet({ wasmHash = WASM_HASH, deployer = KIT_DEPLOYER } = {}) {
  const args = new xdr.CreateContractArgsV2({
    contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
      new xdr.ContractIdPreimageFromAddress({
        address: Address.fromString(deployer).toScAddress(),
        salt: hash(new Uint8Array([1])),
      }),
    ),
    executable: xdr.ContractExecutable.contractExecutableWasm(
      Buffer.from(wasmHash, "hex"),
    ),
    constructorArgs: [],
  });
  const authorized =
    xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(args);
  return body(xdr.HostFunction.hostFunctionTypeCreateContractV2(args), [
    sign(deployer, authorized),
  ]);
}

function setup(env: Record<string, string> = {}) {
  const network = {
    simulate: vi.fn<RelayNetwork["simulate"]>(async () => 100n),
    read: vi.fn<RelayNetwork["read"]>(),
    submit: vi.fn<RelayNetwork["submit"]>(async () => SUBMITTED),
  };
  const config = loadConfig({
    CONTRACT_ID: TALLYPOT,
    ACCOUNT_WASM_HASH: WASM_HASH,
    RELAYER_API_KEY: "test-key",
    WEB_ORIGIN: "https://app.example",
    ...env,
  });
  const app = buildApp({ config, network });
  const post = (payload: object, remoteAddress = "203.0.113.1") =>
    app.inject({ method: "POST", url: "/relay", payload, remoteAddress });
  return { app, network, post };
}

describe("sponsored calls", () => {
  const refund = call(TALLYPOT, "refund", [xdr.ScVal.scvU32(0), address(WALLET)]);
  const chipBack = call(TALLYPOT, "chip_back", [address(WALLET), xdr.ScVal.scvU32(0)]);

  test.each([
    ["a payment", pay()],
    ["a refund, which nobody signs", invoke(refund, [])],
    ["a signed chip back", invoke(chipBack)],
    ["paying an approved payout, which nobody signs", executePayout(0)],
    ["an XLM transfer from the signer", invoke(transfer(WALLET))],
    ["a new wallet", createWallet()],
  ])("accepts %s", async (_, payload) => {
    const { network, post } = setup();

    const response = await post(payload);

    expect(response.json()).toEqual({ success: true, data: SUBMITTED });
    expect(response.statusCode).toBe(200);
    expect(network.submit).toHaveBeenCalledExactlyOnceWith(payload.func, payload.auth);
  });
});

describe("refused calls", () => {
  const paid = call(TALLYPOT, "pay", [address(WALLET), xdr.ScVal.scvU32(0)]);
  const otherPayment = call(TALLYPOT, "pay", [address(WALLET), xdr.ScVal.scvU32(1)]);
  const nested = new xdr.SorobanAuthorizedInvocation({
    function: contractFn(paid),
    subInvocations: [],
  });

  test.each([
    ["another contract", invoke(call(OTHER_CONTRACT, "pay"))],
    ["another function", invoke(call(TALLYPOT, "upgrade"))],
    ["another wallet hash", createWallet({ wasmHash: "ef".repeat(32) })],
    ["another deployer", createWallet({ deployer: Keypair.random().publicKey() })],
    ["another token", invoke(transfer(WALLET, OTHER_CONTRACT))],
    ["another XLM function", invoke(call(XLM, "approve", [address(WALLET)]))],
    ["a transfer from someone else", invoke(transfer(OTHER_WALLET))],
    [
      "a transfer that authorizes more",
      invoke(transfer(WALLET), [sign(WALLET, contractFn(transfer(WALLET)), [nested])]),
    ],
    ["a payment nobody signed", invoke(paid, [])],
    ["a chip back nobody signed", invoke(call(TALLYPOT, "chip_back", [address(WALLET)]), [])],
    [
      "a payout with a signature attached",
      invoke(call(TALLYPOT, "execute_payout", [xdr.ScVal.scvU32(0)])),
    ],
    [
      "a payout without a payout number",
      invoke(call(TALLYPOT, "execute_payout", [address(WALLET)]), []),
    ],
    ["a signature for another call", invoke(paid, [sign(WALLET, contractFn(otherPayment))])],
    [
      "two signatures",
      invoke(paid, [sign(WALLET, contractFn(paid)), sign(OTHER_WALLET, contractFn(paid))]),
    ],
    [
      "uploading code",
      body(xdr.HostFunction.hostFunctionTypeUploadContractWasm(new Uint8Array(4)), []),
    ],
  ])("refuses %s", async (_, payload) => {
    const { network, post } = setup();

    const response = await post(payload);

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      success: false,
      data: { code: "UNAUTHORIZED" },
    });
    expect(network.simulate).not.toHaveBeenCalled();
    expect(network.submit).not.toHaveBeenCalled();
  });

  test("refuses every contract call when no contract is set", async () => {
    const { post } = setup({ CONTRACT_ID: "" });
    expect((await post(pay())).statusCode).toBe(403);
  });

  test.each([
    ["invalid XDR", { func: "nope", auth: [] }],
    ["a missing field", { func: "AAAA" }],
    ["a signed transaction", { xdr: "AAAA" }],
  ])("rejects %s as a bad request", async (_, payload) => {
    const { post } = setup();
    const response = await post(payload);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ success: false });
  });
});

describe("before paying", () => {
  test("does not submit a call that fails simulation", async () => {
    const { network, post } = setup();
    network.simulate.mockRejectedValue(new RelayError(400, "SIMULATION_FAILED", "bad"));

    const response = await post(pay());

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      success: false,
      error: "bad",
      data: { code: "SIMULATION_FAILED" },
    });
    expect(network.submit).not.toHaveBeenCalled();
  });

  test("does not submit a call over the fee limit", async () => {
    const { network, post } = setup({ MAX_RESOURCE_FEE: "99" });
    const response = await post(pay());
    expect(response.json()).toMatchObject({ data: { code: "FEE_LIMIT_EXCEEDED" } });
    expect(network.submit).not.toHaveBeenCalled();
  });

  test("hides the details of unexpected errors", async () => {
    const { network, post } = setup();
    network.submit.mockRejectedValue(new Error("secret detail"));
    const response = await post(pay());
    expect(response.statusCode).toBe(502);
    expect(response.body).not.toContain("secret detail");
  });

  test("keeps the API key out of the logs", async () => {
    const lines: string[] = [];
    const network = {
      simulate: async () => 100n,
      read: vi.fn<RelayNetwork["read"]>(),
      submit: async () => {
        throw Object.assign(new Error("timed out"), { headers: "Bearer test-key" });
      },
    };
    const config = loadConfig({ CONTRACT_ID: TALLYPOT, RELAYER_API_KEY: "test-key" });
    const stream = { write: (line: string) => void lines.push(line) };
    const app = buildApp({ config, network, server: { logger: { stream } } });

    await app.inject({ method: "POST", url: "/relay", payload: pay() });

    expect(lines.join("")).toContain("timed out");
    expect(lines.join("")).not.toContain("test-key");
  });

  test("says so when it has no API key", async () => {
    const { post } = setup({ RELAYER_API_KEY: "" });
    expect((await post(pay())).statusCode).toBe(503);
  });
});

describe("request limits", () => {
  test("limits each IP address", async () => {
    const { post } = setup();
    for (let i = 0; i < 200; i++) {
      expect((await post({})).statusCode).toBe(400);
    }

    const refused = await post(pay());
    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    expect(refused.json()).toMatchObject({ success: false });
    expect((await post(pay(), "203.0.113.2")).statusCode).toBe(200);
  });

  test.each([
    { proxies: "0", status: 429 },
    { proxies: "1", status: 400 },
  ])("reads forwarded addresses only from $proxies proxies", async ({ proxies, status }) => {
    const { app } = setup({ TRUSTED_PROXIES: proxies });
    const from = (forwardedFor: string) =>
      app.inject({
        method: "POST",
        url: "/relay",
        payload: {},
        headers: { "x-forwarded-for": forwardedFor },
      });
    for (let i = 0; i < 200; i++) await from("203.0.113.1");

    expect((await from("203.0.113.2")).statusCode).toBe(status);
    // Only the last address was added by the proxy. The rest can be faked.
    expect((await from("203.0.113.9, 203.0.113.1")).statusCode).toBe(429);
  });

  test("limits each wallet, whatever its IP address", async () => {
    const { post } = setup();
    for (let i = 0; i < 10; i++) {
      expect((await post(pay(), `203.0.113.${i}`)).statusCode).toBe(200);
    }

    expect((await post(pay(), "203.0.113.100")).statusCode).toBe(429);
    expect((await post(pay(OTHER_WALLET), "203.0.113.100")).statusCode).toBe(200);
  });

  test("limits each payout, whatever the IP address", async () => {
    const { post } = setup();
    for (let i = 0; i < 10; i++) {
      expect((await post(executePayout(1), `203.0.113.${i}`)).statusCode).toBe(200);
    }

    expect((await post(executePayout(1), "203.0.113.100")).statusCode).toBe(429);
    expect((await post(executePayout(2), "203.0.113.100")).statusCode).toBe(200);
  });

  test("a bad signature does not use up a wallet's limit", async () => {
    const { network, post } = setup();
    network.simulate.mockRejectedValue(new RelayError(400, "SIMULATION_FAILED", "bad"));
    for (let i = 0; i < 10; i++) await post(pay(), `203.0.113.${i}`);

    network.simulate.mockResolvedValue(100n);
    expect((await post(pay(), "203.0.113.100")).statusCode).toBe(200);
  });
});

test("only the web app's address may call it from a browser", async () => {
  const { app } = setup();
  const preflight = (origin: string) =>
    app.inject({
      method: "OPTIONS",
      url: "/relay",
      headers: {
        origin,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,x-client-name,x-client-version",
      },
    });

  const allowed = await preflight("https://app.example");
  expect(allowed.headers["access-control-allow-origin"]).toBe("https://app.example");
  expect(allowed.headers["access-control-allow-headers"]).toContain("x-client-name");
  const other = await preflight("https://other.example");
  expect(other.headers["access-control-allow-origin"]).toBeUndefined();
});
