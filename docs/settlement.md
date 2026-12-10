# Settlement notes

These are the engineering notes that used to sit in the README. The product summary is there. This file is the record of how the rails behave, including outputs that can no longer be spent.

## Instant settlement

`POST /api/tachi/invoices/:id/pay-instant` pays from the demo customer vault with an owner-signed Tachi transfer to the merchant's x-only key. The API waits for the commit and marks the invoice paid, with the transfer hash, the merchant VTXO id, and the epoch. There is no Bitcoin confirmation on that leg and no quorum cosign.

The merchant VTXO is owned by the merchant's own key, so the merchant can re-spend it with their own signature. Ledger transfers need no quorum. The Tachi team confirmed that on 2026-11-30. The quorum cosign (`cosignRefund`) is only for moving vault BTC back on-chain. The change VTXO is owned by the customer vault's own x-only key, so it becomes the next payment's input. One top-up funds payments until its balance runs out.

The customer vault is topped up with `POST /api/tachi/customer-vault/top-up`: an L1 signet deposit, then register. The completed fund run that this project recorded was one 50,000-sat deposit.

## Pay-to-vault

`POST /api/tachi/invoices/:id/pay-vault` watches the merchant vault address. A deposit settles the invoice only when its amount equals the invoice amount exactly and its txid has not already been settled. The API registers it as a VTXO (`TxVaultOpen`) and marks the invoice paid. The deposit is on mempool.space. The registration is on `https://signet.tachibtcscan.com`.

An off-amount deposit is not credited. The invoice stays Processing, then Invalid once it expires. A full payment that commits after the 15-minute expiry is still Settled and flagged `late`. Starting a pay-to-vault watch extends that invoice's expiry out to the watch deadline so a payment already on the way is not expired underneath itself. The default watch gives up after 90 minutes (`SATSLOOM_TACHI_PAY_VAULT_DEADLINE_MS`).

