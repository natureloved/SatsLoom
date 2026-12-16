import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { app } from "./server.js";
import { LEGACY_STORE_ID, resetAccounts } from "./accounts.ts";
import { listPayInstantGrantAudit, resetPayInstantGrants } from "./pay-instant-grants.ts";
import { resetCommerce } from "./commerce.ts";
import {
  CUSTOMER_VAULT_ADDRESS,
  clearCustomerVault,
  restoreCustomerVault,
  setTachiCustomerVaultAdapterFactory,
} from "./tachi-customer-vault.ts";
import {
  clearMerchantVault,
  ensureMerchantVault,
  setTachiMerchantVaultAdapterFactory,
  type TachiAdapter,
} from "./tachi-merchant-vault.ts";
import {
  clearTachiPayInstantPayments,
  getTachiPayInstantPayment,
  listTachiPayInstantPayments,
  payInstantDemoAllowance,
  payInstantDemoRefusal,
  type TachiPayInstantPayment,
} from "./tachi-pay-instant.ts";

/**
 * Audit proof (2026-12-16 high): open registration must not turn
 * pay-instant into a self-service drain on the operator demo pool.
 * A registered store gets a small lifetime demo allowance (2,500 sats
 * per invoice and per store, 5,000 across all registered stores);
 * past it pay-instant is refused honestly, while the legacy operator
 * store still settles uncapped.
 */

const PASSWORD = "correct horse battery";
const X_ONLY = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const MERCHANT_XONLY = "9".repeat(64);
const CUSTOMER_XONLY = "a".repeat(64);

let tmpDir = "";

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "satsloom-allowance-"));
  process.env.SATSLOOM_TACHI_FUND_ENABLED = "true";
  process.env.SATSLOOM_TACHI_MERCHANT_VAULT_FILE = join(tmpDir, "merchant-vault.json");
  process.env.SATSLOOM_TACHI_CUSTOMER_VAULT_FILE = join(tmpDir, "customer-vault.json");
  process.env.SATSLOOM_TACHI_INSTANT_PAYMENTS_DIR = join(tmpDir, "instant");
  clearMerchantVault();
  clearCustomerVault();
  clearTachiPayInstantPayments();
  resetAccounts();
  resetCommerce();
  resetPayInstantGrants();
});

afterEach(() => {
  setTachiMerchantVaultAdapterFactory(null);
  setTachiCustomerVaultAdapterFactory(null);
  clearMerchantVault();
  clearCustomerVault();
  clearTachiPayInstantPayments();
  resetAccounts();
  resetCommerce();
  resetPayInstantGrants();
  delete process.env.SATSLOOM_TACHI_FUND_ENABLED;
  rmSync(tmpDir, { recursive: true, force: true });
});

function merchantAdapter(): TachiAdapter {
  return {
    network: "signet",
    getExplorerUrl: (txid: string) => `https://signet.tachibtcscan.com/tx/${txid}`,
    createVault: async () => ({ id: "tb1p_stub_merchant_vault", address: "tb1p_stub_merchant_vault", csvDelay: 1008 }),
    getFundingAddress: () => "tb1q_stub_merchant_funding",
    getVaultXOnlyKey: () => MERCHANT_XONLY,
  } as unknown as TachiAdapter;
}

function customerAdapter(): TachiAdapter {
  return {
    network: "signet",
    getExplorerUrl: (txid: string) => `https://signet.tachibtcscan.com/tx/${txid}`,
    createVault: async () => ({ id: CUSTOMER_VAULT_ADDRESS, address: CUSTOMER_VAULT_ADDRESS }),
    getVaultXOnlyKey: () => CUSTOMER_XONLY,
    transferToMerchantVault: async () => ({
      transferHash: "c".repeat(64),
      merchantVtxoId: "d".repeat(64),
      changeVtxoId: "f".repeat(64),
      changeVout: 1,
      epoch: 1976781,
      feeSats: 1n,
      inputVtxoId: "b".repeat(64),
    }),
  } as unknown as TachiAdapter;
}

