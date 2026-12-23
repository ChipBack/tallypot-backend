import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";

export type Log = Pick<FastifyBaseLogger, "info" | "warn" | "error">;

/** Runs a job again and again until stopped. A failed run is logged, then retried. */
export function repeat(
  name: string,
  job: () => Promise<void>,
  intervalMs: number,
  log: Log,
): () => Promise<void> {
  const stopping = new AbortController();
  const running = (async () => {
    while (!stopping.signal.aborted) {
      try {
        await job();
      } catch (error) {
        log.error(`${name} failed, trying again soon: ${describe(error)}`);
      }
      await sleep(intervalMs, undefined, { signal: stopping.signal }).catch(() => {});
    }
  })();

  return () => {
    stopping.abort();
    return running;
  };
}

function describe(error: unknown): string {
  // The RPC client throws plain objects, and connection errors can have no message.
  if (error instanceof Error) return error.message || error.name;
  return JSON.stringify(error);
}
