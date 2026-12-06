# SatsLoom

SatsLoom is a merchant payment product for Bitcoin signet: it issues invoices and settles them instantly — the demo customer vault pays with an owner-signed Tachi transfer to the merchant's x-only key, committing on the Tachi ledger in seconds with no block confirmation on the payment leg and no quorum cosign. The slower pay-to-vault route stays available: the customer pays L1 BTC to the merchant's vault address, the API watches for the deposit, registers it as a VTXO, and marks the invoice paid, with an explorer link for every transaction. A Lightning rail stays live as a second option (real BOLT11 invoices on its own node, credited only on a valid preimage), but it is no longer the settlement story.

Settlement is real. Run the API and a payment you make is a payment that lands in the merchant's vault on signet — not a button that says it worked. Signet coins have no monetary value, so nothing here can move mainnet funds. The simulation surface (invoice lifecycle, refunds, payouts, liquidity views) is still present and still labelled `simulation` in every response envelope, so a caller is never confused about which path produced a result.

Instant settlement pays the merchant's x-only key: the merchant VTXO a transfer mints is owned by the merchant's own key, so the merchant can re-spend it with their own signature — no quorum cosign, no CSV exit. Ledger transfers need no quorum at all (the Tachi team confirmed this on 2026-11-30); the quorum cosign (`cosignRefund`) is only for moving vault BTC back on-chain. The change VTXO is owned by the customer vault's own x-only key, so it becomes the next payment's input — one top-up funds payments until its balance runs out. The old code paid vault P2TR addresses instead, minting VTXOs owned by the vault address's Taproot output key, a key nobody holds: those VTXOs (merchant payments `db85b1ba…`, `3a93bf82…`, `79077e02…`; customer change `c96b9564…`, `08d043c3…`, `ac3ee133…`; DrawBound draws `d9a74543…` + `fae093ac…`, `c3dea8f2…` + `ef27747f…` — 126,968 sats total, signet-only) are stranded and unrecoverable, and the transfer refuses that shape outright. Pay-to-vault deposit VTXOs (`8195ec8c…`, `e59390d7…`) are not stranded — they are owned by the merchant vault's user key.

## Live rail

The deployed API has **no LND node configured** — its Lightning rail is the fixture, so the live settlement on the public site is the Tachi rows below (instant transfer + pay-to-vault on Bitcoin signet). The Lightning rows are what the code does when a node *is* configured, proven by the two-node proof; they are not the current deployment. `GET /api/health` reports this honestly as `paymentExecution: "tachi-signet"`.

| Capability | Status | How it is verified |
|---|---|---|
| Instant settlement on signet | ✅ live | `POST /api/tachi/invoices/:id/pay-instant` → owner-signed Tachi transfer committed on the ledger in seconds, merchant VTXO + epoch on `signet.tachibtcscan.com` |
| Pay-to-vault settlement on signet | ✅ live | `POST /api/tachi/invoices/:id/pay-vault` → deposit confirmed on Bitcoin, registration committed on the Tachi ledger |
| Customer vault top-up | ✅ live | `POST /api/tachi/customer-vault/top-up` → 50,000-sat L1 deposit from the completed fund run, then register; yields one spendable VTXO |
| Merchant Tachi vault | ✅ live | `POST /api/tachi/merchant-vault` → persistent P2TR vault from the live 7-validator quorum |
| Deposit → VTXO registration | ✅ live | deposit tx on mempool.space; `TxVaultOpen` committed, code 0, on `signet.tachibtcscan.com` |
| Real BOLT11 invoice on signet | ✅ live | `POST /api/live/invoices` → `lntbs…` |
| Lightning payment settled and credited | ✅ live | paid by a second node, `settled: true` |
| Preimage proof | ✅ live | `sha256(preimage) == paymentHash` |
| L402 paywall | ✅ live | `402 → pay → 200` with `proof: preimage-sha256` |
| LND REST backend | ✅ implemented | `SATSLOOM_RAIL=lnd` |
| Fixture backend for CI | ✅ implemented | `SATSLOOM_RAIL=fixture` |
| Route scoring on live liquidity | partial | scored from the rail's node view; single route, no multi-path |
| Refunds, payouts | simulation | records only; no transfer is executed |

The credit path is deliberately conservative: a rail reporting `paid` without a valid preimage is treated as a bug or an attack and fails closed rather than crediting. The pay-to-vault path is equally strict: a deposit only settles an invoice when its amount equals the invoice amount exactly and its txid has not already been settled, and a registration that would attribute an older payment's VTXO fails loudly instead of crediting the wrong one.

