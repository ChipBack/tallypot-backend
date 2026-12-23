import {
  ChannelsClient,
  PluginExecutionError,
} from "@openzeppelin/relayer-plugin-channels";
import {
  Account,
  Operation,
  rpc,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { RelayError } from "./errors.ts";

/** Simulation needs a source account, but it does not have to exist. */
const SIMULATION_SOURCE =
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export interface Submitted {
  transactionId: string | null;
  hash: string | null;
  status: string | null;
}

export interface RelayNetwork {
  /** Checks the signature and that the call works. Returns its fee in stroops. */
  simulate(
    func: xdr.HostFunction,
    auth: xdr.SorobanAuthorizationEntry[],
  ): Promise<bigint>;
  submit(func: string, auth: string[]): Promise<Submitted>;
}

export interface NetworkOptions {
  networkPassphrase: string;
  rpcUrl: string;
  relayerUrl: string;
  relayerApiKey: string;
}

export function connectNetwork(options: NetworkOptions): RelayNetwork {
  const server = new rpc.Server(options.rpcUrl);
  const channels = new ChannelsClient({
    baseUrl: options.relayerUrl,
    apiKey: options.relayerApiKey,
  });

  return {
    async simulate(func, auth) {
      const transaction = new TransactionBuilder(
        new Account(SIMULATION_SOURCE, "0"),
        { fee: "100", networkPassphrase: options.networkPassphrase },
      )
        .addOperation(Operation.invokeHostFunction({ func, auth }))
        .setTimeout(30)
        .build();
      // "enforce" checks the signatures given instead of assuming valid ones.
      const result = await server.simulateTransaction(
        transaction,
        undefined,
        "enforce",
      );
      if (!rpc.Api.isSimulationSuccess(result)) {
        throw new RelayError(400, "SIMULATION_FAILED", result.error);
      }
      return BigInt(result.minResourceFee);
    },

    async submit(func, auth) {
      try {
        const { transactionId, hash, status } =
          await channels.submitSorobanTransaction({ func, auth });
        return { transactionId, hash, status };
      } catch (error) {
        if (error instanceof PluginExecutionError) {
          throw new RelayError(
            400,
            error.errorDetails?.code ?? "SUBMISSION_FAILED",
            error.message,
            error.errorDetails?.details,
          );
        }
        throw error;
      }
    },
  };
}
