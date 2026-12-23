import type { FastifyInstance } from "fastify";
import { HttpError } from "../api/errors.ts";
import { addressSchema, checkAddress, limitRequests } from "../api/requests.ts";
import type { Database } from "../database/database.ts";
import { RateLimiter } from "../rate-limit.ts";
import { addDevice, MAX_DEVICES, removeDevice } from "./devices.ts";
import type { PushSender } from "./push.ts";
import { hasValidKeys, isPushEndpoint, type Subscription } from "./subscription.ts";

const CHANGES_PER_ADDRESS = 10;
const MAX_BODY_BYTES = 8 * 1024;

const endpointSchema = { type: "string", minLength: 1, maxLength: 2048 };
const keySchema = { type: "string", minLength: 1, maxLength: 128 };

const subscribeSchema = {
  type: "object",
  required: ["address", "subscription"],
  properties: {
    address: addressSchema,
    subscription: {
      type: "object",
      required: ["endpoint", "keys"],
      properties: {
        endpoint: endpointSchema,
        keys: {
          type: "object",
          required: ["p256dh", "auth"],
          properties: { p256dh: keySchema, auth: keySchema },
        },
      },
    },
  },
};

const unsubscribeSchema = {
  type: "object",
  required: ["subscription"],
  properties: {
    subscription: {
      type: "object",
      required: ["endpoint"],
      properties: { endpoint: endpointSchema },
    },
  },
};

export function alertRoutes(
  app: FastifyInstance,
  { database, push }: { database: Database; push?: PushSender },
  done: () => void,
) {
  const perAddress = new RateLimiter(CHANGES_PER_ADDRESS);

  app.get("/notifications/key", () => ({ publicKey: requirePush(push).publicKey }));

  app.post<{ Body: { address: string; subscription: Subscription } }>(
    "/notifications/subscribe",
    { schema: { body: subscribeSchema }, bodyLimit: MAX_BODY_BYTES },
    async (request, reply) => {
      requirePush(push);
      const { address, subscription } = request.body;
      checkAddress(address);
      if (!isPushEndpoint(subscription.endpoint)) {
        throw new HttpError(400, "BAD_ENDPOINT", "This is not a known push service");
      }
      if (!hasValidKeys(subscription)) {
        throw new HttpError(400, "BAD_KEYS", "The subscription's keys are not valid");
      }
      // Counted for each caller, so nobody can use up someone else's limit.
      limitRequests(perAddress, `${request.ip} ${address}`, reply);

      if (!(await addDevice(database, address, subscription))) {
        throw new HttpError(
          409,
          "TOO_MANY_DEVICES",
          `This address already has ${MAX_DEVICES} devices`,
        );
      }
      return reply.code(204).send();
    },
  );

  app.post<{ Body: { subscription: { endpoint: string } } }>(
    "/notifications/unsubscribe",
    { schema: { body: unsubscribeSchema }, bodyLimit: MAX_BODY_BYTES },
    async (request, reply) => {
      await removeDevice(database, request.body.subscription.endpoint);
      return reply.code(204).send();
    },
  );

  done();
}

function requirePush(push: PushSender | undefined): PushSender {
  if (!push) throw new HttpError(503, "NOT_CONFIGURED", "Alerts are not set up");
  return push;
}
