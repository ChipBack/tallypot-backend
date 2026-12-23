export class RateLimiter {
  readonly #windows = new Map<string, { startedAt: number; count: number }>();
  readonly #limit: number;
  readonly #windowMs: number;

  constructor(limit: number, windowMs = 60_000) {
    this.#limit = limit;
    this.#windowMs = windowMs;
  }

  /** Counts one request. Returns 0 if allowed, or the seconds to wait. */
  hit(key: string, now = Date.now()): number {
    for (const [other, window] of this.#windows) {
      if (now - window.startedAt < this.#windowMs) break;
      this.#windows.delete(other);
    }

    const window = this.#windows.get(key);
    if (!window) {
      this.#windows.set(key, { startedAt: now, count: 1 });
      return 0;
    }
    if (window.count >= this.#limit) {
      return Math.ceil((window.startedAt + this.#windowMs - now) / 1000);
    }
    window.count += 1;
    return 0;
  }
}
