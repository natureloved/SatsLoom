import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { app } from "./server.js";
import { CUSTOMER_VAULT_ADDRESS, clearCustomerVault, restoreCustomerVault, setTachiCustomerVaultAdapterFactory } from "./tachi-customer-vault.ts";
import { clearMerchantVault, ensureMerchantVault, setTachiMerchantVaultAdapterFactory, type TachiAdapter } from "./tachi-merchant-vault.ts";
import { clearTachiPayInstantPayments, getTachiPayInstantPayment, listTachiPayInstantPayments } from "./tachi-pay-instant.ts";
import { clearTachiPayVaultPayments, getTachiPayVaultPayment } from "./tachi-pay-vault.ts";
import { addExtraCredit, extraCredits, resetCommerce, spentVtxoIds } from "./commerce.ts";

let tmpDir = "";

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "satsloom-merchant-"));
  process.env.SATSLOOM_TACHI_FUND_ENABLED = "true";
  process.env.SATSLOOM_TACHI_MERCHANT_VAULT_FILE = join(tmpDir, "merchant-vault.json");
  process.env.SATSLOOM_TACHI_CUSTOMER_VAULT_FILE = join(tmpDir, "customer-vault.json");
  process.env.SATSLOOM_TACHI_INSTANT_PAYMENTS_DIR = join(tmpDir, "instant");
  process.env.SATSLOOM_TACHI_PAY_VAULT_PAYMENTS_DIR = join(tmpDir, "vault-payments");
  process.env.SATSLOOM_TACHI_PAY_VAULT_POLL_MS = "10";
  process.env.SATSLOOM_TACHI_PAY_VAULT_DEADLINE_MS = "1500";
  clearMerchantVault();
  clearCustomerVault();
  clearTachiPayInstantPayments();
  clearTachiPayVaultPayments();
  resetCommerce();
});

afterEach(() => {
  setTachiMerchantVaultAdapterFactory(null);
  setTachiCustomerVaultAdapterFactory(null);
  clearMerchantVault();
  clearCustomerVault();
  clearTachiPayInstantPayments();
  clearTachiPayVaultPayments();
  delete process.env.SATSLOOM_TACHI_FUND_ENABLED;
  rmSync(tmpDir, { recursive: true, force: true });
});

const MERCHANT_XONLY = "9".repeat(64);
const CUSTOMER_XONLY = "a".repeat(64);

