import { StrKey } from "@stellar/stellar-sdk";
import type { FastifyReply } from "fastify";
import type { RateLimiter } from "../rate-limit.ts";
import { HttpError } from "./errors.ts";

export const addressSchema = { type: "string", minLength: 56, maxLength: 56 };
export const idSchema = { type: "integer", minimum: 0, maximum: 2 ** 32 - 1 };
export const idParams = {
  type: "object",
  required: ["id"],
  properties: { id: idSchema },
};

export function checkAddress(address: string): void {
  if (!StrKey.isValidEd25519PublicKey(address) && !StrKey.isValidContract(address)) {
    throw new HttpError(400, "BAD_ADDRESS", "This is not a Stellar address");
  }
}

export function limitRequests(
  limiter: RateLimiter,
  key: string,
  reply: FastifyReply,
): void {
  const retryAfter = limiter.hit(key);
  if (retryAfter > 0) {
    reply.header("Retry-After", retryAfter);
    throw new HttpError(429, "RATE_LIMITED", "Too many requests. Try again soon.");
  }
}
