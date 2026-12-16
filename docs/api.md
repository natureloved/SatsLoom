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
is off. Keys cannot reach settings, key management, account, or
operator routes.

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

Set a store URL with `POST /api/store/settings` `{ "webhookUrl": "https://shop.example/satsloom" }`, or pass `webhookUrl` on an invoice. Both require `SATSLOOM_WEBHOOK_SECRET` and an exact HTTPS origin in `SATSLOOM_WEBHOOK_ALLOWED_ORIGINS`.

The body is JSON. Headers:

| Header | Value |
|---|---|
| `x-satsloom-event` | Event name |
| `x-satsloom-delivery` | Delivery id |
| `x-satsloom-signature` | `sha256=` plus HMAC-SHA256 of the raw body, keyed with `SATSLOOM_WEBHOOK_SECRET` |

Events a merchant should handle: `invoice.created`, `invoice.settled`, `invoice.refunded`. Mark an order paid only on `invoice.settled`. In live mode that event has `"simulation": false`. A test-mode payment has `"simulation": true` and `"sandbox": true`.

Verify the signature over the raw bytes before parsing, and compare in constant time:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function signedBySatsLoom(secret, rawBody, header) {
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`);
  const actual = Buffer.from(String(header ?? "").trim());
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
```

Deliveries go through a durable outbox: each one is persisted before the first attempt, retried with backoff (8 attempts over roughly an hour) when the receiver is down or answers non-2xx, deduplicated by event id, and resumed after an API restart. The delivery `id` in the body and `x-satsloom-delivery` header is stable across retries, so receivers can deduplicate on it. After the attempt budget the delivery dead-letters and stays visible in the log with `deliveryState: "dead"`.

`GET /api/webhooks` is the recent delivery log, including `attempts` and `deliveryState` (`pending`, `delivered`, or `dead`). The stored URL is the origin only. `POST /api/webhooks/:id/redeliver` sends that delivery again as a new event, with a new id and timestamp.

## Plugins

- Browser: `apps/web/public/pay.js` and the sample at `/example-store.html`.
- WooCommerce: `plugins/woocommerce/satsloom-gateway`. The gateway creates an invoice and marks the order paid from `invoice.settled` after the signature check. Test payments are ignored unless the gateway’s test mode is on.