The merchant vault is one persistent vault, `POST /api/tachi/merchant-vault`, from the live quorum. See [Custody in the README](../README.md#custody-and-security) for where the mnemonic is stored.

## Outputs the old transfer stranded

An earlier build paid vault P2TR addresses instead of x-only keys. Those transfers minted VTXOs owned by the vault address's Taproot output key, a key nobody holds. The transfer now refuses that shape.

Stranded, and unrecoverable, signet only:

- Merchant payments `db85b1ba…`, `3a93bf82…`, `79077e02…`
- Customer change `c96b9564…`, `08d043c3…`, `ac3ee133…`
- DrawBound draws `d9a74543…` + `fae093ac…`, `c3dea8f2…` + `ef27747f…`

That set was 126,968 sats. Pay-to-vault deposit VTXOs `8195ec8c…` and `e59390d7…` are not stranded. They are owned by the merchant vault's user key.

## What health reports

`GET /api/health` is the source of truth for which rail can settle a payment on that process.

| `paymentExecution` | When |
|---|---|
| `lightning-rail` | `SATSLOOM_RAIL=lnd` and the node config resolved |
| `tachi-signet` | Tachi is enabled (`SATSLOOM_TACHI_FUND_ENABLED=true`) and the Lightning rail is not LND |
| `simulated-only` | Neither. This is what a default `npm run dev` reports. |

A local check on this tree, with the flag unset, returned `paymentExecution: "simulated-only"` and `storage: "json"`.

The public site at the time of the earlier deploy notes had no LND node, so its live settlement was the Tachi rows. Confirm the current process with `/api/health` rather than assuming that is still the host in front.

## Rails

| Capability | Status | How it is verified |
|---|---|---|
| Instant settlement on signet | Live when Tachi is enabled and the customer vault is funded | `POST /api/tachi/invoices/:id/pay-instant` commits a transfer on the ledger. Merchant VTXO and epoch are on `signet.tachibtcscan.com`. |
| Pay-to-vault on signet | Live when Tachi is enabled and a merchant vault exists | `POST /api/tachi/invoices/:id/pay-vault`. Deposit on mempool.space, registration on the Tachi explorer. |
| Customer vault top-up | Live when Tachi is enabled | `POST /api/tachi/customer-vault/top-up` |
| Merchant Tachi vault | Live when Tachi is enabled | `POST /api/tachi/merchant-vault` |
| BOLT11 invoice | Live when LND is configured | `POST /api/live/invoices` returns `lntbs…` |
| Lightning payment credited | Live when a second node pays that invoice | Credited only with a valid preimage |
| Preimage proof | Implemented | `sha256(preimage) == paymentHash`. A `paid` state without a matching preimage fails closed. |
| L402 paywall | Live when LND is configured | `402`, then pay, then `200` with `proof: preimage-sha256` |
| LND REST backend | Implemented | `SATSLOOM_RAIL=lnd` |
| Fixture backend | Implemented | `SATSLOOM_RAIL=fixture`. This is the default, and what CI pins. |
| Route scoring | Partial | Scored from the rail's node view. One route. No multi-path. |
| Instant refund | When the merchant VTXO covers the amount and the daemon fee | `POST /api/invoices/:id/refund` spends the payment VTXO back to the customer x-only key. Otherwise the invoice stays Settled. |
| Pay-to-vault refund | Not executed | The customer's wallet key is not on this server, and the deposit output index is not recorded. The response says so, with `executed: false`. |
| Payout to an x-only key | When an instant-payment outpoint on this server covers the amount and the fee | `POST /api/merchant/payouts` |
| Payout to a Bitcoin address | Recorded, not sent | `executed: false`. Nothing is broadcast. |
| Simulated payout ledger | Simulation | `POST /api/payouts` is the old demo ledger. Tachi settlements are not written to it. |

Tachi payments end at `SETTLED` and count in `GET /api/overview`. Webhook bodies use the event's own `simulation` flag (`false` for a real Tachi settlement) and the name `invoice.settled`.

## Lightning on a local node

`scripts/start-live-api.sh` is the boot script for a signet LND node. It was not run in the README rewrite. What it does:

- `SATSLOOM_RAIL=lnd`
- `LND_REST_URL` defaults to `https://127.0.0.1:8080`
- `SATSLOOM_LIGHTNING_NETWORK=signet`
- `LND_ALLOW_INSECURE_HTTP` defaults to `true` in the script
- Loads the admin macaroon as hex from `LND_DIR` (default `/home/ubuntu/signet-node/lnd-data`) when `LND_MACAROON_HEX` is unset
- Starts the API with `npx tsx apps/api/src/server.ts`, not the Docker bundle

`scripts/start-live-api.ps1` is the Windows counterpart. `node scripts/live-signet-proof.mts` issues an invoice, pays it from a second node, and checks the preimage against the payment hash. Both expect a node that this repo does not ship.

Manual configuration:

| Variable | Meaning |
|---|---|
| `SATSLOOM_RAIL` | `lnd` for a real node, `fixture` for CI and the default local API |
| `LND_REST_URL` / `LND_MACAROON_HEX` / `LND_CA_CERT_PATH` | Node endpoint, admin macaroon (hex), TLS CA |
| `LND_ALLOW_INSECURE_HTTP` | Plain HTTP to a node. The shell script defaults this to `true`. |
| `SATSLOOM_LIGHTNING_NETWORK` | `signet`, `regtest`, or `mainnet` |

A strictly configured but broken node takes the live Lightning routes offline with a 503 and the reason, instead of falling back to the fixture.

## Wallet connect

Checkout can pay a pay-to-vault invoice from the visitor's signet wallet. It offers Xverse (sats-connect) and UniSat. If neither is installed it shows install links, and the address plus amount stay as the fallback. The wallet signs the deposit. Keys do not leave the wallet. The site does not ask for a mnemonic. Only `tb1…` payment addresses are accepted, so a mainnet wallet fails instead of sending real funds.

The instant path still pays from the demo customer vault on the server.

## Demo mode and live mode

Every JSON envelope names `demo` and, on mutations, `simulation`.

**Live mode** (`SATSLOOM_DEMO_MODE=false` and `NODE_ENV=production`): creating an invoice and opening a checkout session work and are labelled `simulation: false`. Simulation-only routes (simulate-payment, simulated settle, refund, and payouts, route selection, x402 demo receipts) answer 503, including for the admin token. Operator mutations need `SATSLOOM_ADMIN_TOKEN`. The two public writes are `POST /api/invoices` and `POST /api/checkout/session`, plus the pay-button and payment-link creates. They move no money on their own and are rate-limited.

**Demo mode** (`SATSLOOM_DEMO_MODE=true`, or any non-production run that does not set the flag to `false`): the simulated lifecycle endpoints work next to the live ones. `npm run dev` is demo mode.

x402 is a live L402 challenge when a node is configured. The HMAC demo receipt is the fallback when one is not, and that fallback is unavailable in live mode. The demo receipt is not a Bitcoin payment proof.

## Webhooks and auth

Registration requires HTTPS, an exact origin in `SATSLOOM_WEBHOOK_ALLOWED_ORIGINS`, and `SATSLOOM_WEBHOOK_SECRET`. IP literals and local names are rejected. At delivery the hostname is resolved and pinned to public IPv4, and redirects are not followed. The receiver checks `x-satsloom-signature` as HMAC-SHA256 over the raw body. Delivery is best-effort. `POST /api/webhooks/:id/redeliver` sends one delivery again, with a new id and timestamp.

`GET /api/invoices` returns the current mode (test or live), newest first. `?books=all` shows both. `status` filters on the merchant status. `q` searches order id, description, email, and id.

The checkout token cannot list invoices, refund, or create vaults. Details and the signature snippet are in [api.md](api.md).
