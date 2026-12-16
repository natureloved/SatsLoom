# API

The merchant console and the pay button use the same routes. Amounts in sats are integer strings. USD and NGN amounts are decimal strings with up to two places (`10.00`).

Every JSON body is an envelope: `requestId`, `demo`, `data`, and usually `simulation`. A Tachi settlement has `simulation: false`. A test-mode payment has `simulation: true` and `sandbox: true`.

## Authentication

Merchants register with email + password; each account owns exactly one
store, and every merchant route is scoped to the caller's store.
Resolution order per request: session bearer, then store API key, then
the operator token. A presented but invalid bearer is refused, never
downgraded. See `docs/accounts-migration.md` for the legacy store and
rollback.

| Caller | Header | Can do |
|---|---|---|
| Merchant session | `Authorization: Bearer <sessionToken>` | Their own store: invoices, links, keys, settings, vault, payouts, webhooks, refunds, export, overview |
| Store key | `Authorization: Bearer sl_live_…` or `sl_test_…` | Only the permissions on that key, only its store |
| Operator | `Authorization: Bearer <SATSLOOM_ADMIN_TOKEN>` | Admin of the legacy/demo store; operator-only routes (fund flow, customer-vault top-up, live liquidity) |
| Checkout | `Authorization: Checkout <token>` | Pay that one invoice, or mark a test invoice paid |
| Browser on the store | none, in demo mode | The legacy console, while `SATSLOOM_DEMO_MODE` is on |

Account routes (responses use the usual envelope; shapes below are `data`):

- `POST /api/auth/register` `{email, password, storeName}` → `201 {account:{id,email}, store:{id,name}, sessionToken, expiresAt}`. Passwords need 10+ characters. A duplicate email answers a generic 409 that does not say the email is taken.
- `POST /api/auth/login` `{email, password}` → `200`, same shape. Unknown email and wrong password fail identically.
- `POST /api/auth/logout` (session) → `204`, revokes the session.
- `GET /api/auth/me` (session) → `{account:{id,email}, store:{id,name}}`.
- `POST /api/auth/change-password` `{currentPassword, newPassword}` (session) → revokes every other session.
- `PATCH /api/auth/store` `{name}` (session) → `{store:{id,name}}`.

Sessions last 30 days; only their sha256 is stored. Auth attempts are
rate-limited per IP + email (10 per 15 minutes, then 429). Errors are
`{error}` in the envelope.

Invoice creation, POS charging, and checkout sessions need a session or
a store key in production. Customer checkout, pay-instant, pay-to-vault,
the Xverse hand-off, and payment-link pages need no account.

Create a key with `POST /api/keys` (`label`, `scopes`) while signed in.
The response includes `secret` once. Later reads return `prefix` only.
`POST /api/keys/:id/revoke` stops the key. A test key works only while
that store's Settings → Test mode is on, and a live key only while it
is off. Keys cannot reach settings, key management, webhook endpoint
management, account, or operator routes.

Permissions:

| Scope | Routes |
|---|---|
| `invoices:write` | `POST /api/invoices`, `POST /api/checkout/session`, `POST /api/pay/button`, `POST /api/invoices/:id/test-pay` |
| `invoices:read` | `GET /api/invoices`, `GET /api/invoices/export.csv` |
| `links:write` | `GET/POST /api/payment-links`, `POST /api/payment-links/:id/disable` |
| `payouts:read` | `GET /api/merchant/balance`, `GET /api/merchant/payouts` |
| `payouts:write` | `POST /api/merchant/payouts`, `POST /api/merchant/payouts/:id/submit`, `POST /api/merchant/payouts/:id/cancel` |
| `webhooks:manage` | `GET /api/webhooks`, `POST /api/webhooks/:id/redeliver` |

`POST /api/pay/button` is the cross-origin route for `pay.js` and
requires a store key. The response allows the browser’s `Origin`. Other
routes stay on `WEB_ORIGIN`.

## Invoices

`POST /api/invoices`

```json
{ "amountSats": "2100", "memo": "Drip coffee", "orderId": "1042", "redirectUrl": "https://shop.example/thanks" }
```

```json
{ "currency": "NGN", "amount": "1500.00", "memo": "Drip coffee" }
```