async function importCustomerVault() {
  const now = new Date().toISOString();
  writeFileSync(join(tmpDir, "customer-vault.json"), JSON.stringify({
    version: 1,
    vault: {
      vaultAddress: CUSTOMER_VAULT_ADDRESS,
      fundingAddress: null,
      network: "signet",
      explorerUrl: "https://signet.tachibtcscan.com",
      createdAt: now,
      updatedAt: now,
    },
    mnemonic: "test customer mnemonic",
    vaultId: CUSTOMER_VAULT_ADDRESS,
    funding: { txid: "e".repeat(64), vout: 0, vtxoId: "b".repeat(64), amountSats: "50000" },
    topUp: null,
  }), { mode: 0o600 });
  setTachiCustomerVaultAdapterFactory(() => customerAdapter());
  await restoreCustomerVault();
}

async function registerStore(email: string) {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, password: PASSWORD, storeName: email.split("@")[0] },
  });
  expect(response.statusCode).toBe(201);
  const data = response.json().data;
  const headers = { authorization: `Bearer ${data.sessionToken}` };
  const connect = await app.inject({
    method: "POST",
    url: "/api/tachi/merchant-vault/connect",
    headers,
    payload: { xOnlyKey: X_ONLY },
  });
  expect(connect.statusCode).toBe(200);
  return { storeId: data.store.id as string, headers };
}

async function createInvoice(amountSats: string, headers?: Record<string, string>) {
  const response = await app.inject({
    method: "POST",
    url: "/api/invoices",
    headers,
    payload: { amountSats, memo: "allowance proof" },
  });
  expect(response.statusCode).toBe(200);
  return response.json().data as { id: string; checkoutToken: string; payInstantDemo: any };
}

async function payInstant(invoice: { id: string; checkoutToken: string }) {
  return app.inject({
    method: "POST",
    url: `/api/tachi/invoices/${invoice.id}/pay-instant`,
    headers: { authorization: `Checkout ${invoice.checkoutToken}` },
    payload: {},
  });
}

