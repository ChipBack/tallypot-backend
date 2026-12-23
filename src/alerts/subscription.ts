import { createECDH, ECDH } from "node:crypto";

/** The part of a browser's PushSubscription that sending needs. */
export interface Subscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** The push services browsers use. A leading dot allows any subdomain. */
const PUSH_HOSTS = [
  "fcm.googleapis.com",
  ".push.services.mozilla.com",
  ".push.apple.com",
  ".notify.windows.com",
];
const PUBLIC_KEY_BYTES = 65;
const AUTH_BYTES = 16;
const CURVE = "prime256v1";

/** We send requests to this address, so it must not point anywhere else. */
export function isPushEndpoint(endpoint: string): boolean {
  if (!URL.canParse(endpoint)) return false;
  const url = new URL(endpoint);
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    PUSH_HOSTS.some((host) =>
      host.startsWith(".") ? url.hostname.endsWith(host) : url.hostname === host,
    )
  );
}

export function hasValidKeys({ keys }: Subscription): boolean {
  const publicKey = Buffer.from(keys.p256dh, "base64url");
  if (
    publicKey.length !== PUBLIC_KEY_BYTES ||
    Buffer.from(keys.auth, "base64url").length !== AUTH_BYTES
  ) {
    return false;
  }
  try {
    ECDH.convertKey(publicKey, CURVE);
    return true;
  } catch {
    return false; // Not a point on the curve.
  }
}

/** The public half of the server's push key, which browsers subscribe with. */
export function publicKeyOf(privateKey: string): string {
  const ecdh = createECDH(CURVE);
  ecdh.setPrivateKey(privateKey, "base64url");
  return ecdh.getPublicKey("base64url");
}
