# ChipBack backend

The backend for [ChipBack](https://github.com/ChipBack): all-or-nothing group
collections on Stellar. It pays members' network fees, serves history and sends
automatic refunds. It never holds members' money or keys.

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
`RELAYER_API_KEY`. Never commit it. `DATABASE_URL` can stay blank for now.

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

`render.yaml` has the settings for hosting on Render. On any other host, set `WEB_ORIGIN` to the web app's address and `TRUSTED_PROXIES` to
the number of proxies the host puts in front of the app, often 1.

## Check your work

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

CI runs the same checks on every pull request.
