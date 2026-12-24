import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // Starting a database can take over 10 seconds on a busy computer.
    hookTimeout: 30_000,
  },
});
