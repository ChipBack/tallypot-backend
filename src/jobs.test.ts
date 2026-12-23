import { expect, test, vi } from "vitest";
import { repeat } from "./jobs.ts";

test("keeps going after a failure, and stops when asked", async () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const job = vi
    .fn<() => Promise<void>>(async () => {})
    .mockRejectedValueOnce(new Error("fetch failed"));

  const stop = repeat("Indexing", job, 1, log);
  await vi.waitFor(() => expect(job.mock.calls.length).toBeGreaterThan(2));
  await stop();
  const runs = job.mock.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(job).toHaveBeenCalledTimes(runs);
  expect(log.error).toHaveBeenCalledExactlyOnceWith(
    "Indexing failed, trying again soon: fetch failed",
  );
});
