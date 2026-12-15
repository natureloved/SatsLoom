import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { FixtureLightningBackend, LightningRail, PaymentCorrespondence, type PaymentRequest } from "@satsloom/rails";
import { app } from "./server.js";
import { resetCommerce } from "./commerce.ts";
import { IdempotencyReservations } from "./idempotency.ts";
import {
  reconcileLightningRequests,
  restoreLightningRequests,
  serializeLightningRequest,
} from "./lightning-requests.ts";
import { resetRateCache, setRateProvider, type BtcPrices } from "./rates.ts";
import { PersistentStore } from "./storage.ts";
import { WebhookOutbox } from "./webhook-outbox.ts";
import { setWebhookPoster } from "./webhook-poster.ts";

afterAll(async () => app.close());
afterEach(() => {
  resetCommerce();
  resetRateCache();
  setRateProvider(null);
  setWebhookPoster(null);
  delete process.env.SATSLOOM_WEBHOOK_ALLOWED_ORIGINS;
  delete process.env.SATSLOOM_WEBHOOK_SECRET;
  delete process.env.SATSLOOM_WEBHOOK_RETRY_BASE_MS;
});

const delayedPrices = async (): Promise<BtcPrices> => {
  await new Promise((resolve) => setTimeout(resolve, 60));
  return { usd: 100_000, ngn: 150_000_000, source: "test-feed", fallback: false, fetchedAt: new Date().toISOString() };
};

