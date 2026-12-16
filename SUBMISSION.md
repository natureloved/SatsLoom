# SatsLoom — Project Status

> **SatsLoom is a merchant payment product for Bitcoin signet that settles invoices instantly on Tachi — an owner-signed transfer from the customer vault to the merchant's x-only key, committing in seconds — with the slower pay-by-Bitcoin-deposit route and a live Lightning rail as second options, and a transparent simulation surface.**

SatsLoom issues invoices and settles them instantly: the demo customer vault pays with an owner-signed Tachi transfer (TxTransfer) to the merchant's x-only key, the API waits for the commit and marks the invoice paid — with the transfer hash, the merchant VTXO id, and the epoch linked on the Tachi Explorer. No block confirmation on the payment leg, no quorum cosign. It also runs a live Lightning rail (real BOLT11 invoices on Bitcoin Signet via its own node, credited only when the node reveals a preimage that cryptographically hashes to the invoice's payment hash) and maintains a parallel simulation surface so route selection, state transitions, and liquidity models can be inspected without moving funds.

Instant settlement pays the merchant's x-only key: the merchant VTXO a transfer mints is owned by the merchant's own key, so the merchant can re-spend it with their own signature — no quorum cosign, no CSV exit. Ledger transfers need no quorum at all (the Tachi team confirmed this on 2026-11-30); the quorum cosign (`cosignRefund`) is only for moving vault BTC back on-chain. The change VTXO is owned by the customer vault's own x-only key, so it becomes the next payment's input — one top-up funds payments until its balance runs out. The old code paid vault P2TR addresses instead, minting VTXOs owned by the vault address's Taproot output key, a key nobody holds: those VTXOs (merchant payments `db85b1ba…`, `3a93bf82…`, `79077e02…`; customer change `c96b9564…`, `08d043c3…`, `ac3ee133…`; DrawBound draws `d9a74543…` + `fae093ac…`, `c3dea8f2…` + `ef27747f…` — 126,968 sats total, signet-only) are stranded and unrecoverable, and the transfer refuses that shape outright. Pay-to-vault deposit VTXOs (`8195ec8c…`, `e59390d7…`) are not stranded — they are owned by the merchant vault's user key.

## What is Live & Implemented

- **Instant merchant settlement on Signet:** `POST /api/tachi/invoices/:id/pay-instant` pays the invoice with an owner-signed Tachi transfer from the demo customer vault to the merchant's x-only key; the transfer commits on the Tachi ledger in seconds and the invoice is marked paid, with the transfer hash, merchant VTXO, and epoch on the Tachi Explorer. The merchant VTXO is owned by the merchant's key, so the merchant can re-spend it with their own signature. The customer vault is topped up with `POST /api/tachi/customer-vault/top-up` (one 50,000-sat L1 deposit, then register); the change VTXO funds the next payment, so one top-up lasts until its balance runs out. See `docs/signet-support-plan.md` for the verified proof and its limits.
- **Pay-to-vault merchant settlement on Signet:** `POST /api/tachi/invoices/:id/pay-vault` starts a watcher on the merchant's persistent Tachi vault (`POST /api/tachi/merchant-vault`); an exact-amount L1 BTC deposit to the vault address is registered as a VTXO and the invoice is marked paid, with the deposit linked on mempool.space and the registration on the Tachi Explorer. See `docs/signet-support-plan.md` for the verified proof and its limits (including the same-amount limitation).
- **Real BOLT11 Invoices on Signet:** Native spec-vector-tested BOLT11 codec (`packages/bolt11`) generates valid `lntbs…` invoices over LND's REST API (`POST /api/live/invoices`).
- **Cryptographic Preimage Proof:** Pure fail-closed `verifyPayment()` rule in `packages/rails`: credit requires `sha256(preimage) == paymentHash`. Missing or mismatched preimages fail closed.
- **Single-Claim Deduplication:** Process-level `CreditRegistry` ensures preimages can never be credited twice.
- **Background Invoice Poller:** `InvoiceWatcher` polls LND with exponential backoff on node outages and notifies state changes without customer button clicks.
- **Scannable Checkout UI:** `LiveSignetCheckout` renders scannable BIP21/BOLT11 QR codes, countdown timers, and live settlement indicators with revealed preimages.
- **Live L402 Paywall:** `GET /api/x402/resource` issues real 50-sat BOLT11 invoices and unlocks resources upon receiving `Authorization: L402 <macaroon>:<preimage>`.
- **Outgoing Lightning Payouts:** `POST /api/live/payouts` executes outgoing BOLT11 payments over Lightning on Signet and verifies the resulting proof.
- **Two-Node Automated Proof:** `scripts/live-signet-proof.mts` exercises an invoice, settles it from a second node, and proves preimage equality.
- **Tachi / TAURUS on Signet:** `packages/tachi-adapter` derives a vault from the live 7-validator quorum, funds it from the public signet faucet, deposits into the vault P2TR, and registers the resulting ledger VTXO. See `docs/signet-support-plan.md` for the verified proof and its limits.