async function waitPaid(paymentId: string) {
  for (let i = 0; i < 100; i++) {
    const payment = getTachiPayInstantPayment(paymentId);
    if (payment?.status === "paid" || payment?.status === "failed") return payment;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return getTachiPayInstantPayment(paymentId);
}

describe("pay-instant demo allowance", () => {
  it("caps a registered store, refuses past the allowance, and legacy still settles", async () => {
    setTachiMerchantVaultAdapterFactory(() => merchantAdapter());
    await ensureMerchantVault();
    await importCustomerVault();
    const store = await registerStore("allowance@example.com");

    // Self-dealt oversized invoice: refused by the per-invoice cap,
    // no payment recorded, nothing spent from the pool.
    const big = await createInvoice("5000", store.headers);
    expect(big.payInstantDemo).toMatchObject({
      capped: true,
      perInvoiceCapSats: "2500",
      storeRemainingSats: "2500",
    });
    const refused = await payInstant(big);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toMatch(/capped at 2,500 sats per invoice/);
    expect(refused.json().error).toMatch(/Pay with Xverse/);
    expect(listTachiPayInstantPayments()).toHaveLength(0);

    // Within the allowance the demo still settles for a new store.
    const demo = await createInvoice("2500", store.headers);
    const started = await payInstant(demo);
    expect(started.statusCode).toBe(202);
    expect((await waitPaid(started.json().data.id))?.status).toBe("paid");
    const settled = await app.inject({ method: "GET", url: `/api/invoices/${demo.id}` });
    expect(settled.json().data.merchantStatus).toBe("Settled");
    expect(settled.json().data.payInstantDemo.storeRemainingSats).toBe("0");

    // A second self-dealt invoice past the allowance is refused.
    const second = await createInvoice("100", store.headers);
    const refusedSecond = await payInstant(second);
    expect(refusedSecond.statusCode).toBe(403);
    expect(refusedSecond.json().error).toMatch(/used its 2,500-sat instant demo allowance/);
    expect(listTachiPayInstantPayments()).toHaveLength(1);

    // The legacy operator store is uncapped and still settles 5,000.
    const legacy = await createInvoice("5000");
    expect(legacy.payInstantDemo.capped).toBe(false);
    const legacyStarted = await payInstant(legacy);
    expect(legacyStarted.statusCode).toBe(202);
    expect((await waitPaid(legacyStarted.json().data.id))?.status).toBe("paid");
  });

  it("counts in-flight payments so concurrent starts cannot race past the cap", async () => {
    await importCustomerVault();
    const store = await registerStore("race@example.com");
    const first = await createInvoice("2500", store.headers);
    const second = await createInvoice("2500", store.headers);
    const [a, b] = await Promise.all([payInstant(first), payInstant(second)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([202, 403]);
    const accepted = a.statusCode === 202 ? a : b;
    expect((await waitPaid(accepted.json().data.id))?.status).toBe("paid");
    expect(listTachiPayInstantPayments()).toHaveLength(1);
  });

  it("bounds all registered stores together and ignores failed payments", () => {
    const payment = (storeId: string, amountSats: string, extra: Partial<TachiPayInstantPayment> = {}) =>
      ({ storeId, amountSats, status: "paid", ...extra }) as TachiPayInstantPayment;
    const payments = [
      payment("store-a", "2500"),
      payment("store-b", "2500"),
      payment(LEGACY_STORE_ID, "30000"),
      payment("store-c", "2500", { status: "failed" }),
    ];
    // Global allowance exhausted by two stores; a third is refused
    // even though its own store allowance is untouched and its failed
    // payment did not count.
    expect(payInstantDemoAllowance("store-c", payments)).toMatchObject({
      storeUsedSats: "0",
      storeRemainingSats: "2500",
      globalRemainingSats: "0",
    });
    expect(payInstantDemoRefusal("store-c", 100n, payments)).toMatch(/shared instant demo allowance/);
    // Legacy never refused, whatever the amount.
    expect(payInstantDemoRefusal(LEGACY_STORE_ID, 1_000_000n, payments)).toBeNull();
    // A restart-interrupted payment still counts: it may have committed.
    const uncertain = [payment("store-a", "2500", { status: "failed", poolSpendUncertain: true })];
    expect(payInstantDemoRefusal("store-a", 100n, uncertain)).toMatch(/used its 2,500-sat/);
  });
});

describe("operator-approved pay-instant allowances", () => {
  async function grant(storeId: string, perInvoiceCapSats: string, lifetimeCapSats: string, headers?: Record<string, string>) {
    return app.inject({
      method: "PUT",
      url: `/api/operator/pay-instant-allowances/${storeId}`,
      headers,
      payload: { perInvoiceCapSats, lifetimeCapSats },
    });
  }

  it("grant raises the cap, unapproved stores keep defaults, self-grant is refused", async () => {
    setTachiMerchantVaultAdapterFactory(() => merchantAdapter());
    await ensureMerchantVault();
    await importCustomerVault();
    const trusted = await registerStore("trusted@example.com");
    const stranger = await registerStore("stranger@example.com");

    // A merchant session cannot raise its own cap.
    const selfGrant = await grant(trusted.storeId, "10000", "30000", trusted.headers);
    expect(selfGrant.statusCode).toBe(403);
    expect(selfGrant.json().error).toMatch(/cannot raise its own cap/);

    // Operator grants the trusted store 10,000 per invoice / 30,000 lifetime
    // (demo context is the local operator; production needs the token).
    const granted = await grant(trusted.storeId, "10000", "30000");
    expect(granted.statusCode).toBe(200);
    const row = granted.json().data.stores.find((entry: any) => entry.store.id === trusted.storeId);
    expect(row.allowance).toMatchObject({
      capped: true,
      approved: true,
      perInvoiceCapSats: "10000",
      storeAllowanceSats: "30000",
      storeRemainingSats: "30000",
      globalRemainingSats: null,
    });
    const strangerRow = granted.json().data.stores.find((entry: any) => entry.store.id === stranger.storeId);
    expect(strangerRow.allowance).toMatchObject({
      approved: false,
      perInvoiceCapSats: "2500",
      storeRemainingSats: "2500",
      globalRemainingSats: "5000",
    });

    // The 10,000-sat invoice that the shared cap refused now settles.
    const big = await createInvoice("10000", trusted.headers);
    expect(big.payInstantDemo).toMatchObject({ approved: true, storeRemainingSats: "30000" });
    const started = await payInstant(big);
    expect(started.statusCode).toBe(202);
    expect((await waitPaid(started.json().data.id))?.status).toBe("paid");

    // Remaining allowance is visible to the merchant on overview.
    const overview = await app.inject({ method: "GET", url: "/api/overview", headers: trusted.headers });
    expect(overview.json().data.payInstantDemo).toMatchObject({
      approved: true,
      storeUsedSats: "10000",
      storeRemainingSats: "20000",
    });
    expect(overview.json().data.payInstantPool).toBeNull();

    // Audit records who/when/old/new.
    const audit = listPayInstantGrantAudit();
    expect(audit[0]).toMatchObject({
      storeId: trusted.storeId,
      actor: "operator",
      previous: null,
      next: { perInvoiceCapSats: "10000", lifetimeCapSats: "30000" },
    });
    expect(audit[0].at).toBeTruthy();
  });

  it("validates caps and never promises more than the pool holds", async () => {
    await importCustomerVault(); // pool usable 50,000
    const store = await registerStore("bounds@example.com");
    expect((await grant(store.storeId, "0", "1000")).statusCode).toBe(400);
    expect((await grant(store.storeId, "5000", "1000")).statusCode).toBe(400);
    expect((await grant(store.storeId, "10000", "999999999")).statusCode).toBe(400);
    const overPool = await grant(store.storeId, "10000", "60000");
    expect(overPool.statusCode).toBe(400);
    expect(overPool.json().error).toMatch(/50,000 sats usable/);
    expect((await grant("store_missing", "1000", "1000")).statusCode).toBe(404);
    expect((await grant(LEGACY_STORE_ID, "1000", "1000")).statusCode).toBe(400);
  });

  it("approved spend does not eat the shared cap, race holds, revoke restores defaults", async () => {
    await importCustomerVault();
    const trusted = await registerStore("approved-race@example.com");
    const stranger = await registerStore("still-shared@example.com");
    expect((await grant(trusted.storeId, "10000", "10000")).statusCode).toBe(200);

    // Two concurrent 10,000 starts against a 10,000 lifetime grant:
    // exactly one is recorded, the other refused in the same run.
    const first = await createInvoice("10000", trusted.headers);
    const second = await createInvoice("10000", trusted.headers);
    const [a, b] = await Promise.all([payInstant(first), payInstant(second)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([202, 403]);
    const accepted = a.statusCode === 202 ? a : b;
    expect((await waitPaid(accepted.json().data.id))?.status).toBe("paid");

    // The stranger shared allowance is untouched by approved spend.
    const strangerInvoice = await createInvoice("2500", stranger.headers);
    expect(strangerInvoice.payInstantDemo).toMatchObject({
      approved: false,
      storeRemainingSats: "2500",
      globalRemainingSats: "5000",
    });

    // Revoke returns the store to shared defaults, audited.
    const revoked = await app.inject({
      method: "DELETE",
      url: `/api/operator/pay-instant-allowances/${trusted.storeId}`,
    });
    expect(revoked.statusCode).toBe(200);
    const row = revoked.json().data.stores.find((entry: any) => entry.store.id === trusted.storeId);
    expect(row.grant).toBeNull();
    expect(row.allowance.approved).toBe(false);
    expect(listPayInstantGrantAudit()[0].next).toBeNull();
  });

  it("pool protection refuses a payment the pool cannot cover", () => {
    const payments = [] as TachiPayInstantPayment[];
    // Grant exists via direct allowance math: unapproved store, pool 100.
    expect(payInstantDemoRefusal("store-a", 1000n, payments, 100n)).toMatch(/pool has 100 sats usable/);
    expect(payInstantDemoRefusal("store-a", 1000n, payments, 50000n)).toBeNull();
  });
});
