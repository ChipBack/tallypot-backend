import type { Queryable } from "../database/database.ts";
import type { Subscription } from "./subscription.ts";

/** A full list refuses new devices. Dropping an old one would let anyone silence it. */
export const MAX_DEVICES = 10;

/** Returns false if the address already has as many devices as it can. */
export async function addDevice(
  database: Queryable,
  address: string,
  { endpoint, keys }: Subscription,
): Promise<boolean> {
  const added = await database.query(
    `INSERT INTO devices (address, endpoint, p256dh, auth)
     SELECT $1, $2, $3, $4
     WHERE (SELECT count(*) FROM devices WHERE address = $1 AND endpoint <> $2) < $5
     ON CONFLICT (address, endpoint)
       DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth
     RETURNING address`,
    [address, endpoint, keys.p256dh, keys.auth, MAX_DEVICES],
  );
  return added.length > 0;
}

export async function removeDevice(
  database: Queryable,
  endpoint: string,
): Promise<void> {
  await database.query("DELETE FROM devices WHERE endpoint = $1", [endpoint]);
}
