const MAX_U32 = 2 ** 32 - 1;

export interface Config {
  port: number;
  networkPassphrase: string;
  rpcUrl: string;
  webOrigins: string[];
  /** Proxies in front of the app. Too high lets callers fake their IP. */
  trustedProxies: number;
  contractId: string;
  accountWasmHash: string;
  relayerUrl: string;
  relayerApiKey: string;
  /** The most one sponsored call may cost, in stroops. */
  maxResourceFee: bigint;
  /** Empty to run the relay alone. */
  databaseUrl: string;
  /** The first ledger to index. 0 means as far back as the RPC goes. */
  startLedger: number;
  /** Signs the alerts sent to phones. Empty to send none. */
  vapidPrivateKey: string;
  /** Where a push service can reach us about the alerts we send. */
  vapidSubject: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: parseWholeNumber("PORT", env.PORT || "3001", 1, 65535),
    networkPassphrase:
      env.NETWORK_PASSPHRASE || "Test SDF Network ; September 2015",
    rpcUrl: env.RPC_URL || "https://soroban-testnet.stellar.org",
    webOrigins: (env.WEB_ORIGIN || "http://localhost:3000")
      .split(",")
      .map((origin) => origin.trim().replace(/\/$/, "")),
    trustedProxies: parseWholeNumber(
      "TRUSTED_PROXIES",
      env.TRUSTED_PROXIES || "0",
      0,
      10,
    ),
    contractId: env.CONTRACT_ID ?? "",
    accountWasmHash:
      env.ACCOUNT_WASM_HASH ||
      "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1",
    relayerUrl:
      env.RELAYER_URL || "https://channels.openzeppelin.com/testnet",
    relayerApiKey: env.RELAYER_API_KEY ?? "",
    maxResourceFee: BigInt(
      parseWholeNumber(
        "MAX_RESOURCE_FEE",
        env.MAX_RESOURCE_FEE || "30000000",
        1,
        Number.MAX_SAFE_INTEGER,
      ),
    ),
    databaseUrl: env.DATABASE_URL ?? "",
    startLedger: parseWholeNumber(
      "START_LEDGER",
      env.START_LEDGER || "0",
      0,
      MAX_U32,
    ),
    vapidPrivateKey: env.VAPID_PRIVATE_KEY ?? "",
    vapidSubject: env.VAPID_SUBJECT || "https://chipback.vercel.app",
  };
}

function parseWholeNumber(
  name: string,
  value: string,
  min: number,
  max: number,
): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(
      `${name} must be a number from ${min} to ${max}, got "${value}"`,
    );
  }
  return number;
}
