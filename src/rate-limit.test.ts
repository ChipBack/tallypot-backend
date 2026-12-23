import { expect, test } from "vitest";
import { RateLimiter } from "./rate-limit.ts";

test("refuses requests over the limit until the window ends", () => {
  const limiter = new RateLimiter(2, 60_000);

  expect(limiter.hit("a", 0)).toBe(0);
  expect(limiter.hit("a", 1_000)).toBe(0);
  expect(limiter.hit("a", 30_000)).toBe(30);
  expect(limiter.hit("a", 59_999)).toBe(1);
  expect(limiter.hit("a", 60_000)).toBe(0);
});

test("counts each key separately", () => {
  const limiter = new RateLimiter(1, 60_000);

  expect(limiter.hit("a", 0)).toBe(0);
  expect(limiter.hit("b", 0)).toBe(0);
  expect(limiter.hit("a", 0)).toBe(60);
});