function merchantAdapter(
  transfer?: (args: { amountSats: bigint; recipientXOnlyHex: string; feeSats?: bigint; inputs?: Array<{ fundingTxid: string; fundingVout: number; vtxoId: string }> }) => Promise<unknown>,
  feeSats = 2n,
): TachiAdapter {
  return {
    network: "signet",
    getExplorerUrl: (txid: string) => `https://signet.tachibtcscan.com/tx/${txid}`,
    createVault: async () => ({ id: "tb1p_stub_merchant_vault", address: "tb1p_stub_merchant_vault", csvDelay: 1008 }),
    getFundingAddress: () => "tb1q_stub_merchant_funding",
    getVaultXOnlyKey: () => MERCHANT_XONLY,
    estimateTransferFeeSats: async () => feeSats,
    listUnspentVtxos: async () => [{ id: "d".repeat(64), amountSats: 5000n }],
    listConfirmedVaultDeposits: async () => [{ txid: "b".repeat(64), amountSats: 10_000n }],
    registerDeposit: async () => ({ broadcastHash: "c".repeat(64), vtxoId: "d".repeat(64), vtxo: {}, feeSats: 1n }),
    transferToXOnlyKey: transfer ?? (async () => {
      throw new Error("refund transfer was not stubbed");
    }),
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

async function createInvoice(payload: Record<string, unknown>) {
  const res = await app.inject({ method: "POST", url: "/api/invoices", payload });
  expect(res.statusCode).toBe(200);
  return res.json();
}

describe("merchant invoices", () => {
  it("issues an invoice with order metadata and a checkout link the read API does not echo", async () => {
    const first = await createInvoice({ amountSats: "1500", memo: "latte", orderId: "1042", buyerEmail: "ada@example.com", redirectUrl: "https://shop.example/thanks" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await createInvoice({ amountSats: "2500", description: "croissant", orderId: "1043" });
    expect(first.data.orderId).toBe("1042");
    expect(first.data.buyerEmail).toBe("ada@example.com");
    expect(first.data.redirectUrl).toBe("https://shop.example/thanks");
    expect(first.data.merchantStatus).toBe("New");
    expect(first.data.checkoutUrl).toBe(`/#checkout/${first.data.id}/${first.data.checkoutToken}`);
    expect(first.data.paymentUrl).toBe(`/#checkout/${first.data.id}`);

    const fetched = await app.inject({ method: "GET", url: `/api/invoices/${first.data.id}` });
    expect(fetched.json().data.checkoutToken).toBeUndefined();
    expect(fetched.json().data.orderId).toBe("1042");
    expect(fetched.json().data.events.some((event: { type: string }) => event.type === "invoice.created")).toBe(true);

    const listed = await app.inject({ method: "GET", url: "/api/invoices?q=1042" });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().data.invoices.map((row: { id: string }) => row.id)).toEqual([first.data.id]);

    const newest = await app.inject({ method: "GET", url: "/api/invoices?status=New" });
    const ids = newest.json().data.invoices.map((row: { id: string }) => row.id);
    expect(ids.indexOf(second.data.id)).toBeLessThan(ids.indexOf(first.data.id));

    const badEmail = await app.inject({ method: "POST", url: "/api/invoices", payload: { amountSats: "100", buyerEmail: "not-an-email" } });
    expect(badEmail.statusCode).toBe(400);
    const badRedirect = await app.inject({ method: "POST", url: "/api/invoices", payload: { amountSats: "100", redirectUrl: "http://shop.example/x" } });
    expect(badRedirect.statusCode).toBe(400);
  });

  it("settles an instant Tachi payment into revenue, not the payout ledger, and refunds it on the ledger", async () => {
    // Screenshot scenario: the recorded VTXO holds exactly the invoice
    // amount (5,000) and cannot fund the fee alone; another spendable
    // VTXO must be combined with it in one multi-input refund.
    addExtraCredit({ vtxoId: "7".repeat(64), fundingTxid: "8".repeat(64), fundingVout: 1, amountSats: "17000" });
    setTachiMerchantVaultAdapterFactory(() => merchantAdapter(async (args) => {
      expect(args.recipientXOnlyHex).toBe(CUSTOMER_XONLY);
      expect(args.amountSats).toBe(5000n);
      expect(args.inputs?.map((entry) => entry.vtxoId)).toEqual(["d".repeat(64), "7".repeat(64)]);
      return {
        transferHash: "1".repeat(64),
        recipientVtxoId: "2".repeat(64),
        changeVtxoId: "3".repeat(64),
        changeVout: 1,
        epoch: 50,
        feeSats: 2n,
        inputVtxoId: "d".repeat(64),
        inputVtxoIds: ["d".repeat(64), "7".repeat(64)],
      };
    }));
    await ensureMerchantVault();
    await importCustomerVault();

    const created = await createInvoice({ amountSats: "5000", memo: "Order 1042", orderId: "1042" });
    const invoiceId = created.data.id as string;
    const started = await app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-instant`, payload: {} });
    expect(started.statusCode).toBe(202);
    const paymentId = started.json().data.id as string;

    let settledBody: any = null;
    for (let i = 0; i < 100; i++) {
      const payment = getTachiPayInstantPayment(paymentId);
      if (payment?.status === "paid" || payment?.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    for (let i = 0; i < 20; i++) {
      settledBody = (await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` })).json();
      if (settledBody.data.lifecycle === "SETTLED") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(settledBody.data.lifecycle).toBe("SETTLED");
    expect(settledBody.data.merchantStatus).toBe("Settled");
    expect(settledBody.data.settlement.simulation).toBe(false);
    expect(settledBody.data.settlement.routeId).toBe("tachi-pay-instant");
    expect(settledBody.data.events.some((event: { type: string; simulation: boolean }) => event.type === "invoice.settled" && event.simulation === false)).toBe(true);

    const overview = await app.inject({ method: "GET", url: "/api/overview" });
    expect(BigInt(overview.json().data.settledSats)).toBeGreaterThanOrEqual(5000n);
    expect(overview.json().simulation).toBe(false);
    // The demo pool pay-instant just spent from: 50,000 - 5,000 - 1 fee,
    // reported on the operator overview with its low-warning threshold.
    expect(overview.json().data.payInstantPool).toMatchObject({
      vaultPresent: true,
      usableSats: "44999",
      thresholdSats: "20000",
      low: false,
      needsTopUp: false,
    });
    const payouts = await app.inject({ method: "GET", url: "/api/payouts" });
    expect(payouts.json().data.some((row: { invoiceId?: string }) => row.invoiceId === invoiceId)).toBe(false);

    const refund = await app.inject({ method: "POST", url: `/api/invoices/${invoiceId}/refund`, payload: { reason: "wrong drink" } });
    expect(refund.statusCode).toBe(200);
    expect(refund.json().simulation).toBe(false);
    expect(refund.json().data.executed).toBe(true);
    expect(refund.json().data.method).toBe("tachi-transfer");
    expect(refund.json().data.explorerUrl).toContain("signet.tachibtcscan.com");
    expect(spentVtxoIds().has("d".repeat(64))).toBe(true);
    expect(spentVtxoIds().has("7".repeat(64))).toBe(true);
    // Change (5,000 + 17,000 - 5,000 - 2 fee) recorded as spendable.
    expect(extraCredits()).toEqual([
      { storeId: "legacy", vtxoId: "3".repeat(64), fundingTxid: "1".repeat(64), fundingVout: 1, amountSats: "16998" },
    ]);
    const after = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(after.json().data.merchantStatus).toBe("Refunded");
    expect(after.json().data.lifecycle).toBe("REFUNDED");

    const again = await app.inject({ method: "POST", url: `/api/invoices/${invoiceId}/refund`, payload: {} });
    expect(again.statusCode).toBe(200);
    expect(again.json().idempotent).toBe(true);
    expect(again.json().data.transferHash).toBe(refund.json().data.transferHash);
  });

  it("completes a refund at a 1,000-sat fee by combining past the dust change", async () => {
    // Audit proof: recorded VTXO 1,000 + another 1,500 sums to 2,500,
    // leaving 500 sats of dust change at fee 1,000 — the old fee=1 dust
    // check selected that set and the adapter rejected it. Selection at
    // the real fee must combine the 5,000 VTXO too and complete.
    addExtraCredit({ vtxoId: "7".repeat(64), fundingTxid: "8".repeat(64), fundingVout: 1, amountSats: "1500" });
    addExtraCredit({ vtxoId: "9".repeat(64), fundingTxid: "8".repeat(64), fundingVout: 2, amountSats: "5000" });
    setTachiMerchantVaultAdapterFactory(() => merchantAdapter(async (args) => {
      expect(args.amountSats).toBe(1000n);
      expect(args.feeSats).toBe(1000n);
      expect(args.inputs?.map((entry) => entry.vtxoId)).toEqual(["d".repeat(64), "7".repeat(64), "9".repeat(64)]);
      return {
        transferHash: "1".repeat(64),
        recipientVtxoId: "2".repeat(64),
        changeVtxoId: "3".repeat(64),
        changeVout: 1,
        epoch: 51,
        feeSats: 1000n,
        inputVtxoId: "d".repeat(64),
        inputVtxoIds: ["d".repeat(64), "7".repeat(64), "9".repeat(64)],
      };
    }, 1000n));
    await ensureMerchantVault();
    await importCustomerVault();
    const created = await createInvoice({ amountSats: "1000", memo: "Barbing" });
    const invoiceId = created.data.id as string;
    const started = await app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-instant`, payload: {} });
    expect(started.statusCode).toBe(202);
    const paymentId = started.json().data.id as string;
    for (let i = 0; i < 100; i++) {
      const payment = getTachiPayInstantPayment(paymentId);
      if (payment?.status === "paid" || payment?.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(getTachiPayInstantPayment(paymentId)?.status).toBe("paid");

    const refund = await app.inject({ method: "POST", url: `/api/invoices/${invoiceId}/refund`, payload: {} });
    expect(refund.statusCode).toBe(200);
    expect(refund.json().data.executed).toBe(true);
    expect(refund.json().data.feeSats).toBe("1000");
    // Change (1,000 + 1,500 + 5,000 - 1,000 - 1,000 fee) recorded.
    expect(extraCredits()).toEqual([
      { storeId: "legacy", vtxoId: "3".repeat(64), fundingTxid: "1".repeat(64), fundingVout: 1, amountSats: "5500" },
    ]);
  });

  it("does not mark a pay-to-vault invoice refunded when no ledger refund exists", async () => {
    setTachiMerchantVaultAdapterFactory(() => merchantAdapter());
    await ensureMerchantVault();
    const created = await createInvoice({ amountSats: "10000", memo: "drip", orderId: "1044" });
    const invoiceId = created.data.id as string;
    const started = await app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-vault`, payload: {} });
    expect(started.statusCode).toBe(202);
    const paymentId = started.json().data.id as string;
    for (let i = 0; i < 100; i++) {
      const payment = getTachiPayVaultPayment(paymentId);
      if (payment?.status === "paid" || payment?.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const invoice = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(invoice.json().data.lifecycle).toBe("SETTLED");
    const refund = await app.inject({ method: "POST", url: `/api/invoices/${invoiceId}/refund`, payload: { reason: "customer changed their mind" } });
    expect(refund.statusCode).toBe(409);
    expect(refund.json().executed).toBe(false);
    expect(refund.json().simulation).toBe(false);
    expect(refund.json().error).toMatch(/not refunded on the Tachi ledger/);
    const still = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(still.json().data.merchantStatus).toBe("Settled");
  });

  it("keeps a pre-existing underpayment unclaimed, unsettled and visible", async () => {
    setTachiMerchantVaultAdapterFactory(() => ({
      ...merchantAdapter(),
      listConfirmedVaultDeposits: async () => [{ txid: "e".repeat(64), amountSats: 4000n }],
    }) as unknown as TachiAdapter);
    await ensureMerchantVault();
    const created = await createInvoice({ amountSats: "10000", memo: "partial" });
    const invoiceId = created.data.id as string;
    const started = await app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-vault`, payload: {} });
    const paymentId = started.json().data.id as string;
    for (let i = 0; i < 80; i++) {
      const payment = getTachiPayVaultPayment(paymentId);
      if (payment?.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    const invoice = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(invoice.json().data.lifecycle).not.toBe("SETTLED");
    // The 4,000-sat deposit was already in the shared vault before this
    // watcher started, so it is not attributed to this invoice (it could
    // belong to anything): recorded as unmatched, never silently credited
    // or dropped. A partial that arrives after the watcher starts is
    // claimed instead (see tachi-pay-vault lifecycle tests). Expiry is no
    // longer extended by the watch, so the invoice is still New.
    expect(invoice.json().data.merchantStatus).toBe("New");
    expect(invoice.json().data.amountReceivedSats).toBe("0");
    expect(invoice.json().data.paymentExceptions).toEqual([]);
    const payment = invoice.json().data.payments.find((row: { id: string }) => row.id === paymentId);
    expect(payment.unmatchedDeposits[0].amountSats).toBe("4000");
    expect(payment.amountReceivedSats).toBe("0");
  });

  it("leaves the invoice settled when the Tachi refund transfer fails", async () => {
    setTachiMerchantVaultAdapterFactory(() => merchantAdapter(async () => {
      throw new Error("Daemon recommended fee 1000 sats exceeds the VTXO");
    }));
    await ensureMerchantVault();
    await importCustomerVault();
    const created = await createInvoice({ amountSats: "5000", orderId: "1045" });
    const invoiceId = created.data.id as string;
    const started = await app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-instant`, payload: {} });
    const paymentId = started.json().data.id as string;
    for (let i = 0; i < 100; i++) {
      const payment = getTachiPayInstantPayment(paymentId);
      if (payment?.status === "paid" || payment?.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const refund = await app.inject({ method: "POST", url: `/api/invoices/${invoiceId}/refund`, payload: {} });
    expect(refund.statusCode).toBe(409);
    expect(refund.json().executed).toBe(false);
    expect(refund.json().error).toMatch(/still Settled/);
    const invoice = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(invoice.json().data.merchantStatus).toBe("Settled");
  });

  it("answers concurrent pay-instant POSTs with one 202 and one 409 and exactly one payment", async () => {
    setTachiMerchantVaultAdapterFactory(() => merchantAdapter());
    await ensureMerchantVault();
    await importCustomerVault();
    // Hold the transfer open so the first payment is still in flight (invoice
    // still pending) when the second POST arrives.
    let releaseTransfer: () => void = () => {};
    const transferGate = new Promise<void>((resolve) => { releaseTransfer = resolve; });
    let transferCalls = 0;
    setTachiCustomerVaultAdapterFactory(() => ({
      ...customerAdapter(),
      transferToMerchantVault: async () => {
        transferCalls += 1;
        await transferGate;
        return {
          transferHash: "c".repeat(64),
          merchantVtxoId: "d".repeat(64),
          changeVtxoId: "f".repeat(64),
          changeVout: 1,
          epoch: 1976781,
          feeSats: 1n,
          inputVtxoId: "b".repeat(64),
        };
      },
    }) as unknown as TachiAdapter);
    clearCustomerVault();
    await restoreCustomerVault();
    const created = await createInvoice({ amountSats: "5000", orderId: "1046" });
    const invoiceId = created.data.id as string;
    const [first, second] = await Promise.all([
      app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-instant`, payload: {} }),
      app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-instant`, payload: {} }),
    ]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([202, 409]);
    const rejected = first.statusCode === 409 ? first : second;
    expect(rejected.json().error).toMatch(/already in flight/);
    const payments = listTachiPayInstantPayments().filter((p) => p.invoiceId === invoiceId);
    expect(payments).toHaveLength(1);
    releaseTransfer();
    for (let i = 0; i < 100; i++) {
      if (getTachiPayInstantPayment(payments[0].id)?.status === "paid") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(getTachiPayInstantPayment(payments[0].id)?.status).toBe("paid");
    expect(transferCalls).toBe(1);
  });
});
