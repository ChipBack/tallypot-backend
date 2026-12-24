import cors from "@fastify/cors";
import Fastify, { type FastifyServerOptions } from "fastify";
import { connectPush, type PushSender } from "./alerts/push.ts";
import { apiRoutes } from "./api/routes.ts";
import { backgroundJobs } from "./background.ts";
import { loadConfig, type Config } from "./config.ts";
import { connectDatabase, type Database } from "./database/database.ts";
import { connectEvents, type EventSource } from "./indexer/source.ts";
import { connectNetwork, type RelayNetwork } from "./relay/network.ts";
import { relayRoutes } from "./relay/routes.ts";
import { saveTransfer } from "./transfers/transfers.ts";

export interface AppOptions {
  config?: Config;
  network?: RelayNetwork;
  database?: Database;
  source?: EventSource;
  push?: PushSender;
  server?: FastifyServerOptions;
}

export function buildApp({
  config = loadConfig({}),
  network = connectNetwork(config),
  server = {},
  ...services
}: AppOptions = {}) {
  const app = Fastify({
    trustProxy: (_address, hop) => hop < config.trustedProxies,
    ...server,
  });

  app.register(cors, {
    origin: config.webOrigins,
    methods: ["GET", "POST"],
    exposedHeaders: ["Retry-After"],
  });

  app.get("/health", () => ({ ok: true }));
  const { contractId, networkPassphrase, startLedger, maxResourceFee } = config;
  const database =
    services.database ??
    (config.databaseUrl
      ? connectDatabase(config.databaseUrl, (error) =>
          app.log.error(`Database connection lost: ${error.message}`),
        )
      : undefined);

  app.register(relayRoutes, {
    config,
    network,
    // Not waited for: a problem with the list must not hold up or fail a payment.
    onTransfer: (transfer, hash) => {
      if (!database) return;
      saveTransfer(database, transfer, hash).catch((error: Error) =>
        app.log.error(`Transfer ${hash} is missing from the history: ${error.message}`),
      );
    },
  });

  const push =
    services.push ??
    (config.vapidPrivateKey
      ? connectPush({
          privateKey: config.vapidPrivateKey,
          subject: config.vapidSubject,
        })
      : undefined);

  app.register(apiRoutes, { policy: config, network, database, push });
  if (database) {
    const source = services.source ?? connectEvents(config.rpcUrl, contractId);
    app.register(backgroundJobs, {
      database,
      source,
      push,
      network,
      canRefund: config.relayerApiKey !== "",
      maxResourceFee,
      contractId,
      networkPassphrase,
      startLedger,
    });
  }

  return app;
}
