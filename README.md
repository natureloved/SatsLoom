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
| Instant refund to the customer vault | ✅ when the merchant VTXO covers amount + fee | `POST /api/invoices/:id/refund` spends the payment VTXO back to the customer x-only key |
| Pay-to-vault refund | not executed | the customer's wallet key is not on this server; the invoice stays Settled and the response says so |
| Simulated payouts | simulation | demo mode only; Tachi settlements are not written to the payout ledger |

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
npm test          # fixture rail pinned in vitest.config.ts
npm run typecheck
npm run build
npm run dev       # API :3001, web :5174
npm run smoke:api
```

## UI

The interface has light and dark themes. Both are token-driven: every palette value is a CSS custom property, so a theme is one attribute on `<html>`. The initial value is set before first paint (no flash), follows the OS while you have not chosen explicitly, and persists your choice in `localStorage`. Contrast in both themes is measured against WCAG AA — the light palette keeps body text at 17.3:1 and accents at 4.7:1.

The layout is mobile-first and verified overflow-free at 320, 360, 390, 414, 600, 768, 1024, 1280, and 1600 px.

### Wallet connect

A visitor can pay a pay-to-vault invoice from their own signet wallet in one click, and only when the store is on the demo vault. The checkout offers **Connect Xverse** (via sats-connect) and **Connect UniSat**; if neither is installed it shows install links instead, and the manual address + amount stays as the fallback. The wallet signs the exact deposit to the merchant vault address in-wallet. Customer checkout never asks for a mnemonic. A wallet on the wrong network cannot pay: only tb1… (signet) payment addresses are accepted, so a mainnet wallet fails loudly instead of sending real funds. The instant path still pays from the demo customer vault on the server — a visitor cannot connect their own Tachi vault to it, because that would need their vault mnemonic, which this site will never ask for.

The merchant’s own key is different. In Settings they paste an x-only public key, or create a vault on this device. Those words are generated in the browser with the Tachi SDK, shown once, and not sent. The server stores the public key. A locked copy can stay in this browser; the written words are the backup. The old server-held vault remains as **Demo vault (SatsLoom holds keys, signet only)**. Pay-to-vault uses only that demo vault, because registering the deposit needs a signature the server does not have for a merchant-held key.

## Simulation surface

This is deliberate and stays visible. The simulation and live paths run side by side, and every envelope names its rail and whether it is simulated, so the two cannot be mistaken for each other.

**Live mode** (`SATSLOOM_DEMO_MODE=false` + `NODE_ENV=production`, the production deployment): creating an invoice and opening a checkout session work and are labelled `simulation: false` — they are real invoices, payable through the Tachi routes. Every simulation-only route (simulate-payment, simulated settle/refund/payouts, route selection, x402 demo receipts) answers 503, even to the admin token. All mutations except invoice/checkout creation need `SATSLOOM_ADMIN_TOKEN`.

**Demo mode** (`SATSLOOM_DEMO_MODE=true`, or any non-production run without the flag): the simulated lifecycle endpoints work alongside the live ones, for inspection without moving funds.

- Invoice lifecycle, refunds, payouts, liquidity, transactions: simulated records (demo mode only for the actions; the reads stay labelled `simulation: true`).
- x402: **live** L402 when a node is configured; the signed HMAC demo receipt remains as a fallback when one is not — and is unavailable in live mode.
- Route quotes: sample capacities when no node is configured; scored from the rail's node view when one is.

## Merchant console

The site opens on a short landing page. **Open the demo store** goes to the merchant console: Dashboard, Invoices, Payment links, Payouts, Settings, and API keys. **Try checkout** opens the example café. Point of sale sits on the console rail and on the landing page. A new invoice returns a checkout link `#checkout/<invoiceId>/<checkoutToken>` and a QR code. The customer page shows the store name, the amount in the store currency and in sats, a QR, a countdown, and Pay. Status updates over the invoice SSE stream. A paid invoice shows a receipt and can send the customer back to `redirectUrl`. Route lab, x402, and telemetry are under `#lab`, not in the store.

Prices can be sats, US dollars, or Nigerian naira. A fiat invoice is converted once, from a public Bitcoin price (CoinGecko, then mempool.space). If both are down, a stand-in rate is used and the checkout says so. That rate stays on the invoice.

