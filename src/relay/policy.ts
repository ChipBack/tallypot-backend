import { Address, Asset, hash, Keypair, xdr } from "@stellar/stellar-sdk";
import { RelayError } from "./errors.ts";

const TALLYPOT_FUNCTIONS = new Set([
  "create_group",
  "add_members",
  "open_collection",
  "pay",
  "refund",
  "chip_back",
  "request_payout",
  "approve_payout",
  "execute_payout",
  "cancel_payout",
  "propose_officer_change",
  "approve_officer_change",
]);

/** Smart Account Kit creates every wallet from this account. Its seed is public. */
export const KIT_DEPLOYER = Keypair.fromRawEd25519Seed(
  hash(new TextEncoder().encode("openzeppelin-smart-account-kit")),
).publicKey();

export interface PolicyOptions {
  networkPassphrase: string;
  contractId: string;
  accountWasmHash: string;
}

export interface ApprovedCall {
  func: xdr.HostFunction;
  auth: xdr.SorobanAuthorizationEntry[];
  /** What to count this against: a wallet, or a payout. Empty when creating a wallet. */
  limitKey?: string;
}

/** Decodes a submission and refuses anything we do not pay fees for. */
export function checkCall(
  funcXdr: string,
  authXdr: string[],
  options: PolicyOptions,
): ApprovedCall {
  let func: xdr.HostFunction;
  let auth: xdr.SorobanAuthorizationEntry[];
  try {
    func = xdr.HostFunction.fromXdr(funcXdr, "base64");
    auth = authXdr.map((entry) =>
      xdr.SorobanAuthorizationEntry.fromXdr(entry, "base64"),
    );
  } catch {
    throw new RelayError(400, "INVALID_XDR", "func or auth is not valid XDR");
  }

  if (func.type === "hostFunctionTypeCreateContractV2") {
    checkWalletCreation(func.createContractV2, auth, options.accountWasmHash);
    return { func, auth };
  }
  if (func.type === "hostFunctionTypeInvokeContract") {
    const limitKey = checkInvocation(func.invokeContract, auth, options);
    return { func, auth, limitKey };
  }
  throw refused("Only contract calls and wallet creation are sponsored");
}

function checkWalletCreation(
  args: xdr.CreateContractArgsV2,
  auth: xdr.SorobanAuthorizationEntry[],
  accountWasmHash: string,
): void {
  const { executable, contractIdPreimage } = args;
  if (
    executable.type !== "contractExecutableWasm" ||
    Buffer.from(executable.wasmHash.toBytes()).toString("hex") !==
      accountWasmHash
  ) {
    throw refused("This wallet code is not sponsored");
  }
  if (
    contractIdPreimage.type !== "contractIdPreimageFromAddress" ||
    addressOf(contractIdPreimage.fromAddress.address) !== KIT_DEPLOYER
  ) {
    throw refused("Wallets must be created by the Smart Account Kit deployer");
  }

  const entry = onlyEntry(auth);
  const root = entry.rootInvocation;
  if (
    signerOf(entry) !== KIT_DEPLOYER ||
    root.subInvocations.length > 0 ||
    root.function.type !==
      "sorobanAuthorizedFunctionTypeCreateContractV2HostFn" ||
    !sameXdr(root.function.createContractV2HostFn, args)
  ) {
    throw refused("The signature does not match this wallet creation");
  }
}

/** Returns what the call counts against. */
function checkInvocation(
  call: xdr.InvokeContractArgs,
  auth: xdr.SorobanAuthorizationEntry[],
  options: PolicyOptions,
): string {
  const contract = addressOf(call.contractAddress);
  const name = call.functionName.toString();

  if (options.contractId && contract === options.contractId) {
    if (!TALLYPOT_FUNCTIONS.has(name)) {
      throw refused("This contract function is not sponsored");
    }
    if (name === "refund") {
      if (auth.length > 0) throw refused("refund takes no signature");
      return addressArgument(call, 1);
    }
    if (name === "execute_payout") {
      if (auth.length > 0) throw refused("execute_payout takes no signature");
      return `payout ${numberArgument(call, 0)}`;
    }
    return checkSignedCall(call, auth).signer;
  }

  const xlm = Asset.native().contractId(options.networkPassphrase);
  if (contract === xlm && name === "transfer") {
    const { signer, entry } = checkSignedCall(call, auth);
    if (
      entry.rootInvocation.subInvocations.length > 0 ||
      addressArgument(call, 0) !== signer
    ) {
      throw refused("A transfer must be signed by the wallet it comes from");
    }
    return signer;
  }

  throw refused("This contract call is not sponsored");
}

function checkSignedCall(
  call: xdr.InvokeContractArgs,
  auth: xdr.SorobanAuthorizationEntry[],
) {
  const entry = onlyEntry(auth);
  const authorized = entry.rootInvocation.function;
  if (
    authorized.type !== "sorobanAuthorizedFunctionTypeContractFn" ||
    !sameXdr(authorized.contractFn, call)
  ) {
    throw refused("The signature does not match this call");
  }
  return { entry, signer: signerOf(entry) };
}

function onlyEntry(
  auth: xdr.SorobanAuthorizationEntry[],
): xdr.SorobanAuthorizationEntry {
  const [entry] = auth;
  if (!entry || auth.length > 1) {
    throw refused("The call needs exactly one signature");
  }
  return entry;
}

function signerOf(entry: xdr.SorobanAuthorizationEntry): string {
  const { credentials } = entry;
  switch (credentials.type) {
    case "sorobanCredentialsAddress":
      return addressOf(credentials.address.address);
    case "sorobanCredentialsAddressV2":
      return addressOf(credentials.addressV2.address);
    default:
      throw refused("Only address signatures are sponsored");
  }
}

function addressArgument(call: xdr.InvokeContractArgs, index: number): string {
  const value = call.args[index];
  if (value?.type !== "scvAddress") {
    throw refused("The call has the wrong arguments");
  }
  return addressOf(value.address);
}

function numberArgument(call: xdr.InvokeContractArgs, index: number): number {
  const value = call.args[index];
  if (value?.type !== "scvU32") {
    throw refused("The call has the wrong arguments");
  }
  return value.u32;
}

function addressOf(address: xdr.ScAddress): string {
  if (
    address.type !== "scAddressTypeAccount" &&
    address.type !== "scAddressTypeContract"
  ) {
    throw refused("Only account and contract addresses are sponsored");
  }
  return Address.fromScAddress(address).toString();
}

function sameXdr(
  a: { toXdr(format: "base64"): string },
  b: { toXdr(format: "base64"): string },
): boolean {
  return a.toXdr("base64") === b.toXdr("base64");
}

function refused(message: string): RelayError {
  return new RelayError(403, "UNAUTHORIZED", message);
}
