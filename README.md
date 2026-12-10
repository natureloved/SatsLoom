# SatsLoom

Merchant checkout for Bitcoin, settled through a Tachi signet vault.

[Live demo](https://satsloom.vercel.app/) · Demo video not published yet · [API](docs/api.md) · [Deploy](docs/deploy.md) · [E-commerce](docs/ecommerce-integration.md)

![SatsLoom landing page: instant Bitcoin payments for a store, with a woven mark](docs/images/landing.png)

SatsLoom is a checkout for a shop that wants to take Bitcoin. The merchant issues an invoice, a payment link, or a till charge. The customer pays on a hosted page. An instant payment is an owner-signed Tachi transfer (`transferToXOnlyKey`) to the merchant's x-only key, committed on the Tachi ledger with no Bitcoin confirmation on that leg. The customer can also pay the vault address from a signet wallet. Coins are Bitcoin signet and have no monetary value.

The landing page says the merchant keeps the keys. That is the model a separate change is moving to. On this branch the server still generates the vault and stores the mnemonic. See [Custody and security](#custody-and-security).

The screenshots are this branch. [satsloom.vercel.app](https://satsloom.vercel.app/) still serves the previous interface until that project is rebuilt from this code.

## Why SatsLoom

A merchant payment app usually means running a Bitcoin node, and a Lightning node if the payment should finish without a confirmation wait. That is the right shape for a shop taking real bitcoin, and it is what BTCPay Server is built for. It is a lot of machinery for a hackathon entry whose settlement path is a Tachi vault.

Tachi holds the coins in a vault and can transfer a VTXO to an x-only key with the owner's signature. SatsLoom uses that for the payment leg: the demo customer vault pays the merchant's key, the API waits for the ledger commit, and the invoice is marked paid. The received VTXO is owned by the merchant's key, so a later spend can be signed with that key. Quorum cosign is for moving vault bitcoin back on-chain, not for this transfer.

| | SatsLoom | BTCPay Server |
|---|---|---|
| Job | Checkout, invoices, and a till for one store | Self-hosted Bitcoin payment processor |
| Coins | Bitcoin signet. The coins have no value. | Bitcoin mainnet for a real shop. Test networks exist. |
| How a payment finishes | A Tachi transfer to the merchant's x-only key, with no Bitcoin confirmation on that leg. Or an exact signet deposit to the vault address, which waits until that deposit is registered. | On-chain payments finish after the confirmations the store sets. Lightning finishes when the invoice is paid, if the node has a route. |
| What you run | This API and the web app. Tachi's signet daemon is remote. Lightning is optional and needs your own LND node. | A Bitcoin node, and a Lightning node if you take Lightning. Docker is the usual install. |
| Keys | This branch creates the merchant vault on the server and stores the mnemonic. A separate change leaves the key with the merchant. | The merchant's node holds the keys. |
| Price | Sats, US dollars, or Nigerian naira. The rate is locked on the invoice. | Fiat invoices from exchange-rate providers, priced when the invoice is created. |
| Store tools | Dashboard, invoices, hosted checkout, payment links, point of sale, API keys, test mode, signed webhooks with manual redelivery | Invoices, payment requests, point of sale, apps, the Greenfield API, webhooks, and a large plugin list |
| Shop plugins | [`pay.js`](apps/web/public/pay.js) and a [WooCommerce gateway](plugins/woocommerce/satsloom-gateway). The gateway has not been installed on a live WordPress site. | WooCommerce, Shopify, and others, used by live shops |
| Stores | One demo merchant | Many stores on one server |

## Features

- **Dashboard.** Paid and waiting totals, and the latest invoices. Statuses are New, Processing, Settled, Expired, Refunded, and Invalid. The screen says Paid, Waiting for payment, Expired, Refunded, or Could not complete.
- **Invoices.** Create one in sats, USD, or NGN. The response includes a checkout link and a token for that invoice only. An unpaid invoice expires after 15 minutes. A deposit that is not the exact amount is not credited.
- **Checkout.** Store name, fiat amount when there is one, sats, a QR code, and a countdown. The customer pays from Xverse or UniSat, or with the instant Tachi path. A paid invoice shows a receipt and can send the customer back to `redirectUrl`.
- **Payment links.** A fixed price, or an amount the customer types. Opening `#pay/<id>` creates the invoice. A fixed link ignores any amount the client sends.
- **Point of sale.** `#pos` is a keypad. Charge creates an invoice and shows the checkout QR on the till.
- **USD and NGN.** Converted once, from CoinGecko, then mempool.space. The rate stays on the invoice. If both feeds fail, the invoice locks a labelled stand-in (100,000 USD or 150,000,000 NGN per BTC) and the checkout says so.
- **Payouts.** Available means VTXOs the merchant key can spend. Waiting means unpaid invoices. Locked means outputs on the vault address, which this service does not withdraw. A 64-character public key is sent with `transferToXOnlyKey` when an instant-payment outpoint on this server covers the amount and the daemon fee. A Bitcoin address is saved as not sent. Nothing is broadcast.
- **API keys and test mode.** The secret is shown once. `sl_test_` keys work only while test mode is on. `sl_live_` keys work only while it is off. Test checkout offers **Mark as paid (test)** and does not start a Tachi payment.
- **Webhooks.** `invoice.created`, `invoice.settled`, `invoice.refunded`. The signature is `x-satsloom-signature: sha256=` HMAC-SHA256 of the raw body. Deliveries are listed and can be sent again.
- **pay.js.** A Pay with SatsLoom button. The sample page is [`/example-store.html`](apps/web/public/example-store.html).
- **WooCommerce.** [`plugins/woocommerce/satsloom-gateway`](plugins/woocommerce/satsloom-gateway) creates the invoice and marks the order paid from a signed `invoice.settled`. Test payments are ignored unless the gateway's test mode is on.

## How a payment works

The merchant creates an invoice. Fiat is converted once and stored. The customer opens `#checkout/<invoiceId>/<checkoutToken>`.

In test mode, **Mark as paid (test)** settles the invoice in the app and no bitcoin moves.

Otherwise the customer has two paths. **Pay from my wallet** starts a pay-to-vault watch: the customer sends the exact amount to the merchant vault address, the API registers the deposit as a VTXO, and the invoice is marked paid. **Pay instantly with Tachi** spends the demo customer vault on this server. The transfer pays the merchant's x-only key, the API waits for the commit, and the invoice is marked paid. A configured webhook then receives `invoice.settled`.

```mermaid
sequenceDiagram
  participant Merchant
  participant API as SatsLoom API
  participant Customer
  participant Tachi
  Merchant->>API: Create invoice (sats, USD, or NGN)
  API->>API: Lock the Bitcoin rate
  API-->>Customer: Checkout link
  alt Wallet
    Customer->>Tachi: Exact signet deposit to the vault address
    API->>Tachi: Register the deposit as a VTXO
  else Instant
    API->>Tachi: transferToXOnlyKey from the demo customer vault
    Tachi-->>API: Ledger commit
  end
  API-->>Merchant: invoice.settled
```

Longer notes on the transfer, the stranded outputs from the old address-based payments, Lightning, and demo mode are in [docs/settlement.md](docs/settlement.md).

## The store

![Merchant dashboard for Corner café, with one paid invoice and two waiting](docs/images/dashboard.png)

![Phone checkout for a 1,500 naira drip coffee, rate locked, waiting for payment](docs/images/checkout-phone.png)

![Phone checkout after the invoice is paid](docs/images/checkout-settled.png)

![Point of sale keypad at 1,500 naira](docs/images/pos.png)

## Quickstart

Node.js 22.6 or newer (`apps/api` sets `"node": ">=22.6.0"`) and npm. These commands were run on Node.js 22.23.5.

```sh
npm ci
npm test
npm run typecheck
npm run build
npm run bundle --workspace @satsloom/api
npm run dev
```

`npm run dev` serves the API at <http://127.0.0.1:3001> and the web app at <http://127.0.0.1:5174>. The API process runs `apps/api/dist/server.mjs`, so the bundle step comes first. Leave `VITE_API_BASE_URL` empty. The Vite dev server proxies `/api` to the API port.

After the API is listening, in another terminal:

```sh
npm run smoke:api
```

That checks `GET /api/health`. A default local run is demo mode: `paymentExecution` is `simulated-only`, and the JSON file is the store. Set `SATSLOOM_TACHI_FUND_ENABLED=true` before starting the API to enable the Tachi routes. With that flag, and without `SATSLOOM_RAIL=lnd`, health reports `paymentExecution: "tachi-signet"`.

`SATSLOOM_STORE_NAME` is the name on checkout. It defaults to `SatsLoom`.

## Deploy

The web app is a static Vite build on Vercel. The API stays a process, because pay-to-vault watchers have to keep running. [render.yaml](render.yaml) is a Render blueprint for that service (`Dockerfile.api`, free plan, health check `/api/health`). State lives in Postgres (Neon or Supabase). UptimeRobot pings `GET /api/health` so the free instance does not stay asleep. That path is public and does not query the database.

`fly.toml` is still in the repo for a host with a volume. It is not the path in [docs/deploy.md](docs/deploy.md).

On the Vercel project, set:

`VITE_API_BASE_URL` = `https://<your-api-host>`

No `/api` suffix and no trailing slash. Vite reads it at build time, so redeploy the web project after saving it. The API's `WEB_ORIGIN` must be the Vercel origin, for example `https://satsloom.vercel.app`.

Step by step, including Postgres and the uptime ping: [docs/deploy.md](docs/deploy.md).

### Environment

| Variable | Where | Meaning |
|---|---|---|
| `SATSLOOM_ADMIN_TOKEN` | API | Operator bearer token. The customer checkout does not use it. |
| `SATSLOOM_PROOF_SECRET` | API | Signs demo x402 receipts. |
| `SATSLOOM_DEMO_MODE` | API | `false` in production. Simulation routes then answer 503. |
| `SATSLOOM_TACHI_FUND_ENABLED` | API | `true` to enable instant pay, pay-to-vault, and the merchant vault. |
| `DATABASE_URL` | API | Pooled Neon or Supabase URL. Unset locally. The database holds vault files, including mnemonics. |
| `SATSLOOM_DATA_FILE` | API | JSON store path. On Render this is a cache hydrated from Postgres. |
| `SATSLOOM_DATA_DIR` | API | Optional directory for that store and the vault files. |
| `SATSLOOM_STORE_NAME` | API | Name on checkout and in the console. |
| `WEB_ORIGIN` | API | Browser origin allowed to call the API. |
| `SATSLOOM_WEBHOOK_ALLOWED_ORIGINS` | API | Comma-separated https origins. Required, with the secret, before a webhook is accepted. |
| `SATSLOOM_WEBHOOK_SECRET` | API | HMAC secret for webhook bodies. |
| `TACHI_NETWORK` | API | `signet` for the public daemon. |
| `VITE_API_BASE_URL` | Web build | API origin. Empty uses same-origin `/api`. |

Other names are in [.env.example](.env.example). Never commit token values, webhook secrets, or vault mnemonics.

## API and integrations

- [docs/api.md](docs/api.md) — invoices, keys, payouts, webhooks, and the signature check.
- [docs/ecommerce-integration.md](docs/ecommerce-integration.md) — `pay.js`, WooCommerce, and the Node client.
- [apps/web/public/pay.js](apps/web/public/pay.js) — the button. The web app serves it at `/pay.js`.
- [plugins/woocommerce/satsloom-gateway](plugins/woocommerce/satsloom-gateway) — copy into `wp-content/plugins` and activate.
- [packages/ecommerce](packages/ecommerce) — `SatsLoomMerchantClient`. Fulfillment still belongs to the webhook.

An order is paid when a signed `invoice.settled` arrives, not when the browser returns.

## Custody and security

Creating the merchant vault (`POST /api/tachi/merchant-vault`) generates a mnemonic on the server, derives the signet vault, and writes the mnemonic to a mode-600 file (`tachi-merchant-vault.json`). With `DATABASE_URL` set, that file is mirrored into Postgres with the other data files. The API never returns the mnemonic. The demo customer vault used for instant pay is stored the same way. Both are signet-only.

A separate change, not on this branch, makes the merchant vault non-custodial: the merchant holds the key, and the server stores only the public key. Until that lands, treat the database and the vault file as secrets.

Pay-to-vault from Xverse or UniSat is signed in the wallet. The site does not ask for a seed or a private key, and it accepts only a signet (`tb1…`) payment address. Instant pay cannot use a visitor's own Tachi vault, because that would require their mnemonic.

The checkout token (`Authorization: Checkout <token>`) pays that one invoice. It cannot list invoices, refund, or create vaults. In production, operator routes need `SATSLOOM_ADMIN_TOKEN`. Creating an invoice and opening a checkout session stay open so the browser can start a payment, and they are rate-limited. Webhooks require an exact HTTPS origin on the allow-list and `SATSLOOM_WEBHOOK_SECRET`. Delivery pins the host to public IPv4 and does not follow redirects. When Lightning is configured, a payment is credited only if `sha256(preimage)` equals the payment hash.

## Limitations

- Payments are Bitcoin signet. Nothing here moves mainnet funds.
- The server holds the merchant and demo-customer mnemonics. See custody above.
- The WooCommerce plugin has not been installed on a live WordPress site. The signature check and the invoice calls it makes are covered by tests in this repo.
- A payout to a Bitcoin address is recorded as not sent. On-chain withdrawal needs a quorum signature this service does not perform.
- An instant refund spends the payment VTXO back to the customer key. The daemon fee comes out of that output, so a VTXO that holds only the invoice amount cannot pay the fee. The API returns the error and leaves the invoice Settled. Pay-to-vault refunds are not executed here.
- Pay-to-vault credits a deposit only when the amount matches the invoice exactly and the txid has not already been used.
- There is one demo merchant, not a multi-store host. Test mode is a switch on that store, not a second database.
- Webhook delivery is best-effort. Sending a delivery again is a manual call. The URL has to be HTTPS and listed in `SATSLOOM_WEBHOOK_ALLOWED_ORIGINS`.
- Lightning invoices, the L402 paywall, and Lightning payouts run when `SATSLOOM_RAIL=lnd` points at a node. A default local run uses the fixture rail. `GET /api/health` reports which one is active.
- The route scorer picks a single route. It does not split a payment.
- On Render's free plan the API process sleeps without traffic. The first request after sleep waits while the process boots and reloads Postgres. The uptime ping is there to cut that down. Details are in [docs/deploy.md](docs/deploy.md).

## Hackathon

SatsLoom is an entry for Tachi's OP_FREEDOM hackathon, Bounty #11, Merchant Payments. The table above is the comparison with BTCPay Server: the same job of charging a customer, with settlement through Tachi signet vaults instead of a merchant-run Bitcoin and Lightning node.

## License

[MIT](LICENSE). Copyright (c) 2026 natureloved.

## Layout

```text
apps/web/                         React/Vite store, checkout, and pay.js
apps/api/                         Fastify API
packages/domain/                  Invoice lifecycle
packages/rails/                   Lightning rail, LND and fixture backends
packages/bolt11/                  BOLT11 codec
packages/tachi-adapter/           Tachi SDK adapter
packages/ecommerce/               Merchant client
packages/router/                  Single-route scoring
plugins/woocommerce/satsloom-gateway
docs/api.md                       HTTP API
docs/deploy.md                    Vercel, Render, Postgres, uptime ping
docs/settlement.md                Transfer, Lightning, demo mode, old outputs
docs/ecommerce-integration.md     pay.js, WooCommerce, Node client
```