Payment links (`#pay/<id>`) are a fixed price or an amount the customer types. Opening one creates an invoice. Point of sale (`#pos`) is a keypad that shows a QR on the till.

Payouts show what the vault key can spend, what is still waiting on a customer, and what sits on the vault address and is not withdrawn from here. A 64-character public key is sent with a real Tachi transfer when this server recorded an instant-payment outpoint that covers the amount and the daemon fee. A Bitcoin address is saved as **Not sent**: moving those coins on-chain needs a quorum signature this service does not perform, and nothing is broadcast.

Test mode (Settings) marks new invoices as practice. Checkout offers **Mark as paid (test)** and does not start a Tachi payment. API keys created in test mode start with `sl_test_` and only work while test mode is on. Live keys start with `sl_live_`.

Any site can paste `pay.js` (see `/example-store.html`). WooCommerce is `plugins/woocommerce/satsloom-gateway`. Request and webhook details are in [docs/api.md](docs/api.md).

The checkout token is scoped to that one invoice (`Authorization: Checkout <token>`). It can start a payment for that invoice. It cannot list invoices, refund, or create vaults. `SATSLOOM_ADMIN_TOKEN` stays on operator actions (invoice list in production, refunds, vault funding, top-up). The customer page has no admin-token field.

Tachi payments end at `SETTLED` and count in `GET /api/overview` revenue. They are not written to the payout ledger. Webhook bodies use the event's own `simulation` flag (`false` for a real Tachi settlement) and the event name `invoice.settled`.

`GET /api/invoices` returns invoices newest first. Filter with `status` (`New`, `Processing`, `Settled`, `Expired`, `Refunded`, `Invalid`) and `q` (order id, description, email, id). An unpaid invoice past its 15-minute expiry is Expired. An off-amount deposit is not credited: the invoice stays Processing, then Invalid once it expires. A full payment that commits after expiry is still Settled and flagged `late`.

Refunds: an instant payment can be sent back with `transferToXOnlyKey` from the merchant key to the customer vault key. The daemon fee comes out of the spent VTXO, so a VTXO that holds exactly the invoice amount cannot fund the fee — the API returns that error and leaves the invoice Settled. Pay-to-vault refunds are not executed: the payer's wallet key is not here, and the deposit output index is not recorded, so the API will not guess a transfer. The response says that, with `executed: false`.

Lightning and the route lab stay available at `#lab` and `#product`. They are not the path a merchant uses to take a payment.

## Deployment

The web app stays on Vercel. The API does not: it has to stay a process so pay-to-vault watchers can run. Render's free web service has no card check and no disk that survives sleep, so the API stores its JSON files in hosted Postgres (Neon or Supabase, both free, no card) and reloads them on every boot. `GET /api/health` is public, does not touch the database, and is what an uptime monitor hits so the free instance does not stay asleep.

Local dev leaves `DATABASE_URL` unset and keeps the JSON file. Tests do the same.

`render.yaml` is a Render blueprint for that service (`Dockerfile.api`, plan Free, health check `/api/health`). `fly.toml` remains in the repo for a host with a volume; it is not the path below.

### 1. Postgres

Create a free database and copy its **pooled** connection string (TLS on).

- Neon: New project, then Connect, pooled connection. The host looks like `ep-….neon.tech` and the URL includes `sslmode=require`.
- Supabase: Project Settings, Database, Connection string, URI, **Transaction pooler** (port 6543). Append `?sslmode=require` if it is missing.

That URL is `DATABASE_URL`. It will hold invoice state and, if you use the demo vault, that vault’s signet mnemonic. A merchant-held key is not stored there — only the public key. Treat the database as a secret. Do not commit the URL.

On startup the API runs `CREATE TABLE IF NOT EXISTS satsloom_documents` itself. There is no migration command.

### 2. Render

In the Render dashboard: New, Web Service, connect this repo. Language Docker. Dockerfile path `Dockerfile.api`. Root directory the repo. Instance type Free. Health check path `/api/health`.

Or, from the repo: Render, New, Blueprint, and point it at `render.yaml`. Fill the secrets the blueprint marks as sync: false.