### Run it live

```sh
# 1. API on :3001 against your signet LND node
bash scripts/start-live-api.sh

# 2. web on :5174 (proxies /api)
cd apps/web && npm run dev
```

`scripts/start-live-api.sh` sets `SATSLOOM_RAIL=lnd`, points `LND_REST_URL` at `https://127.0.0.1:8080`, loads the macaroon as hex, and pins `SATSLOOM_LIGHTNING_NETWORK=signet`.

Manual configuration:

| Variable | Meaning |
|---|---|
| `SATSLOOM_RAIL` | `lnd` for a real node, `fixture` for CI |
| `LND_REST_URL` / `LND_MACAROON_HEX` / `LND_CA_CERT_PATH` | node endpoint, admin macaroon (hex), TLS CA |
| `LND_ALLOW_INSECURE_HTTP` | set `true` only for a private-network node over plain HTTP |
| `SATSLOOM_LIGHTNING_NETWORK` | `signet` (or `regtest`, `mainnet`) |
| `SATSLOOM_DATA_FILE` | local JSON store path; omitted on Vercel |

A strictly-configured but broken node takes the live routes offline loudly (503 with the reason) instead of silently falling back to fixtures.

### Test a payment end to end

From the homepage, open the **PAY IT FOR REAL** section and pay with BTC (signet): set an amount, start the payment, and send exactly that amount in L1 BTC to the merchant vault address shown. The API watches the address, registers the deposit as a VTXO, and marks the invoice paid — verify the deposit on mempool.space and the registration on the Tachi Explorer. Or pay over Lightning with the panel below it, using any signet wallet or the two-node proof:

```sh
node scripts/live-signet-proof.mts
```

It issues an invoice, pays it from a second node, and checks the returned preimage against the payment hash.

No wallet? The site's onboarding panel lists signet faucets — `arkfaucet.com` pays a fresh `lntbs` invoice with no account, API key, or CAPTCHA. See the note on wallet connections below.

## Run locally

Requirements: Node.js 22.6 or newer and npm.

```sh
npm ci
npm test          # 157 tests, fixture rail pinned in vitest.config.ts
npm run typecheck
npm run build
npm run dev       # API :3001, web :5174
npm run smoke:api
```

## UI

The interface has light and dark themes. Both are token-driven: every palette value is a CSS custom property, so a theme is one attribute on `<html>`. The initial value is set before first paint (no flash), follows the OS while you have not chosen explicitly, and persists your choice in `localStorage`. Contrast in both themes is measured against WCAG AA — the light palette keeps body text at 17.3:1 and accents at 4.7:1.

The layout is mobile-first and verified overflow-free at 320, 360, 390, 414, 600, 768, 1024, 1280, and 1600 px.

### Wallet connect

A visitor can pay a pay-to-vault invoice from their own signet wallet in one click. The checkout offers **Connect Xverse** (via sats-connect) and **Connect UniSat**; if neither is installed it shows install links instead, and the manual address + amount stays as the fallback. The wallet signs the exact deposit to the merchant vault address in-wallet — keys never leave the wallet, and the site never asks for, accepts, or handles a mnemonic, seed phrase, or private key anywhere in this flow. A wallet on the wrong network cannot pay: only tb1… (signet) payment addresses are accepted, so a mainnet wallet fails loudly instead of sending real funds. The instant path still pays from the demo customer vault on the server — a visitor cannot connect their own Tachi vault to it, because that would need their vault mnemonic, which this site will never ask for.

## Simulation surface

This is deliberate and stays visible. The simulation and live paths run side by side, and every envelope names its rail and whether it is simulated, so the two cannot be mistaken for each other.

**Live mode** (`SATSLOOM_DEMO_MODE=false` + `NODE_ENV=production`, the production deployment): creating an invoice and opening a checkout session work and are labelled `simulation: false` — they are real invoices, payable through the Tachi routes. Every simulation-only route (simulate-payment, simulated settle/refund/payouts, route selection, x402 demo receipts) answers 503, even to the admin token. All mutations except invoice/checkout creation need `SATSLOOM_ADMIN_TOKEN`.

**Demo mode** (`SATSLOOM_DEMO_MODE=true`, or any non-production run without the flag): the simulated lifecycle endpoints work alongside the live ones, for inspection without moving funds.

