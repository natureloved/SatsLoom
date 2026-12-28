# E-commerce integration

Two integrations create a real SatsLoom invoice and send the customer to the hosted checkout. The order is paid when a signed `invoice.settled` webhook arrives, not when the browser returns.

## Pay button

Host `apps/web/public/pay.js` on the SatsLoom site (Vite serves it at `/pay.js`). On the shop page:

```html
<script src="https://your-satsloom-site/pay.js" data-checkout="https://your-satsloom-site" async></script>
<button class="satsloom-button"
  data-key="sl_live_…"
  data-amount="1500"
  data-currency="NGN"
  data-description="Drip coffee"
  data-redirect="https://shop.example/thanks">
  Pay with SatsLoom
</button>
```

The button calls `POST /api/pay/button` with that key and opens `checkoutUrl`. The key needs the “Create payments” permission. A key in the page can only do what its permissions allow; do not use a key that can refund or withdraw. `/example-store.html` is a working page for this snippet.

`data-api` overrides the API origin when the script is not served by the API’s host. Leave it empty on the local dev server so the Vite proxy handles `/api`.

## WooCommerce

`plugins/woocommerce/satsloom-gateway` is a payment gateway. Copy the folder to `wp-content/plugins/satsloom-gateway` and activate it.

Settings: API URL (no `/api` suffix), checkout URL (the SatsLoom site), an API key that can create payments, and the webhook secret. The webhook address is `https://<shop>/wc-api/satsloom/` (the shop needs pretty permalinks). Add it under **API keys → Webhooks** and paste that endpoint's signing secret into the plugin.

Checkout creates an invoice in the order currency (USD, NGN, or SATS) and redirects to SatsLoom. The order becomes paid only after `invoice.settled` verifies. A body with `simulation: true` is ignored unless the gateway’s test mode is checked.

## Node client

`@satsloom/ecommerce` can pass a store key as the third constructor argument. Without a key it still calls the demo checkout route.

```ts
import { SatsLoomMerchantClient } from "@satsloom/ecommerce";

const satsloom = new SatsLoomMerchantClient("https://api.example", "https://your-store.example", "sl_live_…");
const checkout = await satsloom.createCheckout({
  orderId: "shop-order-101",
  amountSats: 25_000,
  memo: "Sample order",
});
```

Fulfillment still belongs to the webhook, not to this return value. See [api.md](api.md) for the signature check.

## x402 helper

`fetchWithX402` recognizes the `SatsLoom-Demo` challenge, asks the demo endpoint to mark the sample invoice as simulated, then replays the request with a short-lived HMAC-signed demo receipt. This receipt proves only that the demo API issued it; it is not a Bitcoin payment proof. Do not use this helper for paid access control or order fulfillment.
