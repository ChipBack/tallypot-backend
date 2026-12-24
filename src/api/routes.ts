import type { FastifyInstance } from "fastify";
import type { PushSender } from "../alerts/push.ts";
import { alertRoutes } from "../alerts/routes.ts";
import type { Database } from "../database/database.ts";
import { historyRoutes } from "../history/routes.ts";
import { indexerRoutes } from "../indexer/routes.ts";
import { nameRoutes } from "../names/routes.ts";
import { RateLimiter } from "../rate-limit.ts";
import type { RelayNetwork } from "../relay/network.ts";
import type { PolicyOptions } from "../relay/policy.ts";
import { HttpError } from "./errors.ts";
import { limitRequests } from "./requests.ts";

/** High, because a whole group on the same Wi-Fi shares one address. */
const REQUESTS_PER_IP = 600;

interface ApiOptions {
  policy: PolicyOptions;
  network: RelayNetwork;
  database?: Database;
  push?: PushSender;
}

/** Stands in for the database when the app runs as a relay only. */
const noDatabase: Database = {
  query: refuse,
  transaction: refuse,
  close: async () => {},
};

/** Every route that needs the database. */
export function apiRoutes(
  app: FastifyInstance,
  { policy, network, database = noDatabase, push }: ApiOptions,
  done: () => void,
) {
  const perIp = new RateLimiter(REQUESTS_PER_IP);

  app.setErrorHandler<Error & { statusCode?: number }>((error, request, reply) => {
    if (error instanceof HttpError || (error.statusCode ?? 500) < 500) {
      return reply.send(error);
    }
    request.log.error(`${request.url} failed: ${error.message}`);
    return reply.send(
      new HttpError(503, "UNAVAILABLE", "This is not available right now. Try again."),
    );
  });

  app.addHook("onRequest", async (request, reply) => {
    limitRequests(perIp, request.ip, reply);
    // No row means that the database is not ready, or holds another contract.
    const ready = await database.query("SELECT 1 FROM indexer WHERE contract_id = $1", [
      policy.contractId,
    ]);
    if (ready.length === 0) throw new Error("the database is not ready");
  });

  app.register(indexerRoutes, { database });
  app.register(historyRoutes, { database, policy });
  app.register(alertRoutes, { database, push });
  app.register(nameRoutes, { database, network, policy });
  done();
}

async function refuse(): Promise<never> {
  throw new HttpError(503, "NOT_CONFIGURED", "The database is not set up");
}
