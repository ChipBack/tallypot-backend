# ChipBack backend

> **Looking for the whole project?** All of ChipBack's code is together in
> [ChipBack/chipback](https://github.com/ChipBack/chipback). Start there.
> This repository has the pull requests and issues for the backend, and the live backend is deployed from it.

The backend for [ChipBack](https://github.com/ChipBack): all-or-nothing group
collections on Stellar. It pays members' network fees, serves history, alerts
members' phones when a payout is approved, and sends refunds when a collection misses
its target or closes. It never holds members' money or keys.

> In development. Testnet only, with test money.

Plan:
[ARCHITECTURE.md](https://github.com/ChipBack/tallypot-docs/blob/main/ARCHITECTURE.md).
Contract:
[tallypot-contracts](https://github.com/ChipBack/tallypot-contracts).

## Run it locally

You need Node 24 and pnpm 11.

```sh
pnpm install
cp .env.example .env
pnpm dev
```

Check that it is up: `curl http://localhost:3001/health` returns `{"ok":true}`.

The relay needs a free testnet key. Open
<https://channels.openzeppelin.com/testnet/gen> to get one and put it in `.env` as
`RELAYER_API_KEY`. Never commit it.

That is enough for the relay. The other routes answer 503 until you also set:

- `DATABASE_URL`: an empty Postgres database, version 14 or later. The tables are made at
  start
- `VAPID_PRIVATE_KEY`: signs the phone alerts. Make one with
  `pnpm exec web-push generate-vapid-keys` and use only the private key. Keep it for good:
  a new key silences every phone that already subscribed

To run the compiled version, use `pnpm build` and then `pnpm start`.

## Fee relay

`POST /relay` pays the network fee for a call the user has already signed. Set
Smart Account Kit's `relayerUrl` to this address, including `/relay`, and the kit
sends `{ func, auth }` by itself.

It pays only for:

- the ChipBack contract's own functions. All need the caller's signature except
  `refund` and `execute_payout`, which anyone can call
- `transfer` of native XLM, signed by the sender
- creating a wallet with the code in `ACCOUNT_WASM_HASH`

Each call is simulated first, so a bad signature or a call over `MAX_RESOURCE_FEE`
is refused before anything is paid. Every minute it accepts 200 requests per IP
address, because people on the same Wi-Fi share one, and 10 per wallet or payout.
The counts are kept in memory, so run one copy of the app.

| Result | Response |
|---|---|
| Sent | `{ "success": true, "data": { "transactionId", "hash", "status" } }` |
| Refused | `{ "success": false, "error": "...", "data": { "code" } }` |

## History

The indexer reads the contract's events every 5 seconds. The contract stays the source of
truth for money; this only makes lists quick to load. Times are ISO 8601 and amounts are
strings in the token's smallest unit.

| Endpoint | Returns |
|---|---|
| `GET /wallets/:address/groups` | `[{ groupId, role }]` |
| `GET /wallets/:address/history` | The same as a group's history, with `groupId` and `token` added |
| `GET /groups/:id/history` | `[{ id, type, collectionId, payoutId, address, amount, by, at, txHash }]` |
| `GET /collections/:id/payouts` | `[{ payoutId, status, payee, amount, note, requestedBy, requestedAt, approvedBy, payableAt, expiresAt }]` |
| `GET /status` | `{ syncedAt, secondsBehind }`, both `null` until the first sync ends |

- `role` is `officer` or `member`. Someone who is both gets two entries for that group.
- History is newest first, 50 at a time. `?limit=` takes 1 to 100, and `?before=` takes the
  `id` of the last item you have, to get the next page.
- `type` is the contract's event name: `paid`, `refunded`, `chipped_back`,
  `collection_closed`, `payout_requested`, `payout_approved`, `payout_executed`,
  `payout_failed` or `payout_cancelled`.
- `address` is whoever the money comes from or goes to: the member, or the payee of a payout.
  It is `null` for `collection_closed`, whose `amount` is what was left for the others.
- `by` is the officer who asked for the payout in `payout_requested`, and the one who
  approved it in `payout_approved`. It is `null` for every other type.
- `payoutId`, `approvedBy` and `payableAt` can be `null`. `status` is `pending`, `approved`,
  `executed`, `failed` or `cancelled`. As in the contract, an expired payout keeps its
  status, so compare `expiresAt` with the time.
- A wallet's history has only the rows where its own money moved: `paid`, `refunded`,
  `chipped_back`, `payout_executed` where it was the payee, and `sent` and `received` for
  XLM sent with the relay. In those two, `address` is the other wallet, and `groupId`,
  `collectionId` and `payoutId` are `null`. It pages like a group's history.
- `token` is the token's contract address. **Only call it XLM if it is the native XLM
  contract**, because anyone can make a group with a worthless token.
- Officers write `note`. Show it as plain text.
- Errors look like `{ statusCode, code, error, message }`.

Testnet's RPC keeps events for 7 days. A new database starts from there, or from
`START_LEDGER`, so older groups are missing from it. The same happens if the app is off for
longer than that; it then logs "History has a gap". So keep the database. It
belongs to one `CONTRACT_ID`: after deploying a new contract, use a new, empty database.

`sent` and `received` come from the relay, not from the contract, so a new database starts
without them. A transfer shows up once the network confirms it, a few seconds after it was
sent. One sent without our relay never does.

## Names and invite links

These let the app show "Ada" next to a wallet address. **Names are typed by people
themselves and nobody checks them, so the app must say they are unverified.** Use made-up
names in testing.

| Endpoint | Send | Returns |
|---|---|---|
| `POST /groups/:id/invite` | `{ func, auth }`, a proof that an officer or a member is asking | `{ code }` |
| `POST /groups/:id/invite/replace` | `{ func, auth }`, the same proof, from an officer | `{ code }`, a new one. Links with the old code stop working |
| `POST /groups/:id/join` | `{ code, address, name }` | `{ address, name }` |
| `GET /groups/:id/names` | The code in an `X-Invite-Code` header | `[{ address, name }]` |
| `POST /groups/:id/names/remove` | `{ func, auth, address }`, the same proof from an officer, and whose name to remove | 204 |

- **The proof** is a transfer of 0 XLM from the asking person's wallet to itself, signed and
  sent here in the same form as to `/relay`. We only simulate it, so it is never sent to
  the network and costs nothing
- Every officer and member of a group gets the same code. Anyone with it can read the
  group's names and save one, so share the link only with the group
- The first name saved for an address stays, until an officer removes it. `join` returns
  the name that was kept
- To stop someone who enters a rude name again, replace the code too. That keeps the names
- A name has up to 40 characters, and a group up to 1,000 names
- Saving a name does not add anyone to the group. An officer still does that on the contract
- A new group works here a few seconds after it is created, once the indexer has seen it

| Refused with | Meaning |
|---|---|
| 401 `BAD_PROOF` | The signature is missing, wrong or for something else |
| 403 `NOT_IN_GROUP` | The signer is not an officer or a member of this group, or the indexer has not seen it yet. Only for `/invite` |
| 403 `NOT_OFFICER` | The signer is not an officer of this group |
| 403 `BAD_CODE` | The code is wrong, or the group has none yet |
| 400 `BAD_NAME` | The name is empty, too long or has hidden characters |
| 409 `TOO_MANY_NAMES` | The group is full |

## Phone alerts

Everyone who has paid into a collection and has not left gets an alert when a payout is
approved, when a quarter of the wait is left, and when it was paid, failed or was cancelled.

If someone chips back and the collection closes, everyone else gets one alert that says so,
even if their refund came first. Alerts about a payout that was still waiting then stop.
That alert's `tag` ends in `-closed`, and its payout fields are about that payout.

| Endpoint | Does |
|---|---|
| `GET /notifications/key` | Returns `{ publicKey }`, for the browser to subscribe with |
| `POST /notifications/subscribe` | Takes `{ address, subscription }`, adds a device, answers 204 |
| `POST /notifications/unsubscribe` | Takes `{ subscription }`, removes that device, answers 204 |

Subscribing needs no signature, because everything in an alert is already public on Stellar.
The limit is 10 devices for each address, and then `subscribe` answers 409. A device is
never dropped to make room, since anyone could use that to silence someone. The cost is that
someone could fill an address's list before its owner subscribes, so tell the user if you
get a 409.

An alert is never sent twice on purpose. If the app stops between sending one and saving
that it did, it sends it again: a repeat is better than a member who was never told. Both
copies have the same `tag`, so the phone shows one.

### In the web app

```ts
const { publicKey } = await (await fetch(`${backendUrl}/notifications/key`)).json();
const registration = await navigator.serviceWorker.register("/sw.js");
const subscription = await registration.pushManager.subscribe({
  userVisibleOnly: true,
  applicationServerKey: publicKey,
});
await fetch(`${backendUrl}/notifications/subscribe`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ address, subscription }),
});
```

What a phone receives:

```json
{
  "title": "Payout approved",
  "body": "Two officers approved 600 XLM to GABC...WXYZ. It can leave on Fri 25 Dec at 18:00 UTC. Tap to review or chip back. Officer's note: \"Hall rent\"",
  "tag": "payout-7-approved",
  "url": "/collections/3?payout=7",
  "payoutId": 7,
  "collectionId": 3,
  "status": "approved",
  "payee": "GABC...the full address",
  "amount": "6000000000",
  "payableAt": "2026-12-25T18:00:00.000Z"
}
```

`public/sw.js`:

```js
self.addEventListener("push", (event) => {
  const { title, body, tag, url } = event.data.json();
  event.waitUntil(self.registration.showNotification(title, { body, tag, data: { url } }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(clients.openWindow(event.notification.data.url));
});
```

On an iPhone this works only after the user adds the web app to their home screen.

## Automatic refunds

Every minute, the app looks for collections that passed their deadline without reaching
their target, or that closed because someone chipped back. It sends `refund` for everyone
who paid and is still in. The contract works out each share and sends it only to the
person who paid, so this needs no signature. The app's fee relay pays the fee.

- It asks the contract for the status before sending, because our own records can be behind
- A refund that fails does not stop the others. It is tried again after 1 minute, then 2, 4,
  8 and every 10
- Running twice is safe. The contract refuses a refund to someone who has their money
  back already, and that counts as done
- Only collections in XLM, because another token's code could run up our fees
- It needs `DATABASE_URL` and `RELAYER_API_KEY`. The logs say so if the key is missing

If the app is down, anyone can still press **Refund** in the web app.

## Running it on Render

`render.yaml` has the settings. In the dashboard, choose **New > Blueprint**, and Render
asks for the secrets. The settings for history and alerts are:

| Variable | Needed | What to put |
|---|---|---|
| `DATABASE_URL` | Yes, secret | The internal URL of a Postgres database, version 14 or later, that starts empty |
| `VAPID_PRIVATE_KEY` | For alerts, secret | The private key from `pnpm exec web-push generate-vapid-keys` |
| `VAPID_SUBJECT` | No | Where a push service can reach us. The web app's address by default |
| `START_LEDGER` | No | The first ledger to read. As far back as the RPC goes by default |

**The free plans are not enough:**

- A free web service sleeps after 15 minutes without traffic. That stops alerts, so
  members could miss their chance to chip back. Use a plan that is always on.
- A free Postgres database expires after 30 days. History older than 7 days cannot be read
  again, and every phone would have to subscribe again. Use a paid one, or any other
  Postgres that is kept. The smallest is plenty.

**On first start** the app makes its tables and reads the last 7 days of events, which
takes under a minute. It sends no alerts for payouts approved before that moment, but does
send their reminder and result if those are still to come. Later starts continue where the
last one stopped.

**To check that indexing works**, open `/status`. `secondsBehind` should stay under about
20. If it is `null` or keeps growing, look in the logs for "Indexing failed". A 503 means
that the database is missing, cannot be reached or belongs to another contract. `/health`
stays `{"ok":true}` through all of this, because the relay still works.

On any other host, also set `WEB_ORIGIN` to the web app's address and `TRUSTED_PROXIES` to
the number of proxies the host puts in front of the app, often 1.

## Check your work

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

The tests run on a real Postgres engine inside the process, so they need no database. CI
runs the same checks on every pull request.

## License

[MIT](LICENSE)
