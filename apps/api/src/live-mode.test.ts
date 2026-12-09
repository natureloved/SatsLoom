import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * Live-mode split: with SATSLOOM_DEMO_MODE=false + NODE_ENV=production,
 * real routes work and simulation-only routes answer 503.
 *
 * The server reads its mode from the environment at import time, so this
 * file sets the production env first and imports the app dynamically. The
 * VERCEL=1 flag keeps the import from binding a port (the listen block is
 * skipped), so app.inject still works and the store stays ephemeral.
 */

const ORIGINAL_ENV = { ...process.env };

process.env.SATSLOOM_DEMO_MODE = "false";
process.env.NODE_ENV = "production";
process.env.VERCEL = "1";
process.env.SATSLOOM_ADMIN_TOKEN = "live-mode-test-token";
process.env.SATSLOOM_TACHI_FUND_ENABLED = "true";

vi.resetModules();
const { app } = await import("./server.js");

afterAll(async () => {
  await app.close();
  process.env = ORIGINAL_ENV;
});

const SIMULATION_503 = "Live payment execution is not configured; simulated payment endpoints are disabled";

async function createInvoice(amountSats = "5000") {
  const created = await app.inject({
    method: "POST",
    url: "/api/invoices",
    payload: { amountSats, memo: "live-mode test invoice" },
  });
  expect(created.statusCode).toBe(200);
  return created.json().data.id as string;
}

describe("live mode (DEMO_MODE=false, NODE_ENV=production)", () => {
  it("creates a real invoice, never labelled simulated", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/invoices",
      payload: { amountSats: "5000", memo: "live-mode test invoice" },
    });
    expect(created.statusCode).toBe(200);
    const body = created.json();
    expect(body.demo).toBe(false);
    expect(body.simulation).toBe(false);
    expect(body.data.id).toBeTruthy();
    const fetched = await app.inject({ method: "GET", url: `/api/invoices/${body.data.id}` });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json().data.simulation).toBe(false);
  });

  it("opens a real checkout session, never labelled simulated", async () => {
    const session = await app.inject({
      method: "POST",
      url: "/api/checkout/session",
      payload: { amountSats: "2500", memo: "live checkout" },
    });
    expect(session.statusCode).toBe(200);
    const body = session.json();
    expect(body.simulation).toBe(false);
    expect(body.data.simulation).toBe(false);
    expect(body.data.invoiceId).toBeTruthy();
  });

  it("refuses every simulation-only route with the same 503", async () => {
    const invoiceId = await createInvoice();
    const attempts: Array<{ method: "POST"; url: string }> = [
      { method: "POST", url: `/api/invoices/${invoiceId}/simulate-payment` },
      { method: "POST", url: `/api/invoices/${invoiceId}/select-route` },
      { method: "POST", url: `/api/invoices/${invoiceId}/invalidate-best-route` },
      { method: "POST", url: `/api/invoices/${invoiceId}/settle` },
      { method: "POST", url: `/api/invoices/${invoiceId}/refund` },
      { method: "POST", url: "/api/payouts" },
      { method: "POST", url: "/api/x402/agent-pay" },
    ];
    for (const attempt of attempts) {
      // Simulation routes are doubly gated in production: the admin token
      // gets past the write gate, then requireSimulation answers 503.
      const response = await app.inject({
        ...attempt,
        headers: { authorization: "Bearer live-mode-test-token" },
        payload: { amountSats: "100", invoiceId },
      });
      expect(response.statusCode).toBe(503);
      expect(response.json().data).toBeNull();
      expect(response.json().error).toBe(SIMULATION_503);
    }
  });

  it("reports Tachi settlement as the live payment execution in health", async () => {
    const health = await app.inject({ method: "GET", url: "/api/health" });
    expect(health.statusCode).toBe(200);
    const body = health.json();
    expect(body.demo).toBe(false);
    expect(body.data.paymentExecution).toBe("tachi-signet");
    expect(body.data.tachi.enabled).toBe(true);
    expect(body.data.tachi.network).toBe("signet");
    expect(body.data.tachi.routes).toEqual(["pay-instant", "pay-vault"]);
  });

  it("keeps the Tachi routes admin-gated in production", async () => {
    const invoiceId = await createInvoice();
    const noToken = await app.inject({
      method: "POST",
      url: `/api/tachi/invoices/${invoiceId}/pay-vault`,
      payload: {},
    });
    expect(noToken.statusCode).toBe(401);
    const withToken = await app.inject({
      method: "POST",
      url: `/api/tachi/invoices/${invoiceId}/pay-vault`,
      headers: { authorization: "Bearer live-mode-test-token" },
      payload: {},
    });
    // No merchant vault exists in this fresh store, so the request fails
    // at the vault check — proving the route is live-gated, not demo-gated.
    expect(withToken.statusCode).toBe(409);
    expect(withToken.json().error).toMatch("No merchant vault exists yet");
  });

  it("lets a checkout token pay one invoice and rejects it for another", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/invoices",
      payload: { amountSats: "2100", memo: "checkout token", orderId: "ord-live" },
    });
    const token = created.json().data.checkoutToken as string;
    const invoiceId = created.json().data.id as string;
    expect(token).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(created.json().data.checkoutUrl).toBe(`/#checkout/${invoiceId}/${token}`);
    const fetched = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(fetched.json().data.checkoutToken).toBeUndefined();
    expect(JSON.stringify(fetched.json())).not.toContain(token);

    const other = await createInvoice("900");
    const wrongInvoice = await app.inject({
      method: "POST",
      url: `/api/tachi/invoices/${other}/pay-instant`,
      headers: { authorization: `Checkout ${token}` },
      payload: {},
    });
    expect(wrongInvoice.statusCode).toBe(401);

    const withCheckout = await app.inject({
      method: "POST",
      url: `/api/tachi/invoices/${invoiceId}/pay-vault`,
      headers: { authorization: `Checkout ${token}` },
      payload: {},
    });
    expect(withCheckout.statusCode).toBe(409);
    expect(withCheckout.json().error).toMatch("No merchant vault exists yet");

    const listed = await app.inject({ method: "GET", url: "/api/invoices" });
    expect(listed.statusCode).toBe(401);
    const listedAsOperator = await app.inject({
      method: "GET",
      url: "/api/invoices",
      headers: { authorization: "Bearer live-mode-test-token" },
    });
    expect(listedAsOperator.statusCode).toBe(200);
    expect(listedAsOperator.json().data.invoices.some((row: { id: string }) => row.id === invoiceId)).toBe(true);
  });

  it("reports no merchant vault yet instead of a demo stub", async () => {
    const vault = await app.inject({ method: "GET", url: "/api/tachi/merchant-vault" });
    expect(vault.statusCode).toBe(404);
  });
});