## Simulation Surface (Exploration & Sandbox)

- Single-path deterministic route scoring (`packages/router`).
- Demo lifecycle transitions (`CREATED` → `QUOTED` → `PAYMENT_CONFIRMED` → `SETTLED`).
- Demo x402 sandbox with HMAC-signed `SatsLoom-Demo` receipts.

**Live mode** (`SATSLOOM_DEMO_MODE=false` + `NODE_ENV=production`, the production deployment): invoice creation and checkout sessions work and are labelled `simulation: false`; every simulation-only route answers 503, even to the admin token. Demo mode keeps the simulation surface alongside the live routes.

## Networks

Both payment rails run on **Bitcoin signet** by default, so a demonstration happens on a public chain rather than a private regtest one. `regtest` remains available for both via environment (`SATSLOOM_LIGHTNING_NETWORK`, `TACHI_NETWORK`).

| Rail | Network | How it is funded |
|---|---|---|
| Tachi instant settlement | signet | customer vault topped up once per payment by L1 deposit; payment is an owner-signed Tachi transfer into the merchant vault |
| Tachi pay-to-vault | signet | customer deposits L1 BTC to the merchant vault P2TR; API registers it as a VTXO |
| Lightning | signet | LND neutrino node + a second paying node |
| Tachi / TAURUS | signet | public no-auth signet faucet → P2WPKH wallet → vault P2TR |

Signet coins have no value. Every surface that reports a rail as live says so.

## Deployment (live)

