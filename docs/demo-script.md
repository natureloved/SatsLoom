# Demo script — Acme Coffee, about five minutes

Signet coins have no value. This walkthrough is a real merchant payment on Bitcoin signet when the API is running with `SATSLOOM_TACHI_FUND_ENABLED=true` and the merchant and customer vaults are funded. If those vaults are not on this machine, the same clicks still show the console, the checkout, and the status labels; say so, and do not pretend a button moved sats. The automated tests cover settlement and refund against the Tachi adapter with a stub daemon for that case.

Set `SATSLOOM_STORE_NAME="Acme Coffee"` before starting the API.

## 0. Open the store (20 seconds)

1. `npm ci`, then `npm run dev`.
2. Open `http://localhost:5174`. The page is one headline, **Open the demo store**, and **Try checkout**.
3. The console is Dashboard, Invoices, Payment links, Payouts, Settings, and API keys. Leave the operator token empty. Customers are not asked for it.
4. Merchant receiving key: **Start as merchant** offers a Tachi vault key (recommended) or the demo vault. Xverse is the customer's checkout wallet only — there is no merchant wallet connect.

## 1. Merchant creates Order #1042 (45 seconds)

1. Open **Invoices**, then **New invoice**. Enter `2100`, description `Drip coffee`, order ID `1042`.
2. Create the invoice. Copy the checkout link. The list shows **Waiting for payment**.

## 2. Customer pays (2 minutes)

1. Open the checkout link. It shows Acme Coffee, 2,100 sats, Drip coffee, a countdown, a QR, and **Pay**.
2. **Pay with Xverse** asks Xverse (switched to Tachi signet) to send exactly 2,100 sats, or shows the address in the QR if Xverse is not installed.
3. **Pay instantly** uses the store's funded signet vault. The page changes to **Paid** when the transfer commits. Payment details holds the explorer link.

## 3. Merchant sees it settled (45 seconds)

1. On the dashboard, Paid includes 2,100 sats. The invoice reads **Paid**.
2. Open it. Payment details lists the transfer or the deposit, with explorer links.
3. A configured webhook receives `invoice.settled` with `"simulation": false`.

## 4. Refund (1 minute)

1. On a **Paid** instant payment, click **Refund**. The invoice becomes **Refunded**.
2. If the merchant VTXO holds exactly the invoice amount, the daemon fee cannot be paid from it. The console shows that error and the invoice stays **Settled**. Say that. Do not call it refunded.
3. A pay-to-vault invoice cannot be refunded here: the customer's wallet key is not on the server. The API answers with `executed: false` and leaves the invoice Settled. Refund that customer from your own signet wallet if you need to return the deposit.

## 5. The rest of the counter (about a minute)

Say each one in a sentence, then move on.

1. **Payment links.** Create a fixed-price link and a “customer enters the amount” link. Open the fixed link. It starts a checkout.
2. **Point of sale.** From the dashboard, open Point of sale. Type an amount, add a note, charge. The QR is the checkout.
3. **Prices.** In Settings, choose Nigerian naira or US dollars. The next invoice shows that price and the sats, and says the rate is locked. If the price feed is down, the page says the rate is a stand-in.
4. **Payouts.** Available, waiting, and not withdrawable. Withdrawing to a `tb1…` address stays **Not sent** — say that nothing was broadcast. A 64-character public key is a Tachi transfer only when a received instant payment can cover the amount and the fee.
5. **Test mode.** Turn it on. The banner says practice payments only and nothing settles on Tachi signet. Mark a checkout paid with the test button. Turn it off before a real payment; the banner then reads "Live settlement on Tachi signet".
6. **A website.** Open `/example-store.html`, paste a key from API keys and webhooks, and use Pay with SatsLoom. The WooCommerce plugin is `plugins/woocommerce/satsloom-gateway`.

## What not to open unless asked

`#lab` is the old route simulator (Lightning invoice button, route fabric, exit drill). `#product` is the architecture page. Neither one is how Acme Coffee takes payment.
