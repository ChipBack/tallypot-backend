import { expect, test } from "vitest";
import { buildApp } from "./app.ts";

test("GET /health returns ok", async () => {
  const app = buildApp();

  const response = await app.inject({ method: "GET", url: "/health" });

  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ ok: true });
});
