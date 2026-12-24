import { createECDH, randomBytes } from "node:crypto";
import type { AlertPayload } from "../alerts/message.ts";
import type {
  PushMessage,
  PushOutcome,
  PushResult,
  PushSender,
} from "../alerts/push.ts";
import type { Subscription } from "../alerts/subscription.ts";

export function createSubscription(name: string): Subscription {
  const ecdh = createECDH("prime256v1");
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${name}`,
    keys: {
      p256dh: ecdh.generateKeys("base64url"),
      auth: randomBytes(16).toString("base64url"),
    },
  };
}

/** Records what it is asked to send. Set `results` to make a device fail. */
export class TestPush implements PushSender {
  publicKey = "test-public-key";
  readonly results = new Map<string, PushResult | Error>();
  readonly sent: { endpoint: string; message: PushMessage; payload: AlertPayload }[] = [];

  async send({ endpoint }: Subscription, message: PushMessage): Promise<PushOutcome> {
    const result = this.results.get(endpoint) ?? "sent";
    if (result instanceof Error) throw result;
    if (result === "sent") {
      this.sent.push({ endpoint, message, payload: JSON.parse(message.payload) });
    }
    return { result, answer: `test ${result}` };
  }

  /** The tag of each alert that got through. */
  get tags(): string[] {
    return this.sent.map(({ payload }) => payload.tag);
  }
}
