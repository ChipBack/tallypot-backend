import cors from "@fastify/cors";
import Fastify, { type FastifyServerOptions } from "fastify";
import { loadConfig, type Config } from "./config.ts";
import { connectNetwork, type RelayNetwork } from "./relay/network.ts";
import { relayRoutes } from "./relay/routes.ts";

export interface AppOptions {
  config?: Config;
  network?: RelayNetwork;
  server?: FastifyServerOptions;
}

export function buildApp({
  config = loadConfig({}),
  network = connectNetwork(config),
  server = {},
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
  app.register(relayRoutes, { config, network });

  return app;
}
