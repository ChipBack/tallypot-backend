import {
  Address,
  Asset,
  authorizeEntry,
  type Keypair,
  nativeToScVal,
  Networks,
  xdr,
} from "@stellar/stellar-sdk";

export const XLM = Asset.native().contractId(Networks.TESTNET);

/** What the web app sends for a transfer. By default one that moves nothing. */
export async function signTransfer(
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
