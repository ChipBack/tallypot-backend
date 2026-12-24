import type { FastifyInstance } from "fastify";
import { type DeliveryOptions, sendDueAlerts } from "./alerts/delivery.ts";
import type { PushSender } from "./alerts/push.ts";
import { migrate } from "./database/migrate.ts";
import { catchUp, claimDatabase, type IndexerOptions } from "./indexer/indexer.ts";
import { repeat } from "./jobs.ts";
import { type RefundOptions, sendDueRefunds } from "./refunds/refunds.ts";
import { confirmTransfers } from "./transfers/transfers.ts";

const INTERVAL_MS = 5_000;
const REFUND_INTERVAL_MS = 60_000;

/**
 * Indexes, confirms transfers, sends alerts and sends refunds while the app is
 * listening. They run apart from the relay and from each other, so a problem in one does not stop the
 * rest.
 */
export function backgroundJobs(
  app: FastifyInstance,
  options: Omit<IndexerOptions & DeliveryOptions & RefundOptions, "log" | "push"> & {
    push?: PushSender;
    /** False without a relayer key, because then nothing can be sent. */
    canRefund: boolean;
  },
  done: () => void,
) {
  const { log } = app;
  const { database, push, canRefund } = options;
  const stops: (() => Promise<void>)[] = [];
  let ready = false;

  async function index() {
    if (!ready) {
      await migrate(database);
      await claimDatabase(options);
      ready = true;
    }
    await catchUp({ ...options, log });
  }

  app.addHook("onListen", async () => {
    stops.push(repeat("Indexing", index, INTERVAL_MS, log));
    const confirm = async () => {
      if (ready) await confirmTransfers(options);
    };
    stops.push(repeat("Confirming transfers", confirm, INTERVAL_MS, log));
    if (push) {
      const send = async () => {
        if (ready) await sendDueAlerts({ ...options, push, log });
      };
      stops.push(repeat("Sending alerts", send, INTERVAL_MS, log));
    } else {
      log.warn("VAPID_PRIVATE_KEY is not set, so no alerts are sent");
    }
    if (canRefund) {
      const refund = async () => {
        if (ready) await sendDueRefunds({ ...options, log });
      };
      stops.push(repeat("Refunding", refund, REFUND_INTERVAL_MS, log));
    } else {
      log.warn("RELAYER_API_KEY is not set, so no automatic refunds are sent");
    }
  });

  app.addHook("onClose", async () => {
    await Promise.all(stops.map((stop) => stop()));
    await database.close();
  });

  done();
}
