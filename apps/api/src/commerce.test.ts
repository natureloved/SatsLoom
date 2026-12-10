import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { app } from "./server.js";
import { resetCommerce } from "./commerce.ts";
import { setMerchantPayoutExecutor } from "./merchant-payout.ts";
import { resetRateCache, setRateProvider, type BtcPrices } from "./rates.ts";
import { setWebhookPoster } from "./webhook-poster.ts";

const prices = (usd: number, ngn = usd * 1500): BtcPrices => ({
  usd,
  ngn,
  source: "test-feed",
  fallback: false,
  fetchedAt: "2026-12-09T00:00:00.000Z",
});

beforeEach(() => {
  resetCommerce();
  resetRateCache();
  setRateProvider(async () => prices(100_000, 150_000_000));
  setMerchantPayoutExecutor(null);
  setWebhookPoster(null);
});

afterEach(() => {
  resetCommerce();
  resetRateCache();
  setRateProvider(null);
  setMerchantPayoutExecutor(null);
  setWebhookPoster(null);
  delete process.env.SATSLOOM_WEBHOOK_ALLOWED_ORIGINS;
  delete process.env.SATSLOOM_WEBHOOK_SECRET;
});

async function settings(body: Record<string, unknown>) {
  const response = await app.inject({ method: "POST", url: "/api/store/settings", payload: body });
  expect(response.statusCode).toBe(200);
  return response.json().data;
}

describe("store API keys", () => {
  it("shows a secret once, then enforces scope and revocation", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/keys",
      payload: { label: "Button", scopes: ["invoices:write"] },
    });
    expect(created.statusCode).toBe(200);
    const secret = created.json().data.secret as string;
    expect(secret.startsWith("sl_live_")).toBe(true);
    const listed = await app.inject({ method: "GET", url: "/api/keys" });
    expect(JSON.stringify(listed.json())).not.toContain(secret);
    expect(listed.json().data.keys[0].prefix.length).toBeGreaterThan(8);

    const invoice = await app.inject({
      method: "POST",
      url: "/api/pay/button",
      headers: { authorization: `Bearer ${secret}`, origin: "https://cafe.example" },
      payload: { amount: "2100", currency: "sats", description: "Drip" },
    });
    expect(invoice.statusCode).toBe(200);
    expect(invoice.json().data.checkoutUrl).toMatch(/^\/#checkout\//);
    expect(invoice.headers["access-control-allow-origin"]).toBe("https://cafe.example");

    const denied = await app.inject({
      method: "GET",
      url: "/api/merchant/payouts",
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(denied.statusCode).toBe(403);

    const missing = await app.inject({ method: "POST", url: "/api/pay/button", payload: { amount: "1", currency: "sats" } });
    expect(missing.statusCode).toBe(401);

    await app.inject({ method: "POST", url: `/api/keys/${created.json().data.id}/revoke` });
    const revoked = await app.inject({
      method: "POST",
      url: "/api/invoices",
      headers: { authorization: `Bearer ${secret}` },
      payload: { amountSats: "100", memo: "nope" },
    });
    expect(revoked.statusCode).toBe(401);
  });

  it("keeps a test key and a live key on different invoices", async () => {
    await settings({ sandbox: true });
    const key = await app.inject({ method: "POST", url: "/api/keys", payload: { label: "Test", scopes: ["invoices:write"] } });
    const secret = key.json().data.secret as string;
    expect(secret.startsWith("sl_test_")).toBe(true);
    const created = await app.inject({
      method: "POST",
      url: "/api/invoices",
      headers: { authorization: `Bearer ${secret}` },
      payload: { amountSats: "500", memo: "practice" },
    });
    expect(created.json().data.sandbox).toBe(true);
    const paid = await app.inject({ method: "POST", url: `/api/invoices/${created.json().data.id}/test-pay` });
    expect(paid.statusCode).toBe(200);
    expect(paid.json().simulation).toBe(true);
    expect(paid.json().data.merchantStatus).toBe("Settled");
    expect(paid.json().data.settlement.routeId).toBe("sandbox");

    const instant = await app.inject({ method: "POST", url: `/api/tachi/invoices/${created.json().data.id}/pay-instant`, payload: {} });
    expect(instant.statusCode).toBe(409);

    await settings({ sandbox: false });
    const live = await app.inject({ method: "POST", url: "/api/invoices", payload: { amountSats: "500", memo: "live" } });
    const testPay = await app.inject({ method: "POST", url: `/api/invoices/${live.json().data.id}/test-pay` });
    expect(testPay.statusCode).toBe(409);
    const wrongMode = await app.inject({
      method: "POST",
      url: "/api/invoices",
      headers: { authorization: `Bearer ${secret}` },
      payload: { amountSats: "500", memo: "no" },
    });
    expect(wrongMode.statusCode).toBe(403);
  });
});

