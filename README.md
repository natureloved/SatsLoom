# SatsLoom

[![CI](https://github.com/natureloved/SatsLoom/actions/workflows/ci.yml/badge.svg)](https://github.com/natureloved/SatsLoom/actions/workflows/ci.yml)

SatsLoom is a merchant payment product for Bitcoin signet: it issues invoices and settles them instantly — the demo customer vault pays with an owner-signed Tachi transfer to the merchant's x-only key, committing on the Tachi ledger in seconds with no block confirmation on the payment leg and no quorum cosign. The slower pay-to-vault route stays available: the customer pays L1 BTC to the merchant's vault address, the API watches for the deposit, it is registered as a VTXO (server-signed on the demo vault, merchant-signed in the console on a merchant-held key), and the invoice is marked paid, with an explorer link for every transaction. A Lightning rail stays available as a second option: with no LND node configured, the fixture rail issues real BOLT11 invoices in-process and credits only on a valid preimage; a real node is optional (`SATSLOOM_RAIL=lnd`).

Around settlement sits a merchant console: invoices, items, payment links, point of sale, payouts, settings, and API keys — plus a `pay.js` button and a WooCommerce gateway any site can paste in. Prices can be sats, US dollars, or Nigerian naira.

Settlement is real. Run the API and a payment you make is a payment that lands in the merchant's vault on signet — not a button that says it worked. Signet coins have no monetary value, so nothing here can move mainnet funds. The simulation surface (invoice lifecycle, refunds, payouts, liquidity views) is still present and still labelled `simulation` in every response envelope, so a caller is never confused about which path produced a result.

Instant settlement pays the merchant's x-only key: the merchant VTXO a transfer mints is owned by the merchant's own key, so the merchant can re-spend it with their own signature — no quorum cosign, no CSV exit. Ledger transfers need no quorum at all (the Tachi team confirmed this on 2026-11-30); the quorum cosign (`cosignRefund`) is only for moving vault BTC back on-chain. The change VTXO is owned by the customer vault's own x-only key, so it becomes the next payment's input — one top-up funds payments until its balance runs out. The old code paid vault P2TR addresses instead, minting VTXOs owned by the vault address's Taproot output key, a key nobody holds: those VTXOs (merchant payments `db85b1ba…`, `3a93bf82…`, `79077e02…`; customer change `c96b9564…`, `08d043c3…`, `ac3ee133…`; DrawBound draws `d9a74543…` + `fae093ac…`, `c3dea8f2…` + `ef27747f…` — 126,968 sats total, signet-only) are stranded and unrecoverable, and the transfer refuses that shape outright. Pay-to-vault deposit VTXOs (`8195ec8c…`, `e59390d7…`) are not stranded — they are owned by the merchant vault's user key.

## What is verified

**The public site is live (verified 15 Dec 2026).** The web app serves from Vercel at [satsloom.vercel.app](https://satsloom.vercel.app); `apps/web/vercel.json` rewrites `/api/*` to the API on Render ([satsloom-api.onrender.com](https://satsloom-api.onrender.com)), which persists to Neon Postgres. `GET https://satsloom.vercel.app/api/health` returns 200 with `"mode": "live"`, `"demo": false`, `"storage": "postgres"` — real invoices, `simulation: false`, settled on Tachi signet. The seeded merchant/customer vaults from November are the live vaults. Render Auto-Deploy is off, so API changes go live only on a deliberate manual deploy; the web app redeploys on every push. The rows below describe what the code does, proven by the runs and tests named in the right column.

| Capability | Status | How it is verified |
|---|---|---|
| Instant settlement on signet | ✅ proven | `POST /api/tachi/invoices/:id/pay-instant` → owner-signed Tachi transfer committed on the ledger in seconds, merchant VTXO + epoch on `signet.tachibtcscan.com` |
| Pay-to-vault settlement on signet | ✅ proven | `POST /api/tachi/invoices/:id/pay-vault` → deposit confirmed on Bitcoin, registration committed on the Tachi ledger |
| Customer vault top-up | ✅ proven | `POST /api/tachi/customer-vault/top-up` → 50,000-sat L1 deposit from the completed fund run, then register; yields one spendable VTXO |
| Merchant Tachi vault | ✅ proven | `POST /api/tachi/merchant-vault` → persistent P2TR vault from the live 7-validator quorum |
| Deposit → VTXO registration | ✅ proven | deposit tx on mempool.space; `TxVaultOpen` committed, code 0, on `signet.tachibtcscan.com` |
| Real BOLT11 invoice on signet | ✅ proven | `POST /api/live/invoices` → `lntbs…`, paid by a second node in the two-node proof; the fixture rail when no node is configured |
| Lightning payment settled and credited | ✅ proven | paid by a second node, `settled: true` |
| Preimage proof | ✅ proven | `sha256(preimage) == paymentHash` |
| L402 paywall | ✅ proven | `402 → pay → 200` with `proof: preimage-sha256` |
| LND REST backend | ✅ implemented | `SATSLOOM_RAIL=lnd` |
| Fixture backend for CI | ✅ implemented | `SATSLOOM_RAIL=fixture` |
| Route scoring on live liquidity | partial | scored from the rail's node view; single route, no multi-path |
| Instant refund to the customer vault | ✅ implemented | `POST /api/invoices/:id/refund` sends the amount back to the customer x-only key, selecting across the merchant VTXOs (multi-input) so the daemon fee is covered even when the payment VTXO holds exactly the invoice amount |
| Pay-to-vault refund | ✅ implemented | enter the customer's Tachi x-only key; the refund settles on the Tachi ledger (demo vault server-signs, own key signs in the browser). Without that key the invoice stays Settled and the response says why |
| Simulated payouts | simulation | demo mode only; Tachi settlements are not written to the payout ledger |

The credit path is deliberately conservative: a rail reporting `paid` without a valid preimage is treated as a bug or an attack and fails closed rather than crediting. The pay-to-vault path is equally strict about attribution, and BTCPay-style about amounts: deposits are claimed to one invoice only, by outpoint (`txid:vout`, so two outputs of one transaction can pay two invoices or a partial plus its top-up; a deposit already in the vault before the watcher started is only claimed when it exactly covers what is owed), every registered deposit is recorded as a spendable credit so refund and payout selection see the full balance, a partial deposit is recorded with the remainder still owed and can be topped up, an overpayment settles with the excess recorded, a covering deposit after expiry settles flagged `late`, and a registration that would attribute an older payment's VTXO is flagged `registration-blocked` instead of crediting the wrong one.

### Run it live

```sh
# 1. API on :3001 against your signet LND node
bash scripts/start-live-api.sh

# 2. web on :5174 (proxies /api)
cd apps/web && npm run dev
```

`scripts/start-live-api.sh` sets `SATSLOOM_RAIL=lnd`, points `LND_REST_URL` at `https://127.0.0.1:8080`, loads the macaroon as hex, and pins `SATSLOOM_LIGHTNING_NETWORK=signet`. It also defaults `LND_ALLOW_INSECURE_HTTP=true` for local signet development over plain HTTP.

Manual configuration:

| Variable | Meaning |
|---|---|
| `SATSLOOM_RAIL` | `lnd` for a real node, `fixture` for CI |
| `LND_REST_URL` / `LND_MACAROON_HEX` / `LND_CA_CERT_PATH` | node endpoint, admin macaroon (hex), TLS CA |
| `LND_ALLOW_INSECURE_HTTP` | set `true` only for a private-network node over plain HTTP |
| `SATSLOOM_LIGHTNING_NETWORK` | `signet` (or `regtest`, `mainnet`) |
| `SATSLOOM_DATA_FILE` | local JSON store path; on Render, a cache hydrated from Postgres (see below) |

A strictly-configured but broken node takes the live routes offline loudly (503 with the reason) instead of silently falling back to fixtures.

### Test a payment end to end

From the landing page, **Start as merchant** (`#start`) offers the two receiving choices — a Tachi vault key (recommended) or the demo vault — and the console nav opens Dashboard/Invoices directly: create an invoice, open its checkout link, and pay it. The instant path pays from the demo customer vault with an owner-signed Tachi transfer — no block wait, receipt on the Tachi Explorer. The pay-to-vault path shows the merchant vault address: send the invoice amount in L1 BTC to it from any signet wallet (partial top-ups and overpayments are handled and flagged, not lost), or in one click from a connected Xverse wallet. The API watches the address; registration is server-signed on the demo vault and merchant-signed in the console on a merchant-held key, and the invoice is marked paid once the covering deposits are registered — verify the deposit on mempool.space and the registration on the Tachi Explorer.

The landing page also carries a checkout preview card, labelled "preview, not a live invoice" — it is a picture of the real checkout, not a payable invoice.

Or pay a Lightning invoice from the lab with any signet wallet, or run the two-node proof:

```sh
node scripts/live-signet-proof.mts
```

It issues an invoice, pays it from a second node, and checks the returned preimage against the payment hash.

## Run locally

Requirements: Node.js 22 and npm.

```sh
npm ci
npm test          # fixture rail pinned in vitest.config.ts
npm run typecheck
npm run build
npm run dev       # API :3001, web :5174 (builds the API bundle first)
npm run smoke:api
npm run test:e2e  # Playwright browser smoke tests (first run: npx playwright install chromium)
```

Tests: the unit suite and the Playwright browser suite (landing, checkout, console, POS, entry, Xverse mobile, receipt) run in CI on every push; run `npm test` and `npm run test:e2e` for current counts — verified 15 Dec 2026. CI runs typecheck, tests, builds, the browser suite, and a report-only `npm audit` on every push and pull request.

## UI

The interface is Warm v5 (10 Dec 2026): cream paper `#FBF6EF`, white cards, terracotta `#B9531F` for actions only, sage `#5B8A72` for Paid and vault states, Bitcoin amber `#F7931A` only where money is live. Fraunces headlines, DM Sans body. Light is the default; a dark theme is one toggle away (dark paper `#17120A`, text `#EFE7D3`, settled sage `#B8E069`, lighter terracotta `#E07840` for text). The mark is the One-bead: a single sat as a bead on a thread — terracotta tile, amber thread, sage ring, cream bead, terracotta dot; no ₿. The landing headline is "Sats, woven live." (84px desktop / 56px mobile), with a proof strip from the demo payment (preimage sample, explorer epoch 1977461, fee 1 sat, settled ~6 sec). The landing is uncrowded: a quiet-bar nav (One-bead logo and wordmark, plain Demo store link, circled theme toggle) over a thin 3px woven thread hairline, hero + pay-it-for-real checkout, two ways to pay, how it works, point of sale / payment links, and a footer. The hero entrance is "the thread settles": headline words rise, a woven thread draws itself under the headline, the bead travels it and lands, and the "live." highlight sweeps in — once, then it rests. Reduced-motion visitors get the settled still. The merchant console rail, vault + payouts, recent invoices and the lab live in the console, not on the landing page. The merchant vault card is dark.

Contrast, measured on the Warm tokens: light body text 14.6:1, terracotta actions 4.5:1, dark body text 15.1:1 — all at or above WCAG AA. The layout is mobile-first. The theme choice is set before first paint (no flash), follows the OS until you choose explicitly, and persists in `localStorage`.

`apps/web/DESIGN.md` is a short summary of the Warm system; the tokens in `apps/web/src/loom.css` remain the source of truth.

### Wallet connect

Xverse is the **customer** checkout wallet only. Merchants receive to a Tachi vault key (recommended) or the demo vault; merchant Xverse connect was removed on 15 Dec 2026 because it was receive-only — no payout or refund signing path, so settled sats stranded in-product. A key registered from Xverse before removal keeps receiving and can be switched away from in Settings.

A visitor can pay a pay-to-vault invoice from their own signet wallet in one click, on either custody: demo vault or merchant-held key (whose deposit address derives from the public key; the merchant registers the deposit by signing in the console, so Paid appears once they sign). The checkout offers **Pay with Xverse** (via sats-connect), which is asked to add and switch to Tachi signet before sending — currently blocked upstream: the real-app test on 16 Dec 2026 showed Xverse adds the network then 404s, because it expects an Esplora-style API at the custom BTC URL and no Tachi endpoint serves one, so use Pay instantly or the manual vault address until an Esplora-compatible endpoint exists; Xverse is the only connected wallet offered, because UniSat has no custom-network support and cannot be switched to Tachi signet (its Signet is public Bitcoin signet, a different chain). On a phone browser with no injected wallet, checkout offers **Open in Xverse app**: the page reopens inside the Xverse in-app browser via Xverse's universal link, carrying a single-use 5-minute hand-off code — never the checkout token, which must not travel through a third-party URL. The in-app page redeems the code for a fresh scoped checkout token. If Xverse is not installed, an install link plus the manual address + amount stay as the fallback. The wallet signs the exact deposit to the merchant vault address in-wallet. Customer checkout never asks for a mnemonic. A wallet on the wrong network cannot pay: only tb1… (signet) payment addresses are accepted, so a mainnet wallet fails loudly instead of sending real funds. The instant path still pays from the demo customer vault on the server — a visitor cannot connect their own Tachi vault to it, because that would need their vault mnemonic, which this site will never ask for.

The merchant’s own key is different. In Settings they paste an x-only public key, or create a vault on this device. Those words are generated in the browser with the Tachi SDK, shown once, and not sent. The server stores the public key. A locked copy can stay in this browser; the written words are the backup — lose the passphrase and the key is gone, the server never sees it and cannot recover it. The old server-held vault remains as **Demo vault (SatsLoom holds keys, signet only)**. Pay-to-vault composes with a merchant-held key: registering the deposit is a TxDeposit envelope (amount + nonce + fee) signed by the vault key, so the server prepares it and the merchant signs in the browser with their vault words — the same client-signing shape as payouts and refunds. A key registered from a wallet app has no vault words and stays instant-receive-only; SatsLoom never asks for a wallet seed phrase.

## Simulation surface

This is deliberate and stays visible. The simulation and live paths run side by side, and every envelope names its rail and whether it is simulated, so the two cannot be mistaken for each other.

**Live mode** (`SATSLOOM_DEMO_MODE=false` + `NODE_ENV=production`, the production deployment): creating an invoice and opening a checkout session work and are labelled `simulation: false` — they are real invoices, payable through the Tachi routes. Every simulation-only route (simulate-payment, simulated settle/refund/payouts, route selection, x402 demo receipts) answers 503, even to the admin token. All mutations except invoice/checkout creation need `SATSLOOM_ADMIN_TOKEN`.

**Demo mode** (`SATSLOOM_DEMO_MODE=true`, or any non-production run without the flag): the simulated lifecycle endpoints work alongside the live ones, for inspection without moving funds.

- Invoice lifecycle, refunds, payouts, liquidity, transactions: simulated records (demo mode only for the actions; the reads stay labelled `simulation: true`).
- x402: **live** L402 when a node is configured; the signed HMAC demo receipt remains as a fallback when one is not — and is unavailable in live mode.
- Route quotes: sample capacities when no node is configured; scored from the rail's node view when one is.

## Merchant console

The site opens on a short landing page. Merchants register an account (**Create your store**, `#register`: email + password, one store per merchant) or **Sign in** (`#signin`); **Start as merchant** then goes to the receiving-key choice (`#start`: Tachi vault key recommended, or the demo vault; there is no merchant wallet connect). Invoices, links, keys, webhooks, vault, payouts, refunds, CSV export and settings are scoped to the signed-in store — another merchant's resources answer 404. Customers never need an account to pay. The console is Dashboard, Invoices, Items, Payment links, Payouts, Settings, and API keys. Point of sale (`#pos`) sits on the console rail, the mobile tab bar, and the landing page; the till flips to **Paid** by itself when the customer settles, no refresh needed. On mobile (≤760px) the console rail becomes a fixed bottom tab bar — Dashboard, Invoices, Point of sale (raised terracotta central action), Payouts, Settings — with Items, Payment links and API keys under Settings → More; desktop keeps the rail. A new invoice returns a checkout link `#checkout/<invoiceId>/<checkoutToken>` and a QR code. The customer page shows the store name, the amount in the store currency and in sats, a QR, a countdown, and Pay. Status updates over the invoice SSE stream. A paid invoice shows a receipt and can send the customer back to `redirectUrl`. Route lab, x402, and telemetry are under `#lab`, not in the store.

Prices can be sats, US dollars, or Nigerian naira. A fiat invoice is converted once, from a public Bitcoin price (Coinbase, then CoinGecko, then Kraken with a USD/NGN rate). If all are down, the last saved price or a labelled stand-in rate is used and the checkout says so. That rate stays on the invoice.

Payment links (`#pay/<id>`) are a fixed price or an amount the customer types. Opening one creates an invoice. Point of sale (`#pos`) sells from the store's item list (`#items`: name, price in sats, US dollars, or naira; edit, hide, or delete any time) — tap items into a cart with quantities, charge the total, and the till shows a QR and flips to Paid live when the invoice settles. The server recomputes the cart total from item ids and quantities and snapshots the lines on the invoice; a mixed sats-and-fiat cart converts each fiat subtotal at the rate locked when charged. A keypad tab covers anything not on the list. Invoices export to CSV from the console (**Export CSV**, honouring the current search/status filter) or `GET /api/invoices/export.csv` with a merchant session, the operator token, or a store key with `invoices:read`; `books`, `status`, `q`, `from`, and `to` filters apply. A buyer email on an invoice is stored for the merchant's records and the export — SatsLoom does not email receipts; the customer receipt is the checkout page after payment.

Payouts show what the vault key can spend, what is still waiting on a customer, and what sits on the vault address and is not withdrawn from here. A 64-character public key is sent with a real Tachi transfer when this server recorded an instant-payment outpoint that covers the amount and the daemon fee. A Bitcoin address is saved as **Not sent**: moving those coins on-chain needs a quorum signature this service does not perform, and nothing is broadcast.

Test mode (Settings) marks new invoices as practice: the console banner says nothing settles on Tachi signet, and checkout offers **Mark as paid (test)** instead of starting a Tachi payment. With test mode off, the banner reads "Live settlement on Tachi signet". API keys created in test mode start with `sl_test_` and only work while test mode is on. Live keys start with `sl_live_`.

Any site can paste `pay.js` (see `/example-store.html`). WooCommerce is `plugins/woocommerce/satsloom-gateway`. Request and webhook details are in [docs/api.md](docs/api.md).

**Webhooks are self-serve.** Under **API keys → Webhooks** a merchant adds up to 20 endpoints (public `https://` addresses), each with its own signing secret shown once at creation/rotation, sends a signed test delivery, and watches the delivery log (status, attempts, last error, dead letters, retry). Endpoint management is console-only (signed-in session or operator); a store API key with `webhooks:manage` can read the delivery log and redeliver, but cannot create endpoints or rotate secrets. Deliveries go through the durable outbox (persisted before the first attempt, 8 attempts with backoff, deduplicated by event id). The older env-gated path — a single store `webhookUrl` or per-invoice `webhookUrl` requiring `SATSLOOM_WEBHOOK_ALLOWED_ORIGINS` + `SATSLOOM_WEBHOOK_SECRET` — keeps working unchanged for stores already configured with it; add the same address as an endpoint and clear the legacy address to migrate (a URL that is both is delivered once, endpoint-signed).

The checkout token is scoped to that one invoice (`Authorization: Checkout <token>`). It can start a payment for that invoice. It cannot list invoices, refund, or create vaults. `SATSLOOM_ADMIN_TOKEN` is the operator/admin credential for the pre-accounts legacy demo store only (its invoices, refunds, vault funding, pool top-up); it cannot see merchant stores. Merchant sessions are 30-day bearer tokens, hashed at rest; passwords are scrypt-hashed. There is no email verification or password reset yet. Migration and rollback: [docs/accounts-migration.md](docs/accounts-migration.md). The customer page has no admin-token field.

Tachi payments end at `SETTLED` and count in `GET /api/overview` revenue. They are not written to the payout ledger. Webhook bodies use the event's own `simulation` flag (`false` for a real Tachi settlement) and the event name `invoice.settled`.

`GET /api/invoices` returns invoices newest first. Filter with `status` (`New`, `Processing`, `Settled`, `Expired`, `Refunded`, `Invalid`, or an exception: `partial`, `overpaid`, `late`) and `q` (order id, description, email, id). Invoice expiry defaults to 15 minutes and can be set per invoice with `expirySeconds` (1–86400). Every invoice view carries `amountReceivedSats`, `amountRemainingSats`, `excessSats` and `paymentExceptions`: a partial payment stays Processing with the remainder owed (Invalid once expired, sats recorded), an overpayment settles with the excess on the record, and a covering payment after expiry settles flagged `late`. Exception changes also fire an `invoice.payment_exception` webhook/SSE event.

Refunds: an instant payment can be sent back from the merchant key to the customer vault key (the demo pool that paid it), or to a customer x-only key the merchant enters. On a merchant-held key the refund is prepared by the server and signed in the browser (`POST /api/invoices/:id/refund` returns `awaiting-signature`, then `.../refund/submit`); on the demo vault the server signs. Coin selection is multi-input and fee-aware (dust-safe change), so a payment VTXO holding exactly the invoice amount no longer blocks the refund — another merchant VTXO covers the daemon fee. If the whole balance cannot cover amount + fee, the API returns that error and leaves the invoice Settled. Pay-to-vault refunds need the payer's Tachi x-only key entered by the merchant (the payer used their own wallet, so no destination is on file); the registered deposit VTXO is recorded as a spendable credit, and the refund settles on the ledger. Without that key — or for invoices settled before credits were recorded — the API refuses with `executed: false` and says why, leaving the invoice Settled.

Lightning and the route lab stay available at `#lab` and `#product`. They are not the path a merchant uses to take a payment.

## Deployment

### Current status (15 Dec 2026)

This is the live deployment, not a plan: web on Vercel (satsloom.vercel.app), API on Render free (satsloom-api.onrender.com, Frankfurt), state in Neon Postgres (Frankfurt). It went live 14 Dec 2026; the November vault state was seeded into Neon on 15 Dec and verified end to end through the public site, including a real test invoice (`simulation: false`). `apps/web/vercel.json` rewrites `/api/*` to the Render host, so the site calls same-origin `/api` and `VITE_API_BASE_URL` stays empty. Render Auto-Deploy is **off**: pushing to main redeploys the web app only; the API deploys when someone clicks Manual Deploy, which keeps API changes deliberate. The steps below are how it was set up and how to reproduce it.

The web app stays on Vercel. The API does not: it has to stay a process so pay-to-vault watchers can run. Render's free web service has no card check and no disk that survives sleep, so the API stores its JSON files in hosted Postgres (Neon or Supabase, both free, no card) and reloads them on every boot. `GET /api/health` is public, does not touch the database, and is what an uptime monitor hits so the free instance does not stay asleep. It is liveness only — always `ok: true` while the process answers, so a dependency outage cannot restart-loop the service — and it carries `commit` (the deployed `RENDER_GIT_COMMIT`, or `"unknown"` locally) so deploy drift against main is exact. Dependency honesty lives at `GET /api/health/ready`: live bounded checks of the Tachi daemon and Postgres persistence, 200 when ready and 503 when degraded. Point settlement monitoring at readiness, uptime monitoring at liveness.

Local dev leaves `DATABASE_URL` unset and keeps the JSON file. Tests do the same.

`render.yaml` is a Render blueprint for that service (`Dockerfile.api`, plan Free, health check `/api/health`). `fly.toml` remains in the repo for a host with a volume; it is not the path below.

### 1. Postgres

Create a free database and copy its **pooled** connection string (TLS on).

- Neon: New project, then Connect, pooled connection. The host looks like `ep-….neon.tech` and the URL includes `sslmode=require`.
- Supabase: Project Settings, Database, Connection string, URI, **Transaction pooler** (port 6543). Append `?sslmode=require` if it is missing.

That URL is `DATABASE_URL`. It will hold invoice state and, if you use the demo vault, that vault’s signet mnemonic — encrypted at rest if `SATSLOOM_VAULT_KEY` is set (see below), plaintext otherwise. A merchant-held key is not stored there — only the public key. Treat the database as a secret either way. Do not commit the URL.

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

In UptimeRobot (free): new monitor, type HTTP(s), URL `https://<your-service>.onrender.com/api/health`, interval 5 minutes. The path needs no token. A 200 keeps the free instance from sleeping. The body is small and does not query Postgres. Keep exactly one always-awake free service in the Render workspace (750 free instance hours/month covers one, not two) and never point the monitor at `/api/health/ready` — the full assessment, terms check, and deploy-automation options are in [docs/hosting-always-on.md](docs/hosting-always-on.md).

### 4. Point the Vercel web app at Render

The live setup uses a rewrite, committed in `apps/web/vercel.json` (that folder is the Vercel project's Root Directory; a `vercel.json` at the repo root is never read):

```json
{ "rewrites": [{ "source": "/api/:path*", "destination": "https://satsloom-api.onrender.com/api/:path*" }] }
```

The site then calls same-origin `/api`, `VITE_API_BASE_URL` stays empty, and no CORS origin needs to match. Change the destination host if your Render service has a different name.

The alternative is `VITE_API_BASE_URL` = `https://<your-service>.onrender.com` in the Vercel project's environment variables (no `/api` suffix, no trailing slash; Vite reads it at build time, so redeploy after saving). That route also needs the API's `WEB_ORIGIN` set to the Vercel origin or the browser blocks checkout.

Locally, leave `VITE_API_BASE_URL` empty. The dev server proxies `/api` to port 3001.

### 5. Optional: encrypt vault mnemonics at rest

By default the demo/customer/fund vault mnemonics persist as plaintext JSON, mirrored into Postgres — database access alone yields signing material (signet only, but still). To encrypt them with a key kept outside the database:

1. Generate a key: `openssl rand -base64 32`. Back it up like a mnemonic — losing it loses the vaults it encrypts.
2. Set `SATSLOOM_VAULT_KEY` to that value in the Render service's environment (dashboard only, never in the repo or the database).
3. Manual Deploy. Existing plaintext records keep loading and upgrade to AES-256-GCM ciphertext (`enc:v1:...`) on their next write; no migration step.
4. Verify: `GET /api/tachi/merchant-vault` still returns the vault, and a new payment still settles.

If the key is later removed or changed, encrypted records refuse to load (the vault reports unavailable and the ciphertext is left untouched) until the correct key is restored and the service restarted.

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
| `SATSLOOM_WEBHOOK_ENCRYPTION_KEY` | API | Optional, recommended. Encrypts merchant webhook endpoint signing secrets at rest (AES-256-GCM). Without it, `SATSLOOM_VAULT_KEY`, then `SATSLOOM_ADMIN_TOKEN`, then `SATSLOOM_PROOF_SECRET` is used as key material when set. |
| `SATSLOOM_WEBHOOK_ALLOWED_ORIGINS` | API | Legacy path only: comma-separated https origins for the store/per-invoice `webhookUrl`. Merchant endpoints need no allow list. May stay empty. |
| `SATSLOOM_WEBHOOK_SECRET` | API | Legacy path only: HMAC secret for legacy webhook bodies. Endpoint deliveries use each endpoint's own secret. |
| `TACHI_NETWORK` | API | `signet` for the public daemon. |
| `SATSLOOM_VAULT_KEY` | API | Optional. Encrypts persisted vault mnemonics at rest (AES-256-GCM). Unset keeps plaintext records. |
| `VITE_API_BASE_URL` | Web build | API origin. Empty uses same-origin `/api`. |

Fiat prices need no key. The API asks Coinbase, then CoinGecko, then Kraken, and otherwise locks the last saved price or a labelled stand-in rate on the invoice.

The table above and `render.yaml` are the authoritative variable list. Never commit token values, webhook secrets, or vault mnemonics.

## Repository layout

```text
apps/web/                  React/Vite UI (Warm v5: cream/terracotta, Fraunces)
apps/web/public/pay.js     Cross-origin pay button (see docs/api.md)
apps/web/public/example-store.html   Example café checkout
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
- Webhook endpoints are merchant-managed but SSRF-guarded: public HTTPS domain names only (no IP literals, localhost, private-network names, credentials, or query strings); at delivery time the hostname is re-resolved, every answer must be a public IPv4/IPv6 address (private/loopback/link-local/metadata ranges refused), the connection is pinned to a validated address with the hostname as TLS servername, redirects are never followed, and each attempt has a hard timeout and response-size cap. Endpoint signing secrets are shown once and stored AES-256-GCM-encrypted when key material is configured (see the variable table).
- Non-public API routes require `SATSLOOM_ADMIN_TOKEN` when demo mode is disabled. The two exceptions are creating an invoice (`POST /api/invoices`) and opening a checkout session (`POST /api/checkout/session`): they move no money, they are rate-limited, and the public site issues invoices from the browser, where no admin token exists.
- The merchant holds their key by default. The API stores the x-only public key. The demo vault is the only path that keeps a mnemonic, and only for signet. Withdrawals of a merchant-held balance are signed in the browser.
- Secrets are never written into `.git/config`, the remote URL, or commit history. Pass a GitHub token inline (`git -c http.extraHeader='Authorization: Basic …'`) if you contribute commits.
- Dependency audit triage and the remaining known findings are documented in [SECURITY.md](SECURITY.md); CI prints the audit report on every run.

## License

Licensed under the MIT License. See [LICENSE](LICENSE).
