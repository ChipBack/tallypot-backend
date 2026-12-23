import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";

// Node gives each address of a server 250 ms to connect, then gives up. That is too
// short on a slow network, where it makes the RPC and push services seem to be down.
setDefaultAutoSelectFamilyAttemptTimeout(2_000);

const config = loadConfig();
const app = buildApp({ config, server: { logger: true } });

// Hosts send SIGTERM before a restart. Closing lets alerts in progress finish.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => void app.close());
}

await app.listen({ port: config.port, host: "0.0.0.0" });