describe("lightning restart recovery", () => {
  it("restores the request and correspondence, then credits a payment settled while down", async () => {
    // The node is external state: it remembers the invoice across our restart.
    const backend = new FixtureLightningBackend();
    const rail = new LightningRail({ backend });
    const request = await rail.createRequest({ amountMsat: 5_000_000n, description: "restart test", expirySeconds: 600 });
    const invoiceId = "invoice-restart-1";

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "satsloom-reliability-"));
    try {
      const file = path.join(directory, "satsloom.json");
      const before = new PersistentStore(file);
      const loaded = before.load();
      const lightningRequests = new Map([[request.paymentHash, serializeLightningRequest(invoiceId, request)]]);
      before.flush(
        loaded.aggregates, loaded.quotes, loaded.transactions, loaded.refunds, loaded.payouts,
        [], loaded.webhookUrls, loaded.idempotencyRecords, 0n,
        { lightningRequests, webhookOutbox: [] },
      );

      // Payer settles while the API process is down.
      await backend.payInvoice(request.invoice);

      // Restart: fresh maps, state only from the persisted document.
      const restoredStore = new PersistentStore(file).load();
      const paymentRequests = new Map<string, PaymentRequest>();
      const correspondence = new PaymentCorrespondence();
      const restored = restoreLightningRequests(restoredStore.lightningRequests.values(), paymentRequests, correspondence);
      expect(restored).toHaveLength(1);
      expect(correspondence.paymentHashFor(invoiceId)).toBe(request.paymentHash);
      expect(correspondence.invoiceIdFor(request.paymentHash)).toBe(invoiceId);
      expect(paymentRequests.get(request.paymentHash)?.amountMsat).toBe(5_000_000n);

      let credited = false;
      const watched: string[] = [];
      await reconcileLightningRequests(restored, {
        isCredited: () => credited,
        observe: (id) => rail.observe(id),
        onPaid: async (observation) => {
          expect(observation.state).toBe("paid");
          const verdict = await rail.credit(paymentRequests.get(request.paymentHash)!);
          expect(verdict.credited).toBe(true);
          credited = true;
        },
        watch: (target) => watched.push(target.railRequestId),
      });
      expect(credited).toBe(true);
      expect(watched).toEqual([]);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("re-registers watches for unpaid restored requests", async () => {
    const backend = new FixtureLightningBackend();
    const rail = new LightningRail({ backend });
    const request = await rail.createRequest({ amountMsat: 1_000_000n, description: "watch test", expirySeconds: 600 });
    const restored = restoreLightningRequests(
      [serializeLightningRequest("invoice-watch-1", request)],
      new Map(),
      new PaymentCorrespondence(),
    );
    const watched: string[] = [];
    await reconcileLightningRequests(restored, {
      isCredited: () => false,
      observe: (id) => rail.observe(id),
      onPaid: async () => { throw new Error("must not credit an unpaid invoice"); },
      watch: (target) => watched.push(target.railRequestId),
    });
    expect(watched).toEqual([request.paymentHash]);
  });
});

describe("idempotency reservation", () => {
  it("joins concurrent duplicates, conflicts on a different body, and releases after failure", async () => {
    const reservations = new IdempotencyReservations();
    let produced = 0;
    const produce = async () => {
      produced += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { status: 200, body: { id: "one" } };
    };
    const remembered: unknown[] = [];
    const [a, b, conflict] = await Promise.all([
      reservations.run("scope:key", "hash-a", produce, (o) => remembered.push(o.body)),
      reservations.run("scope:key", "hash-a", produce, (o) => remembered.push(o.body)),
      reservations.run("scope:key", "hash-b", produce, (o) => remembered.push(o.body)),
    ]);
    expect(produced).toBe(1);
    expect(a).toEqual({ status: 200, body: { id: "one" } });
    expect(b).toEqual(a);
    expect(conflict).toBe("conflict");
    expect(remembered).toHaveLength(1);

    // A failed creation releases the key for a legitimate retry.
    const failed = await reservations.run("scope:key2", "hash", async () => ({ status: 400, body: {}, remember: false }), () => {});
    expect(failed).toMatchObject({ status: 400 });
    const retried = await reservations.run("scope:key2", "hash", produce, () => {});
    expect(retried).toMatchObject({ status: 200 });
  });

  it("creates exactly one invoice for concurrent duplicates on POST /api/invoices", async () => {
    setRateProvider(delayedPrices);
    const headers = { "idempotency-key": "concurrent-invoice-001" };
    const payload = { currency: "USD", amount: "2.50", memo: "concurrent" };
    const [a, b] = await Promise.all([
      app.inject({ method: "POST", url: "/api/invoices", headers, payload }),
      app.inject({ method: "POST", url: "/api/invoices", headers, payload }),
    ]);
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(b.json().data.id).toBe(a.json().data.id);
    expect(b.json().data.checkoutToken).toBe(a.json().data.checkoutToken);
  });

  it("creates exactly one invoice for concurrent duplicates on POST /api/pay/button", async () => {
    setRateProvider(delayedPrices);
    const key = await app.inject({ method: "POST", url: "/api/keys", payload: { label: "Button", scopes: ["invoices:write"] } });
    const secret = key.json().data.secret as string;
    const headers = { authorization: `Bearer ${secret}`, "idempotency-key": "concurrent-button-001" };
    const payload = { currency: "USD", amount: "2.50", description: "concurrent button" };
    const [a, b] = await Promise.all([
      app.inject({ method: "POST", url: "/api/pay/button", headers, payload }),
      app.inject({ method: "POST", url: "/api/pay/button", headers, payload }),
    ]);
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(b.json().data.invoiceId).toBe(a.json().data.invoiceId);
  });
});

describe("webhook outbox", () => {
  it("deduplicates by event and destination and dead-letters after the attempt budget", () => {
    const outbox = new WebhookOutbox();
    const entry = outbox.enqueue({
      id: "delivery-1",
      eventId: "event-1",
      invoiceId: "invoice-1",
      event: "invoice.settled",
      url: "https://hooks.example",
      deliveryUrl: "https://hooks.example/satsloom",
      payload: { invoiceId: "invoice-1" },
      timestamp: new Date().toISOString(),
    });
    expect(entry).not.toBeNull();
    const duplicate = outbox.enqueue({
      id: "delivery-2",
      eventId: "event-1",
      invoiceId: "invoice-1",
      event: "invoice.settled",
      url: "https://hooks.example",
      deliveryUrl: "https://hooks.example/satsloom",
      payload: { invoiceId: "invoice-1" },
      timestamp: new Date().toISOString(),
    });
    expect(duplicate).toBeNull();
    expect(outbox.entries).toHaveLength(1);

    let dead = false;
    for (let i = 0; i < 8; i += 1) dead = outbox.recordFailure(entry!, "receiver down", 503, 1);
    expect(dead).toBe(true);
    expect(entry!.status).toBe("dead");
    expect(entry!.attempts).toBe(8);
    expect(outbox.due(Date.now() + 60_000)).toEqual([]);
  });

  it("resumes pending deliveries from persisted state after a restart", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "satsloom-outbox-"));
    try {
      const file = path.join(directory, "satsloom.json");
      const outbox = new WebhookOutbox();
      const entry = outbox.enqueue({
        id: "delivery-restart",
        eventId: "event-restart",
        invoiceId: "invoice-9",
        event: "invoice.settled",
        url: "https://hooks.example",
        deliveryUrl: "https://hooks.example/satsloom",
        payload: { invoiceId: "invoice-9" },
        timestamp: new Date().toISOString(),
      })!;
      outbox.recordFailure(entry, "receiver down", 503, 1);
      entry.nextAttemptAt = new Date(Date.now() - 1000).toISOString();

      const store = new PersistentStore(file);
      const loaded = store.load();
      store.flush(
        loaded.aggregates, loaded.quotes, loaded.transactions, loaded.refunds, loaded.payouts,
        [], loaded.webhookUrls, loaded.idempotencyRecords, 0n,
        { lightningRequests: new Map(), webhookOutbox: outbox.entries },
      );

      const restored = new WebhookOutbox(new PersistentStore(file).load().webhookOutbox);
      const due = restored.due();
      expect(due).toHaveLength(1);
      expect(due[0].id).toBe("delivery-restart");
      expect(due[0].attempts).toBe(1);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("delivers eventually when the receiver comes back", async () => {
    let attempts = 0;
    setWebhookPoster(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("receiver down");
      return 204;
    });
    process.env.SATSLOOM_WEBHOOK_ALLOWED_ORIGINS = "https://hooks.example";
    process.env.SATSLOOM_WEBHOOK_SECRET = "test-secret";
    process.env.SATSLOOM_WEBHOOK_RETRY_BASE_MS = "10";
    const created = await app.inject({
      method: "POST",
      url: "/api/invoices",
      payload: { amountSats: "3100", memo: "outbox", webhookUrl: "https://hooks.example/satsloom" },
    });
    expect(created.statusCode).toBe(200);
    const invoiceId = created.json().data.id;
    let delivery: { status: number; attempts?: number; deliveryState?: string } | undefined;
    for (let i = 0; i < 100; i += 1) {
      const logs = await app.inject({ method: "GET", url: "/api/webhooks" });
      delivery = logs.json().data.find((row: { invoiceId: string }) => row.invoiceId === invoiceId);
      if (delivery?.deliveryState === "delivered") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(attempts).toBe(2);
    expect(delivery?.status).toBe(204);
    expect(delivery?.attempts).toBe(2);
    expect(delivery?.deliveryState).toBe("delivered");
  });
});

describe("persisted-state pruning", () => {
  it("prunes settled and long-expired lightning requests on reconcile, keeps recent ones", async () => {
    const backend = new FixtureLightningBackend();
    const rail = new LightningRail({ backend });
    const now = Math.floor(Date.now() / 1000);
    const old = now - 30 * 24 * 60 * 60;

    const settledOld = await rail.createRequest({ amountMsat: 1_000n, description: "settled old", expirySeconds: 600 });
    const expiredOld = await rail.createRequest({ amountMsat: 2_000n, description: "expired old", expirySeconds: 600 });
    const settledRecent = await rail.createRequest({ amountMsat: 3_000n, description: "settled recent", expirySeconds: 600 });
    // Backdate expiry for the two historical records.
    const restored = [
      { invoiceId: "inv-settled-old", request: { ...settledOld, expiresAt: old } },
      { invoiceId: "inv-expired-old", request: { ...expiredOld, expiresAt: old } },
      { invoiceId: "inv-settled-recent", request: settledRecent },
    ];
    const persisted = new Map(restored.map(({ invoiceId, request }) => [
      request.paymentHash,
      serializeLightningRequest(invoiceId, request),
    ]));
    const credited = new Set(["inv-settled-old", "inv-settled-recent"]);
    const watched: string[] = [];

    await reconcileLightningRequests(restored, {
      isCredited: (invoiceId) => credited.has(invoiceId),
      observe: async (railRequestId) => ({
        railRequestId,
        paymentHash: railRequestId,
        state: "expired" as const,
      }),
      onPaid: async () => true,
      watch: (target) => watched.push(target.railRequestId),
      prune: (paymentHash) => persisted.delete(paymentHash),
      nowSeconds: () => now,
    });

    expect(persisted.has(settledOld.paymentHash)).toBe(false);
    expect(persisted.has(expiredOld.paymentHash)).toBe(false);
    expect(persisted.has(settledRecent.paymentHash)).toBe(true);
    expect(watched).toEqual([]);
  });

  it("caps dead webhook outbox entries at 500 like delivered", () => {
    const outbox = new WebhookOutbox();
    for (let i = 0; i < 505; i += 1) {
      const entry = outbox.enqueue({
        id: `delivery-dead-${i}`,
        eventId: `event-dead-${i}`,
        invoiceId: "invoice-1",
        event: "invoice.settled",
        url: "https://hooks.example",
        deliveryUrl: "https://hooks.example/satsloom",
        payload: { invoiceId: "invoice-1" },
        timestamp: new Date().toISOString(),
      });
      expect(entry).not.toBeNull();
      for (let attempt = 0; attempt < 8; attempt += 1) {
        outbox.recordFailure(entry!, "receiver down", 503, 1);
      }
      expect(entry!.status).toBe("dead");
    }
    const dead = outbox.entries.filter((entry) => entry.status === "dead");
    expect(dead).toHaveLength(500);
    expect(dead[0].id).toBe("delivery-dead-5");
  });
});
