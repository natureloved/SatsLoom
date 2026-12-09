# Demo script — Acme Coffee, about five minutes

Signet coins have no value. This walkthrough is a real merchant payment on Bitcoin signet when the API is running with `SATSLOOM_TACHI_FUND_ENABLED=true` and the merchant and customer vaults are funded. If those vaults are not on this machine, the same clicks still show the console, the checkout, and the status labels; say so, and do not pretend a button moved sats. The automated tests cover settlement and refund against the Tachi adapter with a stub daemon for that case.

Set `SATSLOOM_STORE_NAME="Acme Coffee"` before starting the API.

## 0. Open the store (20 seconds)

1. `npm ci`, then `npm run dev`.
2. Open `http://localhost:5174`. The first screen is the Acme Coffee merchant console: vault balance, settled revenue, pending, and the invoice list. It is not a route lab.
3. Leave the operator token empty. Local demo mode does not ask customers for `SATSLOOM_ADMIN_TOKEN`.

## 1. Merchant creates Order #1042 (45 seconds)

1. In **New invoice**, enter amount `2100`, description `Drip coffee`, order ID `1042`, and an optional redirect such as `https://example.com/thanks`.
2. Create the invoice. The console shows a checkout link `#checkout/<id>/<token>` and a QR code of that link.
3. The invoice appears at the top of the list as **New**. Open it. The detail has no payment yet, and an `invoice.created` event.

## 2. Customer pays (2 minutes)

1. Open the checkout link in a second window. The page shows Acme Coffee, 2,100 sats, "Drip coffee", order 1042, and a countdown. There is no admin-token field.
2. **Instant path.** Click **Pay instantly**. The funded customer vault sends an owner-signed Tachi transfer to the merchant's x-only key. Within a few seconds the page becomes a receipt with a Tachi explorer link. If the customer vault has no spendable VTXO, the page shows that error and nothing is marked paid.
3. **Wallet path, instead of instant.** Click **Show payment address**, then **Pay with Xverse** or **Pay with UniSat** (install links show when the wallet is missing). The wallet signs a signet deposit of exactly 2,100 sats to the merchant vault. The page stays on "watching" until the deposit confirms and the API registers the VTXO, then the same receipt appears, with a mempool.space link for the deposit and a Tachi explorer link for the registration.
4. An amount other than 2,100 sats is not credited. The invoice stays Processing, then Invalid after expiry. Say that if you show an off-amount deposit.

## 3. Merchant sees it settled (45 seconds)

1. Back on the console, Order #1042 is **Settled**. Settled revenue includes 2,100 sats. The merchant vault balance includes the new VTXO when the daemon can be read.
2. Open the invoice. Payments lists the instant transfer or the pay-to-vault deposit. Events includes `invoice.settled` with simulation off. The explorer links open the real transactions.
3. If a webhook was registered (`SATSLOOM_WEBHOOK_ALLOWED_ORIGINS` and `SATSLOOM_WEBHOOK_SECRET`), the delivery log shows event `invoice.settled` and `"simulation": false`.

## 4. Refund (1 minute)

1. On a **Settled** instant payment, click **Refund on Tachi**. The merchant key sends the invoice amount back to the customer vault's x-only key. The invoice becomes **Refunded**, revenue no longer includes it, and the receipt's explorer link is the refund transfer.
2. If the merchant VTXO holds exactly the invoice amount, the daemon fee cannot be paid from it. The console shows that error and the invoice stays **Settled**. Say that. Do not call it refunded.
3. A pay-to-vault invoice cannot be refunded here: the customer's wallet key is not on the server. The API answers with `executed: false` and leaves the invoice Settled. Refund that customer from your own signet wallet if you need to return the deposit.

## What not to open unless asked

`#lab` is the old route simulator (Lightning invoice button, route fabric, exit drill). `#product` is the architecture page. Neither one is how Acme Coffee takes payment.
