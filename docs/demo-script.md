# Demo script — Acme Coffee, about five minutes

Signet coins have no value. This walkthrough is a real merchant payment on Bitcoin signet when the API is running with `SATSLOOM_TACHI_FUND_ENABLED=true` and the merchant and customer vaults are funded. If those vaults are not on this machine, the same clicks still show the console, the checkout, and the status labels; say so, and do not pretend a button moved sats. The automated tests cover settlement and refund against the Tachi adapter with a stub daemon for that case.

Set `SATSLOOM_STORE_NAME="Acme Coffee"` before starting the API.

## 0. Open the store (20 seconds)

1. `npm ci`, then `npm run dev`.
2. Open `http://localhost:5174`. The landing headline is "Sats, woven live." with **Start as merchant** and **See point of sale**.
3. Register the store first: **Start as merchant** → **Create your store** (store name, email, password) → receiving-key choice. The console is Dashboard, Invoices, Payment links, Payouts, Settings, and API keys, scoped to your store; customers are never asked for an account. (The operator token now only opens the pre-accounts legacy demo store.)
4. Merchant receiving key: **Start as merchant** offers a Tachi vault key (recommended) or the demo vault. Xverse is the customer's checkout wallet only — there is no merchant wallet connect.

## 1. Merchant creates Order #1042 (45 seconds)

1. Open **Invoices**, then **New invoice**. Enter `2100`, description `Drip coffee`, order ID `1042`.
2. Create the invoice. Copy the checkout link. The list shows **Waiting for payment**.

## 2. Customer pays (2 minutes)

1. Open the checkout link. It shows Acme Coffee, 2,100 sats, Drip coffee, a countdown, a QR, and **Pay**.
2. **Pay instantly with Tachi** is the primary action: it pays from the shared demo customer pool (the dashboard labels the pool and warns when it runs low) and the page changes to **Paid** with the bead-rain receipt when the transfer commits. Payment details holds the explorer link.
3. **Pay with Xverse** is secondary: it asks Xverse (switched to Tachi signet) to send exactly 2,100 sats; on a phone it offers **Open in Xverse app**, reopening this checkout inside Xverse via a single-use hand-off code. The QR/address stays as the manual fallback.

## 3. Merchant sees it settled (45 seconds)

1. On the dashboard, Paid includes 2,100 sats. The invoice reads **Paid**.
2. Open it. Payment details lists the transfer or the deposit, with explorer links.
3. A configured webhook receives `invoice.settled` with `"simulation": false`.

## 4. Refund (1 minute)

1. On a **Paid** instant payment, click **Refund**. The invoice becomes **Refunded**.
2. Refund coin selection is multi-input, so a payment VTXO holding exactly the invoice amount still refunds — another merchant VTXO covers the fee. Only a balance that cannot cover amount + fee at all errors, leaving the invoice **Settled**; say that if it happens.
3. A pay-to-vault invoice refunds to the customer's Tachi x-only key: ask for it, enter it in the refund form, and sign on your device if you hold the key. Without that key the API answers `executed: false` and leaves the invoice Settled — say that rather than guessing a destination.

## 5. The rest of the counter (about a minute)

Say each one in a sentence, then move on.

1. **Payment links.** Create a fixed-price link and a “customer enters the amount” link. Open the fixed link. It starts a checkout.
2. **Point of sale.** Open Point of sale, tap items into the cart (or use the Keypad tab for a one-off amount), charge the total. The customer scans the QR and pays; the till flips to **Paid** by itself — do not touch it, let the audience see it flip. Then **New sale**.
3. **Prices.** In Settings, choose Nigerian naira or US dollars. The next invoice shows that price and the sats, and says the rate is locked. If the price feed is down, the page says the rate is a stand-in.
4. **Payouts.** Available, waiting, and not withdrawable. Withdrawing to a `tb1…` address stays **Not sent** — say that nothing was broadcast. A 64-character public key is a Tachi transfer only when a received instant payment can cover the amount and the fee.
5. **Test mode.** Turn it on. The banner says practice payments only and nothing settles on Tachi signet. Mark a checkout paid with the test button. Turn it off before a real payment; the banner then reads "Live settlement on Tachi signet".
6. **Reporting.** In Invoices, tap **Export CSV** — the download carries status, amounts, order ID, buyer email, and payment references for bookkeeping. Buyer email is stored for records only; no receipt is emailed, the checkout page is the receipt.
7. **A website.** Open `/example-store.html`, paste a key from API keys and webhooks, and use Pay with SatsLoom. The WooCommerce plugin is `plugins/woocommerce/satsloom-gateway`.

## What not to open unless asked

`#lab` is the old route simulator (Lightning invoice button, route fabric, exit drill). `#product` is the architecture page. Neither one is how Acme Coffee takes payment.
