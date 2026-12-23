import { scValToNative } from "@stellar/stellar-sdk";
import { HttpError } from "../api/errors.ts";
import { RelayError } from "../relay/errors.ts";
import type { RelayNetwork } from "../relay/network.ts";
import { checkCall, type PolicyOptions } from "../relay/policy.ts";

export interface Proof {
  func: string;
  auth: string[];
}

/**
 * Finds out who is asking. They sign a transfer of 0 XLM from their wallet to
 * itself, and the network checks the signature in a simulation. It is never sent,
 * so it costs nothing, and it could move no money if it were.
 */
export async function readSigner(
  { func, auth }: Proof,
  network: RelayNetwork,
  policy: PolicyOptions,
): Promise<string> {
  try {
    const call = checkCall(func, auth, policy);
    if (call.func.type !== "hostFunctionTypeInvokeContract") throw badProof();
    const { functionName, args } = call.func.invokeContract;
    const [from, to, amount] = args.map((arg): unknown => scValToNative(arg));
    if (functionName.toString() !== "transfer" || from !== to || amount !== 0n) {
      throw badProof();
    }
    await network.simulate(call.func, call.auth);
    return from as string;
  } catch (error) {
    if (error instanceof RelayError) throw badProof();
    throw error;
  }
}

const badProof = () =>
  new HttpError(401, "BAD_PROOF", "Sign a transfer of 0 XLM from your wallet to itself");
