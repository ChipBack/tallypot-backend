import { createECDH } from "node:crypto";
import { expect, test, vi } from "vitest";
import { createSubscription } from "../testing/push.ts";
import { connectPush } from "./push.ts";

const subscription = createSubscription("phone");
const message = { payload: "secret text", ttlSeconds: 60, topic: "payout-1", urgent: true };

function setup(respond: () => Promise<Response>) {
  const fetch = vi.fn<typeof globalThis.fetch>(respond);
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const push = connectPush({
    // getPrivateKey leaves out zeros at the start, and the key must be 32 bytes.
    privateKey: Buffer.from(
      ecdh.getPrivateKey("hex").padStart(64, "0"),
      "hex",
    ).toString("base64url"),
    subject: "https://app.example",
    fetch,
  });
  return { push, fetch };
}

test("sends an encrypted, signed message and does not follow redirects", async () => {
  const { push, fetch } = setup(async () => new Response(null, { status: 201 }));

  expect(await push.send(subscription, message)).toEqual({ result: "sent", answer: "201" });

  const [url, request] = fetch.mock.calls[0]!;
  expect(url).toBe(subscription.endpoint);
  expect(request).toMatchObject({
    method: "POST",
    redirect: "manual",
    headers: { TTL: 60, Topic: "payout-1", Urgency: "high" },
  });
  expect(new Headers(request?.headers).get("Authorization")).toContain(push.publicKey);
  expect(String(request?.body)).not.toContain("secret text");
});

test.each([
  [404, "gone"],
  [410, "gone"],
  [429, "retry"],
  [503, "retry"],
  [403, "retry"],
  [400, "refused"],
  [302, "refused"],
])("a %i answer means %s", async (status, result) => {
  const { push } = setup(async () => new Response(null, { status }));
  expect(await push.send(subscription, message)).toEqual({ result, answer: `${status}` });
});

test("a connection that fails is tried again", async () => {
  const { push } = setup(async () => {
    throw new TypeError("fetch failed");
  });
  expect(await push.send(subscription, message)).toEqual({
    result: "retry",
    answer: "no answer",
  });
});

test.each([
  ["https://web.push.apple.com/phone", null],
  ["https://fcm.googleapis.com/fcm/send/phone", "payout-10"],
  ["https://updates.push.services.mozilla.com/wpush/v2/phone", "payout-10"],
])("a message to %s has the topic %s", async (endpoint, topic) => {
  const { push, fetch } = setup(async () => new Response(null, { status: 201 }));
  await push.send({ ...subscription, endpoint }, { ...message, topic: "payout-10" });
  expect(new Headers(fetch.mock.calls[0]![1]?.headers).get("Topic")).toBe(topic);
});

test.each([
  [400, '{"reason":"BadWebPushTopic"}', "refused", "400 BadWebPushTopic"],
  [403, '{"reason":"BadJwtToken"}', "retry", "403 BadJwtToken"],
  [400, '{"reason":"https://web.push.apple.com/phone"}', "refused", "400"],
  [400, '{"reason":7}', "refused", "400"],
  [400, "null", "refused", "400"],
  [400, "no such device: phone", "refused", "400"],
])("a %i answer with %s is logged safely", async (status, body, result, answer) => {
  const { push } = setup(async () => new Response(body, { status }));
  expect(await push.send(subscription, message)).toEqual({ result, answer });
});
