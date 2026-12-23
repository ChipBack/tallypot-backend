import { expect, test } from "vitest";
import { createSubscription } from "../testing/push.ts";
import { hasValidKeys, isPushEndpoint } from "./subscription.ts";

test.each([
  "https://fcm.googleapis.com/fcm/send/abc",
  "https://updates.push.services.mozilla.com/wpush/v2/abc",
  "https://web.push.apple.com/abc",
  "https://wns2-by3p.notify.windows.com/w/?token=abc",
])("accepts %s", (endpoint) => {
  expect(isPushEndpoint(endpoint)).toBe(true);
});

test.each([
  "http://fcm.googleapis.com/fcm/send/abc",
  "https://localhost/abc",
  "https://169.254.169.254/latest/meta-data",
  "https://fcm.googleapis.com.evil.example/abc",
  "https://evilpush.apple.com.example/abc",
  "https://notify.windows.com.evil.example/abc",
  "https://storage.googleapis.com/abc",
  "https://fcm.googleapis.com:8443/abc",
  "https://user:password@fcm.googleapis.com/abc",
  "https://evil.example#fcm.googleapis.com",
  "not a url",
])("refuses %s", (endpoint) => {
  expect(isPushEndpoint(endpoint)).toBe(false);
});

test("checks that the keys can be used", () => {
  const { keys } = createSubscription("phone");
  const offCurve = Buffer.alloc(65, 1);
  offCurve[0] = 4;
  const valid = (changes: Partial<typeof keys>) =>
    hasValidKeys({ endpoint: "", keys: { ...keys, ...changes } });

  expect(valid({})).toBe(true);
  expect(valid({ auth: "short" })).toBe(false);
  expect(valid({ p256dh: "short" })).toBe(false);
  expect(valid({ p256dh: offCurve.toString("base64url") })).toBe(false);
});
