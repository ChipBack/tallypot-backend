import type { FastifyInstance } from "fastify";
import type { Database } from "../database/database.ts";

export function indexerRoutes(
  app: FastifyInstance,
  { database }: { database: Database },
  done: () => void,
) {
  app.get("/status", async () => {
    const [row] = await database.query<{ synced_at: Date | null }>(
      "SELECT synced_at FROM indexer",
    );
    const syncedAt = row?.synced_at;
    return {
      syncedAt: syncedAt?.toISOString() ?? null,
      secondsBehind: syncedAt
        ? Math.max(0, Math.round((Date.now() - syncedAt.getTime()) / 1000))
        : null,
    };
  });

  done();
}
