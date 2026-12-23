import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";

const config = loadConfig();
const app = buildApp({ config, server: { logger: true } });

// Hosts send SIGTERM before a restart. Closing lets alerts in progress finish.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => void app.close());
}

await app.listen({ port: config.port, host: "0.0.0.0" });
