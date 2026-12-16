import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { app } from "./server.js";
import { resetAccounts } from "./accounts.ts";
import { resetCommerce } from "./commerce.ts";
import { resetRateCache, setRateProvider, type BtcPrices } from "./rates.ts";
import { setWebhookPoster } from "./webhook-poster.ts";

/**
 * Point-of-sale items + cart: store-scoped CRUD, and a cart charge the
 * server recomputes from item ids and quantities (the till never sends
 * an amount). Fiat totals lock their rate like any fiat invoice; a
 * mixed sats+fiat cart converts each fiat subtotal and settles in sats.
 */

const PASSWORD = "correct horse battery";

const prices = (usd: number, ngn: number): BtcPrices => ({
  usd,
  ngn,
  source: "test-feed",
  fallback: false,
  fetchedAt: "2026-12-16T00:00:00.000Z",
});

beforeEach(() => {
  resetAccounts();
  resetCommerce();
  resetRateCache();
  // $100,000 / ₦150,000,000 per BTC: $1 = 1,000 sats, ₦1,500 = 1,000 sats.
  setRateProvider(async () => prices(100_000, 150_000_000));
  setWebhookPoster(null);
});

afterEach(() => {
  resetAccounts();
  resetCommerce();
  resetRateCache();
  setRateProvider(null);
  setWebhookPoster(null);
});

type Merchant = {
  store: { id: string; name: string };
  headers: { authorization: string };
};

async function register(email: string, storeName: string): Promise<Merchant> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, password: PASSWORD, storeName },
  });
  expect(response.statusCode).toBe(201);
  const data = response.json().data;
  return { store: data.store, headers: { authorization: `Bearer ${data.sessionToken}` } };
}

async function createItem(
  merchant: Merchant | null,
  payload: Record<string, unknown>,
) {
  const response = await app.inject({
    method: "POST",
    url: "/api/items",
    headers: merchant?.headers,
    payload,
  });
  expect(response.statusCode).toBe(200);
  return response.json().data;
}

