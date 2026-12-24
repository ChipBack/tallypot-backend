import type { FastifyInstance, FastifyReply } from "fastify";
import type { Config } from "../config.ts";
import { RelayError } from "./errors.ts";
import type { RelayNetwork } from "./network.ts";
import { checkCall } from "./policy.ts";
import { RateLimiter } from "../rate-limit.ts";
import { readTransfer, type Transfer } from "../transfers/transfers.ts";

/** High, because a whole group on the same Wi-Fi shares one address. */
const REQUESTS_PER_IP = 200;
/** For each wallet, and for each payout being paid. */
const REQUESTS_PER_KEY = 10;
const MAX_BODY_BYTES = 64 * 1024;

const bodySchema = {
  type: "object",
  required: ["func", "auth"],
  properties: {
    func: { type: "string", minLength: 1 },
    auth: { type: "array", items: { type: "string", minLength: 1 } },
  },
};

interface RelayOptions {
  config: Config;
  network: RelayNetwork;
  /** Told about XLM sent between wallets, before it is known to have worked. */
  onTransfer?: (transfer: Transfer, hash: string) => void;
}

export function relayRoutes(
  app: FastifyInstance,
  { config, network, onTransfer }: RelayOptions,
  done: () => void,
) {
  const perIp = new RateLimiter(REQUESTS_PER_IP);
  const perKey = new RateLimiter(REQUESTS_PER_KEY);

  // The response format is the one Smart Account Kit expects.
  app.setErrorHandler<Error & { statusCode?: number }>((error, request, reply) => {
    if (error instanceof RelayError) {
      const { code, details } = error;
      return reply
        .code(error.status)
        .send({ success: false, error: error.message, data: { code, details } });
    }
    if (error.statusCode && error.statusCode < 500) {
      return reply.code(error.statusCode).send({
        success: false,
        error: error.message,
        data: { code: "INVALID_PARAMS" },
      });
    }
    // Errors from the relayer client hold the API key, so never log them whole.
    request.log.error(`Relay failed: ${error.message}`);
    return reply.code(502).send({
      success: false,
      error: "The relay could not reach the network. Try again.",
      data: { code: "RELAY_UNAVAILABLE" },
    });
  });

  app.addHook("onRequest", (request, reply, next) => {
    limit(perIp, request.ip, reply);
    next();
  });

  app.post<{ Body: { func: string; auth: string[] } }>(
    "/relay",
    { schema: { body: bodySchema }, bodyLimit: MAX_BODY_BYTES },
    async (request, reply) => {
      if (!config.relayerApiKey) {
        throw new RelayError(503, "NOT_CONFIGURED", "The relay is not set up");
      }

      const { func, auth } = request.body;
      const call = checkCall(func, auth, config);
      const fee = await network.simulate(call.func, call.auth);
      if (fee > config.maxResourceFee) {
        throw new RelayError(403, "FEE_LIMIT_EXCEEDED", "This call costs too much");
      }
      // Counted only once the signature is known to be good, so nobody can use
      // up someone else's limit.
      if (call.limitKey) limit(perKey, call.limitKey, reply);

      const transfer = readTransfer(call.func);
      const report = (hash: unknown) => {
        if (transfer && typeof hash === "string") onTransfer?.(transfer, hash);
      };
      try {
        const data = await network.submit(func, auth);
        report(data.hash);
        return { success: true, data };
      } catch (error) {
        // After a timeout it may still go through.
        if (error instanceof RelayError) {
          report((error.details as { hash?: unknown } | undefined)?.hash);
        }
        throw error;
      }
    },
  );

  done();
}

function limit(limiter: RateLimiter, key: string, reply: FastifyReply): void {
  const retryAfter = limiter.hit(key);
  if (retryAfter > 0) {
    reply.header("Retry-After", retryAfter);
    throw new RelayError(429, "RATE_LIMITED", "Too many requests. Try again soon.");
  }
}