`currency` is `sats` (default), `USD`, or `NGN`. Fiat is converted at creation. `pricing` on the invoice is that rate: `btcPrice`, `source`, `fallback`, `amountSats`, `lockedAt`. It does not change later. `fallback: true` means the live feed did not answer and the rate is either the last saved price or the stand-in (100,000 USD and 150,000,000 NGN per BTC).

The response includes `checkoutUrl` (`/#checkout/<id>/<token>`) and `checkoutToken`.

`GET /api/invoices` lists the current mode (test or live), newest first. `?books=all` shows both. `status` is `New`, `Processing`, `Settled`, `Expired`, `Refunded`, or `Invalid`. `q` searches order id, description, and email.

`POST /api/invoices/:id/test-pay` settles a test-mode invoice without moving bitcoin. A live invoice returns 409.

`POST /api/pay/links/:id` creates an invoice from a payment link. A fixed link ignores the amount in the body. An open link requires `amount`.

## Merchant key

`POST /api/tachi/merchant-vault/connect` with `{ "xOnlyKey": "<64 hex chars>" }` stores that public key and the P2TR address derived from it. The body must not include a mnemonic. The response `custody` is `merchant` and `custodyLabel` is `You hold your keys`.

`POST /api/tachi/merchant-vault` still creates the demo vault. `custody` is `server` and `custodyLabel` is `Demo vault (SatsLoom holds keys, signet only)`. That is the only vault whose mnemonic this API stores, and only on signet. Pay-to-vault (`POST /api/tachi/invoices/:id/pay-vault`) runs on either custody. On a merchant-held key the deposit address derives from the public key and the live quorum, the watcher pauses at `awaiting-merchant-signature`, and the merchant registers by signing in the console (`GET /api/merchant/deposit-registrations`, `POST .../:paymentId/prepare`, `POST .../:paymentId/submit`). Refunds mirror this: own-key refunds prepare (`POST /api/invoices/:id/refund` → `awaiting-signature`) and submit signed hex (`.../refund/submit`); pay-to-vault refunds require the customer's x-only key in `destinationXOnly`.

Instant pay (`POST /api/tachi/invoices/:id/pay-instant`) pays whichever key is active. A merchant-held key does not need a signer on the server.

## Payouts

`GET /api/merchant/balance` returns `availableSats` (VTXOs the merchant key can spend), `pendingSats` (unpaid invoices), and `lockedSats` (vault-address outputs this service does not withdraw).

`POST /api/merchant/payouts` with `{ "amountSats": "1000", "destination": "<64 hex chars>" }` spends an instant-payment outpoint. The daemon fee comes out of that output, so the whole output cannot be withdrawn.

When the merchant holds the key, the response status is `awaiting-signature` and `prepared` is the unsigned Tachi transfer. `POST /api/merchant/payouts/:id/submit` with `{ "signedTxHex": "<hex>" }` broadcasts that signature. Status becomes `sent` or the error is returned and nothing is marked sent. The selected VTXO input is reserved before preparation begins, so concurrent withdrawals cannot prepare against the same input; the reservation is persisted, holds for 30 minutes while awaiting a signature, and is released on cancel (`POST /api/merchant/payouts/:id/cancel`), on preparation failure, or on expiry (status `expired`). The demo vault still signs on the server, because this process holds that key.

A `tb1…` address, or a mainnet address, is stored as `not-sent` with `executed: false`. Nothing is broadcast. A Tachi balance is not a Bitcoin output. The SDK can unilaterally exit a vault deposit after 1,008 blocks, and that spends the deposit, not this balance. This route does not broadcast that exit.

`POST /api/payouts` is the old simulated routing ledger. It is not a vault withdrawal.

## Webhooks

Merchants manage webhook **endpoints** themselves — no server configuration. In the console: **API keys → Webhooks**. Over the API (signed-in session or operator token; store API keys cannot manage endpoints):

| Route | What it does |
|---|---|
| `GET /api/webhook-endpoints` | List this store's endpoints (never the secret; only its prefix) |
| `POST /api/webhook-endpoints` `{ "url": "https://shop.example/hooks/satsloom", "description": "Shop backend" }` | Create (max 20 per store). The response includes the signing `secret` **once** |
| `PATCH /api/webhook-endpoints/:id` `{ "url"?, "description"?, "enabled"? }` | Edit / disable / enable |
| `DELETE /api/webhook-endpoints/:id` | Delete |
| `POST /api/webhook-endpoints/:id/rotate-secret` | New signing secret, shown once; the old one stops working immediately |
| `POST /api/webhook-endpoints/:id/test` | Send a signed `webhook.test` delivery now; returns the delivery row |