Environment variables on the service (names only here; set the values in the dashboard):

| Name | Value |
|---|---|
| `NODE_ENV` | `production` |
| `SATSLOOM_DEMO_MODE` | `false` |
| `SATSLOOM_TACHI_FUND_ENABLED` | `true` |
| `SATSLOOM_DATA_DIR` | `/tmp/satsloom` |
| `SATSLOOM_DATA_FILE` | `/tmp/satsloom/satsloom.json` |
| `SATSLOOM_STORE_NAME` | the name on checkout, for example `Acme Coffee` |
| `DATABASE_URL` | the Neon or Supabase pooled URL |
| `WEB_ORIGIN` | the Vercel origin, for example `https://satsloom.vercel.app` |
| `SATSLOOM_ADMIN_TOKEN` | long random string, operator only |
| `SATSLOOM_PROOF_SECRET` | long random string |

`PORT` is set by Render. Do not pin it.

Deploy. The URL looks like `https://satsloom-api.onrender.com`. Open `https://satsloom-api.onrender.com/api/health` and confirm `"ok": true` and `"storage": "postgres"`.

A free service sleeps after about 15 minutes without traffic. The first request after sleep can take half a minute while Render starts the process, which then reloads Postgres and resumes any pay-to-vault watcher that was still `watching`.

### 3. Uptime ping

In UptimeRobot (free): new monitor, type HTTP(s), URL `https://<your-service>.onrender.com/api/health`, interval 5 minutes. The path needs no token. A 200 keeps the free instance from sleeping. The body is small and does not query Postgres.

### 4. Point the Vercel web app at Render

Vercel project, Settings, Environment Variables:

- `VITE_API_BASE_URL` = `https://<your-service>.onrender.com`

No `/api` suffix and no trailing slash. Vite reads it at **build** time, so redeploy the web project after saving it. The API's `WEB_ORIGIN` must be that Vercel site's origin (`https://<project>.vercel.app`) or the browser will block the checkout.

Locally, leave `VITE_API_BASE_URL` empty. The dev server proxies `/api` to port 3001.

### Variable names

| Variable | Where | Meaning |
|---|---|---|
| `SATSLOOM_ADMIN_TOKEN` | API | Operator bearer token. Not used on the customer checkout. |
| `SATSLOOM_PROOF_SECRET` | API | Signs demo x402 receipts. |
| `SATSLOOM_DEMO_MODE` | API | `false` in production. Simulation routes then answer 503. |
| `SATSLOOM_TACHI_FUND_ENABLED` | API | `true` to enable instant pay, pay-to-vault, and the merchant vault. |
| `DATABASE_URL` | API | Pooled Neon or Supabase URL. Unset locally; the JSON file is the store. |
| `SATSLOOM_DATA_FILE` | API | JSON store path. Vault files share its directory. On Render this is a cache hydrated from Postgres. |
| `SATSLOOM_DATA_DIR` | API | Optional override for that directory. |
| `SATSLOOM_STORE_NAME` | API | Name on checkout and the console. |
| `WEB_ORIGIN` | API | Browser origin allowed to call the API. |
| `SATSLOOM_WEBHOOK_ALLOWED_ORIGINS` | API | Comma-separated https origins. Both this and the secret are required before a webhook is accepted. |
| `SATSLOOM_WEBHOOK_SECRET` | API | HMAC secret for webhook bodies. |
| `TACHI_NETWORK` | API | `signet` for the public daemon. |
| `VITE_API_BASE_URL` | Web build | API origin. Empty uses same-origin `/api`. |

Fiat prices need no key. The API asks CoinGecko, then mempool.space, and otherwise locks a labelled stand-in rate on the invoice.

Other names are in `.env.example`. Never commit token values, webhook secrets, or vault mnemonics.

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
- The merchant holds their key by default. The API stores the x-only public key. The demo vault is the only path that keeps a mnemonic, and only for signet. Withdrawals of a merchant-held balance are signed in the browser.
- Secrets are never written into `.git/config`, the remote URL, or commit history. Pass a GitHub token inline (`git -c http.extraHeader='Authorization: Basic …'`) if you contribute commits.

## License

Licensed under the MIT License. See [LICENSE](LICENSE).