describe("POS items CRUD", () => {
  it("creates, lists, edits, hides and deletes items in sats and fiat", async () => {
    const coffee = await createItem(null, { name: "Coffee", currency: "sats", price: "2100" });
    expect(coffee).toMatchObject({ name: "Coffee", currency: "sats", price: "2100", active: true });
    expect(coffee.storeId).toBeUndefined();

    const cake = await createItem(null, { name: "Cake", currency: "USD", price: "4.5" });
    expect(cake.price).toBe("4.50");

    const listed = await app.inject({ method: "GET", url: "/api/items" });
    expect(listed.json().data.items.map((item: any) => item.name)).toEqual(["Coffee", "Cake"]);

    const edited = await app.inject({
      method: "PATCH",
      url: `/api/items/${coffee.id}`,
      payload: { name: "Flat white", price: "2500" },
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().data).toMatchObject({ name: "Flat white", price: "2500", currency: "sats" });

    // Changing currency without a price would reinterpret the number.
    const reinterpreted = await app.inject({
      method: "PATCH",
      url: `/api/items/${coffee.id}`,
      payload: { currency: "NGN" },
    });
    expect(reinterpreted.statusCode).toBe(400);
    const repriced = await app.inject({
      method: "PATCH",
      url: `/api/items/${coffee.id}`,
      payload: { currency: "NGN", price: "3500" },
    });
    expect(repriced.json().data).toMatchObject({ currency: "NGN", price: "3500.00" });

    const hidden = await app.inject({
      method: "PATCH",
      url: `/api/items/${cake.id}`,
      payload: { active: false },
    });
    expect(hidden.json().data.active).toBe(false);

    const deleted = await app.inject({ method: "DELETE", url: `/api/items/${cake.id}` });
    expect(deleted.statusCode).toBe(200);
    const after = await app.inject({ method: "GET", url: "/api/items" });
    expect(after.json().data.items.map((item: any) => item.name)).toEqual(["Flat white"]);
    const again = await app.inject({ method: "DELETE", url: `/api/items/${cake.id}` });
    expect(again.statusCode).toBe(404);
  });

  it("validates names, currencies and prices", async () => {
    for (const payload of [
      { name: "", currency: "sats", price: "100" },
      { name: "X", currency: "EUR", price: "100" },
      { name: "X", currency: "sats", price: "0" },
      { name: "X", currency: "sats", price: "10.5" },
      { name: "X", currency: "USD", price: "1.234" },
      { name: "X", currency: "USD", price: "-5" },
    ]) {
      const response = await app.inject({ method: "POST", url: "/api/items", payload });
      expect(response.statusCode).toBe(400);
    }
  });

  it("defaults a new item to the store currency", async () => {
    await app.inject({ method: "POST", url: "/api/store/settings", payload: { currency: "NGN" } });
    const item = await createItem(null, { name: "Suya", price: "2000" });
    expect(item).toMatchObject({ currency: "NGN", price: "2000.00" });
  });

  it("scopes items to the owning store; another store gets 404", async () => {
    const a = await register("items-a@example.com", "Items A");
    const b = await register("items-b@example.com", "Items B");
    const item = await createItem(a, { name: "A only", currency: "sats", price: "1000" });

    const listB = await app.inject({ method: "GET", url: "/api/items", headers: b.headers });
    expect(listB.json().data.items).toEqual([]);
    const listLegacy = await app.inject({ method: "GET", url: "/api/items" });
    expect(listLegacy.json().data.items).toEqual([]);

    for (const attempt of [
      { method: "PATCH" as const, url: `/api/items/${item.id}`, payload: { price: "1" } },
      { method: "DELETE" as const, url: `/api/items/${item.id}` },
    ]) {
      const response = await app.inject({ ...attempt, headers: b.headers });
      expect(response.statusCode).toBe(404);
    }

    // B cannot charge A's item either.
    const cart = await app.inject({
      method: "POST",
      url: "/api/pos/cart",
      headers: b.headers,
      payload: { lines: [{ itemId: item.id, quantity: 1 }] },
    });
    expect(cart.statusCode).toBe(404);
  });

  it("refuses store API keys: items and the cart are console-only", async () => {
    const key = await app.inject({
      method: "POST",
      url: "/api/keys",
      payload: { label: "Shop", scopes: ["invoices:write", "invoices:read"] },
    });
    const headers = { authorization: `Bearer ${key.json().data.secret}` };
    for (const attempt of [
      { method: "GET" as const, url: "/api/items" },
      { method: "POST" as const, url: "/api/items", payload: { name: "X", price: "100" } },
      { method: "POST" as const, url: "/api/pos/cart", payload: { lines: [] } },
    ]) {
      const response = await app.inject({ ...attempt, headers });
      expect(response.statusCode).toBe(403);
    }
  });
});

describe("POS cart charge", () => {
  it("totals a sats cart server-side and snapshots the lines", async () => {
    const coffee = await createItem(null, { name: "Coffee", currency: "sats", price: "2100" });
    const beans = await createItem(null, { name: "Beans 250g", currency: "sats", price: "15000" });

    const charged = await app.inject({
      method: "POST",
      url: "/api/pos/cart",
      payload: {
        lines: [
          { itemId: coffee.id, quantity: 2 },
          { itemId: coffee.id, quantity: 1 },
          { itemId: beans.id, quantity: 1 },
        ],
        note: "Table 4",
      },
    });
    expect(charged.statusCode).toBe(200);
    const data = charged.json().data;
    expect(data.amountSats).toBe("21300");
    expect(data.merchantStatus).toBe("New");
    expect(data.checkoutUrl).toContain(`#checkout/${data.id}/`);
    expect(data.memo).toBe("3× Coffee, 1× Beans 250g — Table 4");
    expect(data.cart.totals).toEqual([{ currency: "sats", amount: "21300" }]);
    expect(data.cart.lines[0]).toMatchObject({
      name: "Coffee", unitPrice: "2100", quantity: 3, lineTotal: "6300",
    });

    // Editing the item afterwards never rewrites the sale.
    await app.inject({ method: "PATCH", url: `/api/items/${coffee.id}`, payload: { name: "Renamed", price: "9999" } });
    const detail = await app.inject({ method: "GET", url: `/api/invoices/${data.id}` });
    expect(detail.json().data.posCart.lines[0]).toMatchObject({ name: "Coffee", unitPrice: "2100" });
    expect(detail.json().data.amountSats).toBe("21300");
  });

  it("totals a fiat cart and locks the rate on the invoice", async () => {
    const cake = await createItem(null, { name: "Cake", currency: "USD", price: "4.50" });
    const tea = await createItem(null, { name: "Tea", currency: "USD", price: "1.25" });

    const charged = await app.inject({
      method: "POST",
      url: "/api/pos/cart",
      payload: { lines: [{ itemId: cake.id, quantity: 2 }, { itemId: tea.id, quantity: 1 }] },
    });
    expect(charged.statusCode).toBe(200);
    const data = charged.json().data;
    expect(data.cart.totals).toEqual([{ currency: "USD", amount: "10.25" }]);
    expect(data.pricing).toMatchObject({ currency: "USD", amount: "10.25", amountSats: "10250" });
    expect(data.amountSats).toBe("10250");
  });

  it("converts a mixed sats+fiat cart into one sats total", async () => {
    const coffee = await createItem(null, { name: "Coffee", currency: "sats", price: "2100" });
    const cake = await createItem(null, { name: "Cake", currency: "USD", price: "5.00" });
    const suya = await createItem(null, { name: "Suya", currency: "NGN", price: "1500" });

    const charged = await app.inject({
      method: "POST",
      url: "/api/pos/cart",
      payload: {
        lines: [
          { itemId: coffee.id, quantity: 2 },
          { itemId: cake.id, quantity: 1 },
          { itemId: suya.id, quantity: 3 },
        ],
      },
    });
    expect(charged.statusCode).toBe(200);
    const data = charged.json().data;
    // 4,200 sats + $5.00 (5,000 sats) + ₦4,500 (3,000 sats).
    expect(data.amountSats).toBe("12200");
    expect(data.cart.totals).toEqual([
      { currency: "sats", amount: "4200" },
      { currency: "USD", amount: "5.00" },
      { currency: "NGN", amount: "4500.00" },
    ]);
  });

  it("refuses empty, hidden, deleted and malformed carts", async () => {
    const coffee = await createItem(null, { name: "Coffee", currency: "sats", price: "2100" });
    const hidden = await createItem(null, { name: "Secret", currency: "sats", price: "100" });
    await app.inject({ method: "PATCH", url: `/api/items/${hidden.id}`, payload: { active: false } });

    const attempts: Array<{ payload: unknown; status: number }> = [
      { payload: { lines: [] }, status: 400 },
      { payload: {}, status: 400 },
      { payload: { lines: [{ itemId: coffee.id, quantity: 0 }] }, status: 400 },
      { payload: { lines: [{ itemId: coffee.id, quantity: 1.5 }] }, status: 400 },
      { payload: { lines: [{ itemId: coffee.id, quantity: 1000 }] }, status: 400 },
      { payload: { lines: [{ itemId: "item_missing", quantity: 1 }] }, status: 404 },
      { payload: { lines: [{ itemId: hidden.id, quantity: 1 }] }, status: 409 },
    ];
    for (const attempt of attempts) {
      const response = await app.inject({ method: "POST", url: "/api/pos/cart", payload: attempt.payload as any });
      expect(response.statusCode).toBe(attempt.status);
    }
  });

  it("charges once for a repeated idempotency key", async () => {
    const coffee = await createItem(null, { name: "Coffee", currency: "sats", price: "2100" });
    const headers = { "idempotency-key": "pos-cart-test-1" };
    const payload = { lines: [{ itemId: coffee.id, quantity: 1 }] };
    const first = await app.inject({ method: "POST", url: "/api/pos/cart", headers, payload });
    const second = await app.inject({ method: "POST", url: "/api/pos/cart", headers, payload });
    expect(first.statusCode).toBe(200);
    expect(second.json().data.id).toBe(first.json().data.id);
  });

  it("issues the cart invoice into the caller's store only", async () => {
    const a = await register("cart-a@example.com", "Cart A");
    const b = await register("cart-b@example.com", "Cart B");
    const item = await createItem(a, { name: "A coffee", currency: "sats", price: "2100" });

    const charged = await app.inject({
      method: "POST",
      url: "/api/pos/cart",
      headers: a.headers,
      payload: { lines: [{ itemId: item.id, quantity: 2 }] },
    });
    expect(charged.statusCode).toBe(200);
    const invoiceId = charged.json().data.id;

    const listA = await app.inject({ method: "GET", url: "/api/invoices?books=all", headers: a.headers });
    expect(listA.json().data.invoices.some((row: any) => row.id === invoiceId)).toBe(true);
    const listB = await app.inject({ method: "GET", url: "/api/invoices?books=all", headers: b.headers });
    expect(listB.json().data.invoices.some((row: any) => row.id === invoiceId)).toBe(false);
    const detailB = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}`, headers: b.headers });
    expect(detailB.statusCode).toBe(404);
  });
});
