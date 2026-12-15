import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * Public invoice reads must not expose customer/order data. The invoice id
 * travels in the checkout URL, so an unauthenticated read earns only the
 * checkout-safe view; detail (buyerEmail, orderId, redirectUrl, payments,
 * events) and the SSE stream need the invoice checkout token or the
 * operator token. Production env, like live-mode.test.ts, because demo
 * mode deliberately keeps the local console token-free.
 */

const ORIGINAL_ENV = { ...process.env };

process.env.SATSLOOM_DEMO_MODE = "false";
process.env.NODE_ENV = "production";
process.env.VERCEL = "1";
process.env.SATSLOOM_ADMIN_TOKEN = "privacy-test-admin-token";
process.env.SATSLOOM_ACCOUNTS_FILE = join(mkdtempSync(join(tmpdir(), "satsloom-accounts-")), "accounts.json");
process.env.SATSLOOM_COMMERCE_FILE = join(mkdtempSync(join(tmpdir(), "satsloom-privacy-commerce-")), "commerce.json");

vi.resetModules();
const { app } = await import("./server.js");

afterAll(async () => {
  await app.close();
  process.env = ORIGINAL_ENV;
});

async function createInvoiceWithCustomerData() {
  const created = await app.inject({
    method: "POST",
    url: "/api/invoices",
    headers: { authorization: "Bearer privacy-test-admin-token" },
    payload: {
      amountSats: "5000",
      memo: "privacy test invoice",
      orderId: "ord-privacy-1",
      buyerEmail: "buyer@example.com",
      redirectUrl: "https://shop.example/thanks",
    },
  });
  expect(created.statusCode).toBe(200);
  return created.json().data as { id: string; checkoutToken: string };
}

describe("public invoice reads (production)", () => {
  it("returns only checkout-safe fields without a token", async () => {
    const invoice = await createInvoiceWithCustomerData();
    const fetched = await app.inject({ method: "GET", url: `/api/invoices/${invoice.id}` });
    expect(fetched.statusCode).toBe(200);
    const data = fetched.json().data;
    expect(data.id).toBe(invoice.id);
    expect(data.amountSats).toBe("5000");
    expect(data.merchantStatus).toBeTruthy();
    expect(data.buyerEmail).toBeUndefined();
    expect(data.orderId).toBeUndefined();
    expect(data.redirectUrl).toBeUndefined();
    expect(data.payments).toBeUndefined();
    expect(data.events).toBeUndefined();
    expect(JSON.stringify(data)).not.toContain("buyer@example.com");
  });

  it("returns full detail with the checkout token, and public view with a wrong one", async () => {
    const invoice = await createInvoiceWithCustomerData();
    const withToken = await app.inject({
      method: "GET",
      url: `/api/invoices/${invoice.id}`,
      headers: { authorization: `Checkout ${invoice.checkoutToken}` },
    });
    expect(withToken.statusCode).toBe(200);
    expect(withToken.json().data.buyerEmail).toBe("buyer@example.com");
    expect(withToken.json().data.orderId).toBe("ord-privacy-1");
    expect(withToken.json().data.redirectUrl).toBe("https://shop.example/thanks");
    expect(Array.isArray(withToken.json().data.payments)).toBe(true);

    const wrongToken = await app.inject({
      method: "GET",
      url: `/api/invoices/${invoice.id}`,
      headers: { authorization: `Checkout ${"x".repeat(43)}` },
    });
    expect(wrongToken.json().data.buyerEmail).toBeUndefined();
    expect(wrongToken.json().data.orderId).toBeUndefined();
  });

  it("returns full detail with the operator token", async () => {
    const invoice = await createInvoiceWithCustomerData();
    const fetched = await app.inject({
      method: "GET",
      url: `/api/invoices/${invoice.id}`,
      headers: { authorization: "Bearer privacy-test-admin-token" },
    });
    expect(fetched.json().data.buyerEmail).toBe("buyer@example.com");
  });

  it("rejects the event stream without a token and streams with one", async () => {
    const invoice = await createInvoiceWithCustomerData();
    const rejected = await app.inject({ method: "GET", url: `/api/invoices/${invoice.id}/events` });
    expect(rejected.statusCode).toBe(401);

    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const controller = new AbortController();
    try {
      const response = await fetch(`${address}/api/invoices/${invoice.id}/events`, {
        headers: { authorization: `Checkout ${invoice.checkoutToken}` },
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      const reader = response.body!.getReader();
      const first = await reader.read();
      const text = new TextDecoder().decode(first.value);
      expect(text).toContain("event: snapshot");
      controller.abort();
    } finally {
      controller.abort();
    }
  });
});