Endpoints are store-scoped: another store's endpoint id answers 404. A store API key with `webhooks:manage` can read the delivery log and redeliver (below), but endpoint creation/rotation/test is console-only, like API keys and settings — a leaked key must not redirect future events or mint signing secrets.

Endpoint addresses must be public `https://` domain names: no IP literals, `localhost`, `.local`/`.internal` names, credentials, query strings, or fragments. (Local development only: `SATSLOOM_WEBHOOK_ALLOW_HTTP_LOCALHOST=true` additionally allows plain HTTP to localhost so a receiver can run on your machine. Never enable it in production.) At delivery time the hostname is re-resolved and **every** answer must be a public address — private, loopback, link-local (including the cloud metadata address), and reserved ranges are refused for IPv4 and IPv6 — then the connection is pinned to a validated address, redirects are never followed (answer 2xx at the configured address), and each attempt times out after 5 seconds with the response read capped at 64 KiB.

Every enabled endpoint receives every invoice event for its store. The body is JSON. Headers:

| Header | Value |
|---|---|
| `x-satsloom-event` | Event name |
| `x-satsloom-delivery` | Delivery id (stable across retries) |
| `x-satsloom-endpoint` | Endpoint id (endpoint deliveries only) |
| `x-satsloom-signature` | `sha256=` plus HMAC-SHA256 of the raw body, keyed with that endpoint's signing secret |

Events a merchant should handle: `invoice.created`, `invoice.settled`, `invoice.refunded`, plus `webhook.test` for test deliveries. Mark an order paid only on `invoice.settled`. In live mode that event has `"simulation": false`. A test-mode payment has `"simulation": true` and `"sandbox": true`.

Verify the signature over the raw bytes before parsing, compare in constant time, reject stale `timestamp`s, and deduplicate on `eventId`:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function signedBySatsLoom(secret, rawBody, header) {
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`);
  const actual = Buffer.from(String(header ?? "").trim());
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
```

Deliveries go through a durable outbox: each one is persisted before the first attempt, retried with backoff (8 attempts over roughly an hour) when the receiver is down or answers non-2xx, deduplicated by event id + endpoint, and resumed after an API restart. After the attempt budget the delivery dead-letters and stays visible in the log with `deliveryState: "dead"`. Disabling or deleting an endpoint dead-letters its queued deliveries immediately, with the reason in the log.

`GET /api/webhooks` is the recent delivery log, including `endpointId`, `attempts`, `deliveryState` (`pending`, `delivered`, or `dead`), `error`, and `nextAttemptAt`. The stored URL is the origin only. `POST /api/webhooks/:id/redeliver` sends that delivery again as a new event, with a new id and timestamp, to the same endpoint (which must still exist and be enabled).

Signing secrets are stored AES-256-GCM-encrypted when key material is configured — `SATSLOOM_WEBHOOK_ENCRYPTION_KEY` preferred, else `SATSLOOM_VAULT_KEY`, `SATSLOOM_ADMIN_TOKEN`, or `SATSLOOM_PROOF_SECRET`. Rotating that environment value makes existing endpoint secrets undecryptable (deliveries fail visibly); rotate each endpoint secret in the console to re-encrypt under the new value.

**Legacy path.** The older single store URL (`POST /api/store/settings` `{ "webhookUrl": ... }`) and per-invoice `webhookUrl` still work, signed with `SATSLOOM_WEBHOOK_SECRET` and requiring an exact HTTPS origin in `SATSLOOM_WEBHOOK_ALLOWED_ORIGINS`. They are kept for stores already configured that way; new integrations should use endpoints. To migrate, add the same address as an endpoint, then clear the legacy address — while both exist, that URL is delivered once, endpoint-signed.

## Plugins

- Browser: `apps/web/public/pay.js` and the sample at `/example-store.html`.
- WooCommerce: `plugins/woocommerce/satsloom-gateway`. The gateway creates an invoice and marks the order paid from `invoice.settled` after the signature check. Test payments are ignored unless the gateway’s test mode is on.