The web app serves from Vercel ([satsloom.vercel.app](https://satsloom.vercel.app)); the API runs on Render free ([satsloom-api.onrender.com](https://satsloom-api.onrender.com), Frankfurt) with all state — JSON store, merchant/customer vaults, fund jobs, payment records — mirrored into Neon Postgres and reloaded on every boot. `apps/web/vercel.json` rewrites `/api/:path*` to the Render host so the site keeps calling same-origin `/api/...`. (The rewrite must live in `apps/web` — that is the Vercel project's Root Directory, and a `vercel.json` at the repo root is never read.) Went live 14 Dec 2026; the November vault state was seeded into Neon and verified through the public site on 15 Dec (`simulation: false` test invoice). Render Auto-Deploy is off, so API deploys are deliberate manual deploys; the web app redeploys on push. `fly.toml` is kept in the repo as an unused alternative.

**Availability — the free instance sleeps.** Render free spins down after about 15 minutes without traffic; the next request wakes it (roughly a minute) and it reloads state from Postgres and resumes watchers. Nothing is lost in a sleep: Neon is the durable store, the instance filesystem is a cache.

Live settlement on the deployment is the Tachi flows only (instant transfer + pay-to-vault on Bitcoin signet). The Lightning rows in the table below are the capability when an LND node is configured, proven by the two-node proof — the deployed API runs the fixture rail and has no node. `GET /api/health` reports `paymentExecution: "tachi-signet"`.

| Area | Status | Verification |
|---|---|---|
| **Pay-to-Vault Settlement** | ✅ Live | `POST /api/tachi/invoices/:id/pay-vault` → deposit confirmed on Bitcoin; registration committed on the Tachi ledger (`docs/signet-support-plan.md`) |
| **Instant Settlement (Tachi)** | ✅ Live | `POST /api/tachi/invoices/:id/pay-instant` → owner-signed transfer committed in seconds; merchant VTXO owned by the merchant's x-only key |
| **Merchant accounts** | ✅ Implemented — API deploy pending | Email + password, one store per merchant; scrypt passwords, hashed 30-day sessions, rate-limited enumeration-safe auth; invoices/links/keys/webhooks/vault/payouts/refunds/CSV store-scoped (cross-store 404, e2e-proven); operator token is legacy-demo-store admin only; customer checkout account-free. No email verification/password reset yet |
| **Webhook self-serve** | ✅ Implemented — API deploy pending | Merchant endpoints in console (add/edit/disable/delete, per-endpoint signing secret shown once + rotation, signed test delivery, delivery log with attempts/last error/dead letters/retry) over the durable outbox; console-only management (API keys denied), store-scoped 404s, SSRF guards (public HTTPS names, delivery-time DNS re-check + address pinning, no redirects, timeout/size caps), secrets AES-256-GCM at rest when key material is configured; legacy env-gated store URL keeps working, migration dedupes |
| **POS Paid flip + CSV reporting** | ✅ Live | The till polls its invoice (checkout token in the Authorization header) and flips to Paid unaided; `GET /api/invoices/export.csv` (operator token or `invoices:read` store key) exports invoices with payment references, RFC 4180 escaping and formula-injection guard. Buyer email is records-only — no emailed receipts, the checkout page is the receipt |
| **Customer Wallet Connect** | ⚠️ Blocked upstream | Checkout offers Xverse (sats-connect, asked to switch to Tachi signet), but the real-app test on 16 Dec 2026 proved Xverse cannot read the Tachi chain: it expects an Esplora-style API at the custom BTC URL and Tachi serves none (daemon 404s every Esplora path), so the wallet payment cannot complete today. Pay instantly and manual vault-address payment are the working routes; Xverse is the only connected wallet offered, since UniSat cannot be switched to Tachi signet; keys never leave the wallet; no mnemonic handling. Customer-side only — merchants receive to a Tachi vault key (recommended) or the demo vault; merchant Xverse connect was removed 15 Dec 2026 (receive-only, no payout signing) |
| **Live Mode (demo split)** | ✅ Live | `SATSLOOM_DEMO_MODE=false` + `NODE_ENV=production`: real invoices (`simulation: false`), simulation-only routes 503; see `apps/api/src/live-mode.test.ts` |
| **API Deployment (Render + Neon)** | ✅ Live | Render free web service, state in Neon Postgres; `GET https://satsloom.vercel.app/api/health` 200, live mode, verified 15 Dec 2026 |
| **BOLT11 Codec** | ✅ Live | Spec vectors reproduced byte-for-byte in `packages/bolt11/src/index.test.ts` |
| **Signet Lightning Invoices** | Implemented — needs a node | `POST /api/live/invoices` → `lntbs…` when `SATSLOOM_RAIL=lnd` is configured; the deployed API runs the fixture rail |
| **Payment Detection & Proof** | ✅ Live | `verifyPayment()`: `sha256(preimage) == paymentHash` |
| **Live Checkout UI** | Implemented — needs a node | `LiveSignetCheckout.tsx` with QR & live settlement when the Lightning rail is configured |
| **Live L402 Paywall** | Implemented — needs a node | HTTP 402 → BOLT11 → Preimage proof → 200 OK when the Lightning rail is configured |
| **Lightning Payouts** | Implemented — needs a node | `POST /api/live/payouts` via LND REST when the rail is configured |
| **Tachi Vault Funding** | ✅ Live on signet | Deposit tx confirmed on Bitcoin; matching ledger VTXO (`docs/signet-support-plan.md`) |
| **Tachi Ledger Transfer** | ✅ Live | Owner-signed TxTransfer to the recipient x-only key; no quorum needed for ledger transfers (Tachi team, 30 Nov 2026). Quorum cosign applies only to moving vault BTC back on-chain |
| **Route Scoring** | Hybrid | Scored from active rail liquidity; single route |
| **Simulated Lifecycle** | Demo-gated | Simulation-only routes 503 in production; available in demo mode |
| **Production Persistence** | ✅ Live | JSON documents mirrored into Neon Postgres (`satsloom_documents`), reloaded on boot; optional AES-256-GCM encryption of vault mnemonics via `SATSLOOM_VAULT_KEY` |
| **Multi-tenant Auth / KMS** | Future Roadmap | Planned for production scale (see `docs/live-product-plan.md`) |

## Local Run

```sh
npm ci
npm test              # unit suite, hermetic (fixture rail pinned)
npm run test:e2e      # Playwright browser suite (landing, checkout, console, POS Paid flip, CSV export, entry, Xverse mobile)
npm run audit:liveness # Capability verification audit
npm run dev           # API on :3001, Web on :5174 (builds the API bundle first)
```

To run against a live Signet node:
```sh
# On Linux/macOS
bash scripts/start-live-api.sh

# On Windows PowerShell
.\scripts\start-live-api.ps1
```

The Tachi spike (`npm run spike:tachi`) defaults to signet and generates a disposable seed. See `.env.example` for how the signet and regtest funding paths differ. Do not enable mutating spike options on a network with funds.