- Invoice lifecycle, refunds, payouts, liquidity, transactions: simulated records (demo mode only for the actions; the reads stay labelled `simulation: true`).
- x402: **live** L402 when a node is configured; the signed HMAC demo receipt remains as a fallback when one is not — and is unavailable in live mode.
- Route quotes: sample capacities when no node is configured; scored from the rail's node view when one is.

## Deployment

The API is a long-lived process with a persistent volume — it does **not** run on Vercel. A `vercel.json` at the repo root used to route `/api/*` to an `api` service, but the Vercel project's Root Directory is `apps/web`, so Vercel never read that file at all and every `/api/*` path on the public site returned 404 until the API was deployed separately (see `docs/signet-support-plan.md`). The rewrite now lives in `apps/web/vercel.json`, the only place Vercel reads it from.

**API on the Instabox machine** (host `rastadev`, behind its tunnel): the API runs as a long-lived Node process on port 3101, with all server-persisted state under the `.data/` directory on the machine's disk (see `apps/api/src/data-dir.ts`) — the merchant/customer vaults, fund jobs, and payment records. Secrets live in a mode-600 env file on the machine (`SATSLOOM_ADMIN_TOKEN`, `SATSLOOM_PROOF_SECRET`); the local `.data/` files are migrated onto the machine once, per the runbook in `docs/signet-support-plan.md`. `.dockerignore` excludes `apps/api/.data/`, so vault mnemonics are never baked into an image. `fly.toml` is kept in the repo as the Fly.io alternative, currently unused.

**Availability — the machine sleeps.** The machine suspends after 30 minutes idle (and at most 8 hours per run), so while it sleeps the public API is unreachable and the site reports no rail configured. Nothing is lost — all state is on the machine's disk, so resuming the machine and restarting the API brings it back. A permanently-on host (Oracle Cloud Always Free, Fly.io) would remove the downtime.

**Web on Vercel** (static bundle, `apps/web`): `apps/web/vercel.json` rewrites `/api/(.*)` to the API's public tunnel URL (`/api/$1`), so the site keeps calling same-origin `/api/...` with no code change. The rewrite must live in `apps/web` because that is the project's Root Directory — a `vercel.json` at the repo root is never read by Vercel.

Locally the same API module listens on a port, so `npm run dev` gets the invoice watcher, the pay-to-vault watcher, and the fixture rail. Any `.env` variable that must be visible to the serverless functions has to be set in Vercel — the local `.env` file that backs `.env.example` is not shipped to the Function.

Other environment variables are listed in `.env.example`, including `SATSLOOM_PROOF_SECRET` and `SATSLOOM_ADMIN_TOKEN` for the simulation routes, and `SATSLOOM_WEBHOOK_*` which must both be set before any webhook destination is accepted.

## Repository layout

```text
apps/web/                  React/Vite UI (light/dark themes)
apps/api/                  Fastify API, live + simulation routes
packages/rails/            PaymentRail abstraction, LND REST + fixture backends, preimage verification
packages/bolt11/           BOLT11 encode/decode/verify, checked against the spec's test vectors
packages/domain/           Invoice lifecycle and settlement state machine
packages/router/           Deterministic single-route scoring
packages/shared/           Shared types
packages/tachi-adapter/    Tachi SDK adapter and integration spike
packages/ecommerce/        Merchant client example
scripts/live-signet-proof.mts   Two-node end-to-end payment proof
scripts/start-live-api.sh        Boots the API against a live signet node
scripts/liveness-audit.ts       Per-capability verification report (npm run audit:liveness)
```

## Security notes

- The rail never credits on trust: it verifies the preimage, and a `paid` state without a matching preimage fails closed.
- Webhooks require an exact HTTPS origin allow-list plus a signing secret; the hostname is pinned to public IPv4 at delivery time to reduce DNS-rebinding SSRF risk, and redirects are never followed.
- Non-public API routes require `SATSLOOM_ADMIN_TOKEN` when demo mode is disabled. The two exceptions are creating an invoice (`POST /api/invoices`) and opening a checkout session (`POST /api/checkout/session`): they move no money, they are rate-limited, and the public site issues invoices from the browser, where no admin token exists.
- Secrets are never written into `.git/config`, the remote URL, or commit history. Pass a GitHub token inline (`git -c http.extraHeader='Authorization: Basic …'`) if you contribute commits.

## License

Licensed under the MIT License. See [LICENSE](LICENSE).
