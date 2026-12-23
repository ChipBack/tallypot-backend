export interface Config {
  port: number;
  networkPassphrase: string;
  rpcUrl: string;
  webOrigin: string;
  // Empty until the features that need them are built.
  contractId: string;
  relayerApiKey: string;
  databaseUrl: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: parsePort(env.PORT || "3001"),
    networkPassphrase:
      env.NETWORK_PASSPHRASE || "Test SDF Network ; September 2015",
    rpcUrl: env.RPC_URL || "https://soroban-testnet.stellar.org",
    webOrigin: env.WEB_ORIGIN || "http://localhost:3000",
    contractId: env.CONTRACT_ID ?? "",
    relayerApiKey: env.RELAYER_API_KEY ?? "",
    databaseUrl: env.DATABASE_URL ?? "",
  };
}

function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be a number from 1 to 65535, got "${value}"`);
  }
  return port;
}
