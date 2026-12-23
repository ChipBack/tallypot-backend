# tallypot-backend

The backend for [Tallypot](https://github.com/tallypot): all-or-nothing group
collections on Stellar. It pays members' network fees, serves history and sends
automatic refunds. It never holds members' money or keys.

> In development. Testnet only, with test money.

Plan:
[ARCHITECTURE.md](https://github.com/tallypot/tallypot-docs/blob/main/ARCHITECTURE.md).
Contract:
[tallypot-contracts](https://github.com/tallypot/tallypot-contracts).

## Run it locally

You need Node 24 and pnpm 11.

```sh
pnpm install
cp .env.example .env
pnpm dev
```

Check that it is up: `curl http://localhost:3001/health` returns `{"ok":true}`.
The blank settings in `.env` can stay blank for now.

To run the compiled version, use `pnpm build` and then `pnpm start`.

## Check your work

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

CI runs the same checks on every pull request.