describe("local currency", () => {
  it("locks the rate used at creation", async () => {
    let usd = 100_000;
    setRateProvider(async () => prices(usd));
    const first = await app.inject({
      method: "POST",
      url: "/api/invoices",
      payload: { currency: "USD", amount: "1.00", memo: "dollar" },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().data.pricing.fallback).toBe(false);
    expect(first.json().data.pricing.btcPrice).toBe("100000");
    expect(first.json().data.amountSats).toBe("1000");
    usd = 50_000;
    const second = await app.inject({
      method: "POST",
      url: "/api/invoices",
      payload: { currency: "USD", amount: "1.00", memo: "later" },
    });
    expect(second.json().data.amountSats).toBe("2000");
    const reread = await app.inject({ method: "GET", url: `/api/invoices/${first.json().data.id}` });
    expect(reread.json().data.pricing.btcPrice).toBe("100000");
    expect(reread.json().data.amountSats).toBe("1000");
  });

  it("labels the stand-in rate when the feed is down", async () => {
    setRateProvider(async () => {
      throw new Error("offline");
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/invoices",
      payload: { currency: "NGN", amount: "1500", memo: "naira" },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().data.pricing.fallback).toBe(true);
    expect(created.json().data.pricing.source).toBe("satsloom-fallback");
    expect(created.json().data.pricing.note).toMatch(/stand-in/);
  });
});

describe("payment links", () => {
  it("prices a fixed link itself and lets an open link take the customer's amount", async () => {
    const fixed = await app.inject({
      method: "POST",
      url: "/api/payment-links",
      payload: { title: "Drip", kind: "fixed", currency: "sats", amount: "2100" },
    });
    const id = fixed.json().data.id as string;
    const opened = await app.inject({ method: "POST", url: `/api/pay/links/${id}`, payload: { amount: "1" } });
    expect(opened.statusCode).toBe(200);
    expect(opened.json().data.amountSats).toBe("2100");

    const open = await app.inject({
      method: "POST",
      url: "/api/payment-links",
      payload: { title: "Tip", kind: "open", currency: "USD" },
    });
    const missing = await app.inject({ method: "POST", url: `/api/pay/links/${open.json().data.id}`, payload: {} });
    expect(missing.statusCode).toBe(400);
    const tipped = await app.inject({ method: "POST", url: `/api/pay/links/${open.json().data.id}`, payload: { amount: "2.50" } });
    expect(tipped.statusCode).toBe(200);
    expect(tipped.json().data.amountSats).toBe("2500");

    await app.inject({ method: "POST", url: `/api/payment-links/${id}/disable` });
    const stopped = await app.inject({ method: "POST", url: `/api/pay/links/${id}`, payload: {} });
    expect(stopped.statusCode).toBe(409);
  });
});

describe("merchant payouts", () => {
  it("does not broadcast an on-chain address and records a key transfer from the executor", async () => {
    const calls: string[] = [];
    setMerchantPayoutExecutor(async ({ destination, amountSats }) => {
      calls.push(`${destination}:${amountSats}`);
      return { transferHash: "a".repeat(64), explorerUrl: "https://signet.tachibtcscan.com/tx/aa", feeSats: "2", inputVtxoId: "b".repeat(64) };
    });
    const address = await app.inject({
      method: "POST",
      url: "/api/merchant/payouts",
      payload: { amountSats: "1000", destination: "tb1qexampleaddressforpayout00000" },
    });
    expect(address.statusCode).toBe(200);
    expect(address.json().executed).toBe(false);
    expect(address.json().data.status).toBe("not-sent");
    expect(address.json().data.simulation).toBe(false);
    expect(address.json().data.note).toMatch(/Nothing was broadcast/);
    expect(calls).toEqual([]);

    const key = "c".repeat(64);
    const sent = await app.inject({
      method: "POST",
      url: "/api/merchant/payouts",
      payload: { amountSats: "900", destination: key },
    });
    expect(sent.statusCode).toBe(200);
    expect(sent.json().data.status).toBe("sent");
    expect(sent.json().data.executed).toBe(true);
    expect(sent.json().simulation).toBe(false);
    expect(calls).toEqual([`${key}:900`]);

    const history = await app.inject({ method: "GET", url: "/api/merchant/payouts" });
    const statuses = history.json().data.map((row: { status: string }) => row.status);
    expect(statuses).toContain("sent");
    expect(statuses).toContain("not-sent");

    const balance = await app.inject({ method: "GET", url: "/api/merchant/balance" });
    expect(balance.statusCode).toBe(200);
    expect(balance.json().simulation).toBe(false);
    expect(balance.json().data.note).toMatch(/Connect your vault/);
  });
});

describe("webhook redelivery", () => {
  it("signs a delivery and sends it again", async () => {
    const bodies: string[] = [];
    setWebhookPoster(async (_url, body) => {
      bodies.push(body);
      return 204;
    });
    process.env.SATSLOOM_WEBHOOK_ALLOWED_ORIGINS = "https://hooks.example";
    process.env.SATSLOOM_WEBHOOK_SECRET = "hook-secret";
    const created = await app.inject({
      method: "POST",
      url: "/api/invoices",
      payload: { amountSats: "2100", memo: "hook", webhookUrl: "https://hooks.example/satsloom" },
    });
    expect(created.statusCode).toBe(200);
    let delivery: { id: string; status: number } | undefined;
    for (let i = 0; i < 20 && !delivery; i++) {
      const logs = await app.inject({ method: "GET", url: "/api/webhooks" });
      delivery = logs.json().data.find((row: { invoiceId: string; status: number }) => row.invoiceId === created.json().data.id && row.status === 204);
      if (!delivery) await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(delivery?.status).toBe(204);
    expect(JSON.stringify(bodies)).not.toContain("deliveryUrl");
    const signed = JSON.parse(bodies[0]);
    expect(signed.event).toBe("invoice.created");
    const again = await app.inject({ method: "POST", url: `/api/webhooks/${delivery!.id}/redeliver` });
    expect(again.statusCode).toBe(200);
    expect(again.json().data.status).toBe(204);
    expect(bodies.length).toBeGreaterThanOrEqual(2);
  });
});
