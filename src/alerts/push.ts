import { generateRequestDetails } from "web-push";
import { publicKeyOf, type Subscription } from "./subscription.ts";

const TIMEOUT_MS = 10_000;

export interface PushMessage {
  payload: string;
  ttlSeconds: number;
  /** A newer message replaces one with the same topic that is still waiting. */
  topic: string;
  urgent: boolean;
}

/**
 * - `sent`: the push service has it
 * - `gone`: the device no longer exists
 * - `refused`: trying again cannot help
 * - `retry`: trying again might
 */
export type PushResult = "sent" | "gone" | "refused" | "retry";

export interface PushOutcome {
  result: PushResult;
  /** What the push service answered, for the log. Never says which device it was. */
  answer: string;
}

export interface PushSender {
  publicKey: string;
  send(subscription: Subscription, message: PushMessage): Promise<PushOutcome>;
}

export function connectPush({
  privateKey,
  subject,
  fetch = globalThis.fetch,
}: {
  privateKey: string;
  subject: string;
  fetch?: typeof globalThis.fetch;
}): PushSender {
  const publicKey = publicKeyOf(privateKey);

  return {
    publicKey,

    async send(subscription, { payload, ttlSeconds, topic, urgent }) {
      const request = generateRequestDetails(subscription, payload, {
        vapidDetails: { subject, publicKey, privateKey },
        TTL: ttlSeconds,
        // Apple reportedly refuses topics that others accept, such as "payout-10".
        ...(isApple(subscription.endpoint) ? {} : { topic }),
        urgency: urgent ? "high" : "normal",
      });
      try {
        const response = await fetch(request.endpoint, {
          method: request.method,
          headers: request.headers as Record<string, string>,
          body: request.body as Buffer<ArrayBuffer>,
          // Following one could lead to an address we did not allow.
          redirect: "manual",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const result = resultOf(response.status);
        const reason = result === "sent" ? "" : await readReason(response);
        await response.body?.cancel().catch(() => {});
        return { result, answer: `${response.status} ${reason}`.trim() };
      } catch {
        return { result: "retry", answer: "no answer" }; // It timed out or could not connect.
      }
    },
  };
}

function isApple(endpoint: string): boolean {
  return new URL(endpoint).hostname.endsWith(".push.apple.com");
}

/** Apple says why in `{ reason }`. Other text could name the device, so it is left out. */
async function readReason(response: Response): Promise<string> {
  try {
    const { reason } = (await response.json()) as { reason?: unknown };
    return typeof reason === "string" && /^[A-Za-z]{1,40}$/.test(reason) ? reason : "";
  } catch {
    return ""; // Most push services do not answer with JSON.
  }
}

function resultOf(status: number): PushResult {
  if (status >= 200 && status < 300) return "sent";
  if (status === 404 || status === 410) return "gone";
  // Our key or clock can cause 401 and 403, and we can fix those.
  if (status >= 500 || [401, 403, 408, 429].includes(status)) return "retry";
  return "refused";
}
