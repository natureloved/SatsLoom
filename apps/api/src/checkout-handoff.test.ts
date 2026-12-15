import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * Xverse app hand-off (production): the checkout bearer token must never
 * ride the connect.xverse.app deep link. The phone browser exchanges it
 * for a single-use 5-minute code; the in-app page redeems that code for a
 * fresh scoped checkout token. Original token stays valid.
 */

const ORIGINAL_ENV = { ...process.env };

process.env.SATSLOOM_DEMO_MODE = "false";
process.env.NODE_ENV = "production";
process.env.VERCEL = "1";
process.env.SATSLOOM_ADMIN_TOKEN = "handoff-test-operator";
process.env.SATSLOOM_ACCOUNTS_FILE = join(mkdtempSync(join(tmpdir(), "satsloom-accounts-")), "accounts.json");
process.env.SATSLOOM_COMMERCE_FILE = join(mkdtempSync(join(tmpdir(), "satsloom-handoff-commerce-")), "commerce.json");

vi.resetModules();
const { app } = await import("./server.js");

afterAll(async () => {
  await app.close();
  process.env = ORIGINAL_ENV;
});

async function createInvoice() {
  const created = await app.inject({
    method: "POST",
    url: "/api/invoices",
    headers: { authorization: "Bearer handoff-test-operator" },
    payload: { amountSats: "5000", memo: "handoff test", buyerEmail: "buyer@example.com" },
  });
  expect(created.statusCode).toBe(200);
  return created.json().data as { id: string; checkoutToken: string };
}

describe("checkout handoff (production)", () => {
  it("requires the checkout token to issue a code", async () => {
    const invoice = await createInvoice();
    const noToken = await app.inject({ method: "POST", url: `/api/invoices/${invoice.id}/checkout-handoff`, payload: {} });
    expect(noToken.statusCode).toBe(401);
    const wrong = await app.inject({
      method: "POST",
      url: `/api/invoices/${invoice.id}/checkout-handoff`,
      headers: { authorization: `Checkout ${"x".repeat(43)}` },
      payload: {},
    });
    expect(wrong.statusCode).toBe(401);
  });

  it("redeems once for a fresh token that reads detail; original still works", async () => {
    const invoice = await createInvoice();
    const issued = await app.inject({
      method: "POST",
      url: `/api/invoices/${invoice.id}/checkout-handoff`,
      headers: { authorization: `Checkout ${invoice.checkoutToken}` },
      payload: {},
    });
    expect(issued.statusCode).toBe(200);
    const { code, expiresAt } = issued.json().data as { code: string; expiresAt: string };
    expect(code).toBeTruthy();
    expect(code).not.toBe(invoice.checkoutToken);
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    expect(Date.parse(expiresAt)).toBeLessThanOrEqual(Date.now() + 5 * 60_000 + 1000);

    const redeemed = await app.inject({
      method: "POST",
      url: `/api/invoices/${invoice.id}/checkout-handoff/redeem`,
      payload: { code },
    });
    expect(redeemed.statusCode).toBe(200);
    const fresh = redeemed.json().data.checkoutToken as string;
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe(invoice.checkoutToken);
    expect(fresh).not.toBe(code);

    const detail = await app.inject({
      method: "GET",
      url: `/api/invoices/${invoice.id}`,
      headers: { authorization: `Checkout ${fresh}` },
    });
    expect(detail.json().data.buyerEmail).toBe("buyer@example.com");

    const original = await app.inject({
      method: "GET",
      url: `/api/invoices/${invoice.id}`,
      headers: { authorization: `Checkout ${invoice.checkoutToken}` },
    });
    expect(original.json().data.buyerEmail).toBe("buyer@example.com");

    const replay = await app.inject({
      method: "POST",
      url: `/api/invoices/${invoice.id}/checkout-handoff/redeem`,
      payload: { code },
    });
    expect(replay.statusCode).toBe(401);
  });

  it("session token cannot mint further handoffs; original token still can", async () => {
    const invoice = await createInvoice();
    const issued = await app.inject({
      method: "POST",
      url: `/api/invoices/${invoice.id}/checkout-handoff`,
      headers: { authorization: `Checkout ${invoice.checkoutToken}` },
      payload: {},
    });
    expect(issued.statusCode).toBe(200);
    const redeemed = await app.inject({
      method: "POST",
      url: `/api/invoices/${invoice.id}/checkout-handoff/redeem`,
      payload: { code: issued.json().data.code },
    });
    expect(redeemed.statusCode).toBe(200);
    const sessionToken = redeemed.json().data.checkoutToken as string;

    // The 24h session keeps read access but must not renew itself by
    // minting a fresh handoff.
    const detail = await app.inject({
      method: "GET",
      url: `/api/invoices/${invoice.id}`,
      headers: { authorization: `Checkout ${sessionToken}` },
    });
    expect(detail.json().data.buyerEmail).toBe("buyer@example.com");
    const sessionIssue = await app.inject({
      method: "POST",
      url: `/api/invoices/${invoice.id}/checkout-handoff`,
      headers: { authorization: `Checkout ${sessionToken}` },
      payload: {},
    });
    expect(sessionIssue.statusCode).toBe(401);

    const originalIssue = await app.inject({
      method: "POST",
      url: `/api/invoices/${invoice.id}/checkout-handoff`,
      headers: { authorization: `Checkout ${invoice.checkoutToken}` },
      payload: {},
    });
    expect(originalIssue.statusCode).toBe(200);
  });

  it("rejects unknown codes", async () => {
    const invoice = await createInvoice();
    const redeemed = await app.inject({
      method: "POST",
      url: `/api/invoices/${invoice.id}/checkout-handoff/redeem`,
      payload: { code: "y".repeat(43) },
    });
    expect(redeemed.statusCode).toBe(401);
  });
});
