import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { app } from "./server.js";
import {
  clearMerchantVault,
  ensureMerchantVault,
  setTachiMerchantVaultAdapterFactory,
  type TachiAdapter,
} from "./tachi-merchant-vault.ts";
import {
  clearTachiPayVaultPayments,
  getTachiPayVaultPayment,
  listTachiPayVaultPayments,
  restoreTachiPayVaultPayments,
  retryTachiPayVaultPayment,
  selectDepositsToClaim,
  startTachiPayVaultPayment,
  tachiPayVaultPaymentsDir,
  type PublicTachiPayVaultPayment,
  type TachiPayVaultPayment,
} from "./tachi-pay-vault.ts";

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "satsloom-pay-vault-"));
  process.env.SATSLOOM_TACHI_FUND_ENABLED = "true";
  process.env.SATSLOOM_TACHI_MERCHANT_VAULT_FILE = join(tmpDir, "merchant-vault.json");
  process.env.SATSLOOM_TACHI_PAY_VAULT_PAYMENTS_DIR = join(tmpDir, "payments");
  process.env.SATSLOOM_TACHI_PAY_VAULT_POLL_MS = "10";
  process.env.SATSLOOM_TACHI_PAY_VAULT_DEADLINE_MS = "1500";
  clearMerchantVault();
  clearTachiPayVaultPayments();
});

afterEach(() => {
  setTachiMerchantVaultAdapterFactory(null);
  delete process.env.SATSLOOM_TACHI_FUND_ENABLED;
  delete process.env.SATSLOOM_TACHI_MERCHANT_VAULT_FILE;
  delete process.env.SATSLOOM_TACHI_PAY_VAULT_PAYMENTS_DIR;
  delete process.env.SATSLOOM_TACHI_PAY_VAULT_POLL_MS;
  delete process.env.SATSLOOM_TACHI_PAY_VAULT_DEADLINE_MS;
  clearMerchantVault();
  clearTachiPayVaultPayments();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

/** Waits until the payment reaches a terminal status, then returns it. */
async function waitForPayment(id: string, timeoutMs = 5_000): Promise<PublicTachiPayVaultPayment> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const payment = getTachiPayVaultPayment(id);
    if (!payment) throw new Error(`payment ${id} disappeared`);
    if (payment.status === "paid" || payment.status === "failed") return payment;
    if (Date.now() >= deadline) throw new Error(`payment ${id} did not finish in ${timeoutMs}ms (stage ${payment.stage})`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForStatus(id: string, status: string, timeoutMs = 5_000): Promise<PublicTachiPayVaultPayment> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const payment = getTachiPayVaultPayment(id);
    if (!payment) throw new Error(`payment ${id} disappeared`);
    if (payment.status === status) return payment;
    if (Date.now() >= deadline) throw new Error(`payment ${id} did not reach ${status} in ${timeoutMs}ms (status ${payment.status})`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

type StubOptions = {
  deposits?: Array<{ txid: string; amountSats: bigint }>;
  unspentVtxos?: Array<{ id: string; amountSats: bigint }>;
  register?: { broadcastHash: string; vtxoId: string; feeSats: bigint };
  registerFor?: (amountSats: bigint, call: number) => { broadcastHash: string; vtxoId: string; feeSats: bigint };
};

function stubAdapter(options: StubOptions = {}): {
  stub: TachiAdapter;
  state: {
    calls: string[];
    deposits: StubOptions["deposits"];
    unspentVtxos: Array<{ id: string; amountSats: bigint }>;
    registeredAmounts: bigint[];
  };
} {
  const state = {
    calls: [] as string[],
    deposits: options.deposits ?? [{ txid: "b".repeat(64), amountSats: 10_000n }],
    unspentVtxos: options.unspentVtxos ?? [],
    registeredAmounts: [] as bigint[],
  };
  const stub = {
    network: "signet",
    getExplorerUrl: (txid: string) => `https://signet.tachibtcscan.com/tx/${txid}`,
    createVault: async () => {
      state.calls.push("createVault");
      return { id: "tb1p_stub_merchant_vault", address: "tb1p_stub_merchant_vault", csvDelay: 1008 };
    },
    getFundingAddress: () => "tb1q_stub_merchant_funding",
    listConfirmedVaultDeposits: async () => {
      state.calls.push("listConfirmedVaultDeposits");
      return state.deposits ?? [];
    },
    listUnspentVtxos: async () => {
      state.calls.push("listUnspentVtxos");
      return state.unspentVtxos;
    },
    registerDeposit: async (_vaultId: string, amountSats: bigint) => {
      state.calls.push("registerDeposit");
      state.registeredAmounts.push(amountSats);
      const reg = options.registerFor
        ? options.registerFor(amountSats, state.registeredAmounts.length)
        : options.register ?? { broadcastHash: "c".repeat(64), vtxoId: "d".repeat(64), feeSats: 1n };
      return { broadcastHash: reg.broadcastHash, vtxoId: reg.vtxoId, vtxo: { id: reg.vtxoId }, feeSats: reg.feeSats };
    },
  };
  return { stub: stub as unknown as TachiAdapter, state };
}

async function createInvoice(amountSats = 10_000): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/invoices", payload: { amountSats } });
  expect(res.statusCode).toBe(200);
  return res.json().data.id as string;
}

describe("pay-to-vault merchant settlement", () => {
  it("watches for the exact-amount deposit, registers it, and settles with explorer links routed by layer", async () => {
    const { stub } = stubAdapter();
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    const settled: PublicTachiPayVaultPayment[] = [];
    const payment = startTachiPayVaultPayment("invoice-1", 10_000n, async (paid) => { settled.push(paid); });
    const done = await waitForPayment(payment.id);
    expect(done.status).toBe("paid");
    expect(done.stage).toBe("paid");
    expect(done.deposit?.txid).toBe("b".repeat(64));
    // The deposit is an L1 Bitcoin transaction: the mempool.space link is the
    // verifiable one (the Tachi explorer does not index L1 txs).
    expect(done.deposit?.bitcoinExplorerUrl).toBe(`https://mempool.space/signet/tx/${"b".repeat(64)}`);
    expect(done.registration?.broadcastHash).toBe("c".repeat(64));
    expect(done.registration?.vtxoId).toBe("d".repeat(64));
    expect(done.registration?.explorerUrl).toBe(`https://signet.tachibtcscan.com/tx/${"c".repeat(64)}`);
    expect(done.error).toBeNull();
    expect(settled).toHaveLength(1);
    expect(settled[0].id).toBe(payment.id);
    // The deposit is consumed, so a second invoice for the same amount cannot re-match it.
    const second = startTachiPayVaultPayment("invoice-2", 10_000n, null);
    const failed = await waitForPayment(second.id, 10_000);
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("No 10000-sat deposit reached the merchant vault");
  });

  it("refuses to start when no merchant vault exists", () => {
    expect(() => startTachiPayVaultPayment("invoice-1", 10_000n, null)).toThrow(/No merchant vault exists/);
  });

  it("rejects a second start for the same invoice while the first watcher is in flight", async () => {
    const { stub } = stubAdapter({ deposits: [] });
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    const payment = startTachiPayVaultPayment("invoice-inflight", 10_000n, null);
    expect(payment.status).toBe("watching");
    expect(() => startTachiPayVaultPayment("invoice-inflight", 10_000n, null)).toThrow(/already in flight/);
    expect(listTachiPayVaultPayments().filter((p) => p.invoiceId === "invoice-inflight")).toHaveLength(1);
  });

  it("answers concurrent pay-vault POSTs with one 202 and one 409, and blocks the instant rail meanwhile", async () => {
    const { stub } = stubAdapter({ deposits: [] });
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    const invoiceId = await createInvoice(10_000);
    const [first, second] = await Promise.all([
      app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-vault`, payload: {} }),
      app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-vault`, payload: {} }),
    ]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([202, 409]);
    const rejected = first.statusCode === 409 ? first : second;
    expect(rejected.json().error).toMatch(/already in flight/);
    expect(listTachiPayVaultPayments().filter((p) => p.invoiceId === invoiceId)).toHaveLength(1);
    // Cross-rail: the instant rail must not race the watching vault payment.
    const instant = await app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-instant`, payload: {} });
    expect(instant.statusCode).toBe(409);
    expect(instant.json().error).toMatch(/already in flight/);
  });

  it("fails verbatim when no deposit arrives within the deadline", async () => {
    const { stub } = stubAdapter({ deposits: [] });
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    const payment = startTachiPayVaultPayment("invoice-1", 10_000n, null);
    const done = await waitForPayment(payment.id, 10_000);
    expect(done.status).toBe("failed");
    expect(done.stage).toBe("awaiting-payment");
    expect(done.error).toContain("No 10000-sat deposit reached the merchant vault");
    expect(done.registration).toBeNull();
  });

  it("does not claim off-amount deposits that were already in the vault before the watcher started", async () => {
    const { stub } = stubAdapter({ deposits: [
      { txid: "e".repeat(64), amountSats: 9_999n },
      { txid: "f".repeat(64), amountSats: 10_001n },
    ] });
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    const payment = startTachiPayVaultPayment("invoice-1", 10_000n, null);
    const done = await waitForPayment(payment.id, 10_000);
    expect(done.status).toBe("failed");
    expect(done.deposit).toBeNull();
    expect(done.unmatchedDeposits?.map((deposit) => deposit.amountSats).sort()).toEqual(["10001", "9999"]);
    expect(done.error).toMatch(/recorded as unmatched and not claimed/);
    expect(done.amountReceivedSats).toBe("0");
  });

  it("fails loudly when the registration would attribute an older payment's VTXO", async () => {
    const { stub } = stubAdapter({
      unspentVtxos: [{ id: "d".repeat(64), amountSats: 10_000n }],
      // Empty broadcast hash: the adapter found an already-registered VTXO.
      register: { broadcastHash: "", vtxoId: "d".repeat(64), feeSats: 0n },
    });
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    const settled: PublicTachiPayVaultPayment[] = [];
    const payment = startTachiPayVaultPayment("invoice-1", 10_000n, async (paid) => { settled.push(paid); });
    const done = await waitForPayment(payment.id);
    expect(done.status).toBe("failed");
    expect(done.error).toContain("already registered in the merchant vault");
    expect(done.registration).toBeNull();
    expect(settled).toHaveLength(0);
  });

  it("accepts an empty-hash registration when the VTXO is new (crash-recovery case)", async () => {
    const { stub } = stubAdapter({
      unspentVtxos: [],
      register: { broadcastHash: "", vtxoId: "d".repeat(64), feeSats: 0n },
    });
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    const payment = startTachiPayVaultPayment("invoice-1", 10_000n, null);
    const done = await waitForPayment(payment.id);
    expect(done.status).toBe("paid");
    expect(done.registration?.vtxoId).toBe("d".repeat(64));
  });

  it("persists the payment and resumes it after a simulated restart", async () => {
    const { stub, state } = stubAdapter({ deposits: [] });
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    const settled: PublicTachiPayVaultPayment[] = [];
    const payment = startTachiPayVaultPayment("invoice-1", 10_000n, async (paid) => { settled.push(paid); });
    // The record is on disk, locked down, and holds no mnemonic.
    const dir = tachiPayVaultPaymentsDir();
    expect(readdirSync(dir)).toEqual([`${payment.id}.json`]);
    const file = join(dir, `${payment.id}.json`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toHaveProperty("payment.id", payment.id);

    // Simulate a restart: drop the in-memory map, restore from disk.
    clearTachiPayVaultPayments();
    clearMerchantVault();
    expect(getTachiPayVaultPayment(payment.id)).toBeNull();
    await ensureMerchantVault();
    const restored = restoreTachiPayVaultPayments(async (paid) => { settled.push(paid); });
    expect(restored.map((item) => item.id)).toContain(payment.id);
    const revived = getTachiPayVaultPayment(payment.id);
    expect(revived?.status).toBe("watching");
    expect(revived?.stage).toBe("awaiting-payment");

    // The deposit arrives after the restart; the resumed watcher settles it.
    state.deposits = [{ txid: "b".repeat(64), amountSats: 10_000n }];
    const done = await waitForPayment(payment.id);
    expect(done.status).toBe("paid");
    expect(settled).toHaveLength(1);
  });

  it("retries a failed payment from the stage it failed at", async () => {
    const { stub, state } = stubAdapter({ deposits: [] });
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    const payment = startTachiPayVaultPayment("invoice-1", 10_000n, null);
    const failed = await waitForPayment(payment.id, 10_000);
    expect(failed.status).toBe("failed");
    state.deposits = [{ txid: "b".repeat(64), amountSats: 10_000n }];
    const retried = retryTachiPayVaultPayment(payment.id, null);
    expect(retried?.status).toBe("watching");
    const done = await waitForPayment(payment.id);
    expect(done.status).toBe("paid");
    expect(() => retryTachiPayVaultPayment(payment.id, null)).toThrow(/only a failed payment can be retried/);
  });

  it("exposes the flow over HTTP and confirms the invoice on settlement", async () => {
    const { stub } = stubAdapter();
    setTachiMerchantVaultAdapterFactory(() => stub);
    const noVault = await app.inject({ method: "POST", url: "/api/tachi/invoices/no-such/pay-vault", payload: {} });
    expect(noVault.statusCode).toBe(404);

    const vaultRes = await app.inject({ method: "POST", url: "/api/tachi/merchant-vault", payload: {} });
    expect(vaultRes.statusCode).toBe(200);
    expect(vaultRes.json().data.vaultAddress).toBe("tb1p_stub_merchant_vault");

    const invoiceId = await createInvoice(10_000);
    const started = await app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-vault`, payload: {} });
    expect(started.statusCode).toBe(202);
    const paymentId = started.json().data.id as string;
    expect(started.json().data.vaultAddress).toBe("tb1p_stub_merchant_vault");

    const unknown = await app.inject({ method: "GET", url: `/api/tachi/invoices/${invoiceId}/pay-vault/no-such` });
    expect(unknown.statusCode).toBe(404);
    const done = await waitForPayment(paymentId);
    expect(done.status).toBe("paid");
    const polled = await app.inject({ method: "GET", url: `/api/tachi/invoices/${invoiceId}/pay-vault/${paymentId}` });
    expect(polled.statusCode).toBe(200);
    expect(polled.json().data.status).toBe("paid");

    // The invoice itself is confirmed, with the registration as its settlement.
    const invoice = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(invoice.json().data.status).toBe("confirmed");
    expect(invoice.json().data.lifecycle).toBe("SETTLED");
    expect(invoice.json().data.merchantStatus).toBe("Settled");
    expect(invoice.json().data.settlement.routeId).toBe("tachi-pay-vault");
    expect(invoice.json().data.settlement.status).toBe("settled");
    expect(invoice.json().data.settlement.txid).toBe("c".repeat(64));
    expect(invoice.json().data.settlement.vtxoId).toBe("d".repeat(64));
    expect(invoice.json().data.settlement.simulation).toBe(false);

    // A settled invoice cannot be paid again through the vault.
    const again = await app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-vault`, payload: {} });
    expect(again.statusCode).toBe(409);
  });

  it("refuses the pay-vault routes when the flow is not enabled", async () => {
    delete process.env.SATSLOOM_TACHI_FUND_ENABLED;
    const res = await app.inject({ method: "POST", url: "/api/tachi/merchant-vault", payload: {} });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toContain("SATSLOOM_TACHI_FUND_ENABLED=true");
  });
});

describe("pay-to-vault invoice lifecycle exceptions", () => {
  it("claims a partial deposit, exposes the remainder, and settles on top-up", async () => {
    const { stub, state } = stubAdapter({ deposits: [] });
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    const updates: PublicTachiPayVaultPayment[] = [];
    const settled: PublicTachiPayVaultPayment[] = [];
    const payment = startTachiPayVaultPayment("invoice-partial", 10_000n, {
      onSettled: async (paid) => { settled.push(paid); },
      onUpdate: async (updated) => { updates.push(updated); },
    });
    // Let the first scan set the baseline, then the partial lands.
    await new Promise((resolve) => setTimeout(resolve, 60));
    state.deposits = [{ txid: "1".repeat(64), amountSats: 4_000n }];
    const partial = await waitForStatus(payment.id, "partial");
    expect(partial.amountReceivedSats).toBe("4000");
    expect(partial.amountRemainingSats).toBe("6000");
    expect(partial.excessSats).toBe("0");
    expect(partial.exceptions).toEqual(["partial"]);
    expect(partial.deposits).toHaveLength(1);
    expect(partial.deposits[0].registration?.vtxoId).toBe("d".repeat(64));
    expect(updates.some((update) => update.exceptions.includes("partial"))).toBe(true);
    expect(settled).toHaveLength(0);

    state.deposits = [
      { txid: "1".repeat(64), amountSats: 4_000n },
      { txid: "2".repeat(64), amountSats: 6_000n },
    ];
    const done = await waitForPayment(payment.id);
    expect(done.status).toBe("paid");
    expect(done.amountReceivedSats).toBe("10000");
    expect(done.amountRemainingSats).toBe("0");
    expect(done.exceptions).toEqual([]);
    expect(done.deposits.map((deposit) => deposit.amountSats)).toEqual(["4000", "6000"]);
    expect(state.registeredAmounts).toEqual([4_000n, 6_000n]);
    expect(settled).toHaveLength(1);
  });

  it("settles an overpayment and records the excess instead of refusing it", async () => {
    const { stub, state } = stubAdapter({ deposits: [] });
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    const payment = startTachiPayVaultPayment("invoice-over", 10_000n, null);
    await new Promise((resolve) => setTimeout(resolve, 60));
    state.deposits = [{ txid: "3".repeat(64), amountSats: 12_500n }];
    const done = await waitForPayment(payment.id);
    expect(done.status).toBe("paid");
    expect(done.amountReceivedSats).toBe("12500");
    expect(done.excessSats).toBe("2500");
    expect(done.amountRemainingSats).toBe("0");
    expect(done.exceptions).toEqual(["overpaid"]);
    expect(state.registeredAmounts).toEqual([12_500n]);
  });

  it("settles a covering deposit after invoice expiry, flagged late", async () => {
    const { stub, state } = stubAdapter({ deposits: [] });
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    const payment = startTachiPayVaultPayment(
      "invoice-late", 10_000n, null, undefined, expiredAt,
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    state.deposits = [{ txid: "4".repeat(64), amountSats: 10_000n }];
    const done = await waitForPayment(payment.id);
    expect(done.status).toBe("paid");
    expect(done.late).toBe(true);
    expect(done.exceptions).toEqual(["late"]);
  });

  it("keeps a partial claim past the deadline, then settles late on retry top-up", async () => {
    const { stub, state } = stubAdapter({ deposits: [] });
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    const payment = startTachiPayVaultPayment(
      "invoice-partial-late", 10_000n, null, undefined, expiredAt,
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    state.deposits = [{ txid: "5".repeat(64), amountSats: 4_000n }];
    const failed = await waitForPayment(payment.id, 10_000);
    expect(failed.status).toBe("failed");
    expect(failed.exceptions).toEqual(["partial"]);
    expect(failed.amountReceivedSats).toBe("4000");
    expect(failed.error).toMatch(/Partial payment recorded: 4000 of 10000 sats/);
    expect(failed.deposits).toHaveLength(1);

    process.env.SATSLOOM_TACHI_PAY_VAULT_DEADLINE_MS = "5000";
    state.deposits = [
      { txid: "5".repeat(64), amountSats: 4_000n },
      { txid: "6".repeat(64), amountSats: 6_000n },
    ];
    retryTachiPayVaultPayment(payment.id, null);
    const done = await waitForPayment(payment.id);
    expect(done.status).toBe("paid");
    expect(done.exceptions).toEqual(["late"]);
    expect(done.deposits).toHaveLength(2);
  });

  it("never gives one deposit to two same-amount invoices", async () => {
    const { stub, state } = stubAdapter({
      deposits: [],
      registerFor: (_amount, call) => ({
        broadcastHash: String(call).repeat(64),
        vtxoId: String(call + 2).repeat(64),
        feeSats: 1n,
      }),
    });
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    const first = startTachiPayVaultPayment("invoice-collide-a", 10_000n, null);
    const second = startTachiPayVaultPayment("invoice-collide-b", 10_000n, null);
    await new Promise((resolve) => setTimeout(resolve, 60));
    state.deposits = [{ txid: "7".repeat(64), amountSats: 10_000n }];
    // Exactly one watcher claims it and pays; the other keeps waiting.
    const deadline = Date.now() + 5_000;
    let winner: PublicTachiPayVaultPayment | undefined;
    let loser: PublicTachiPayVaultPayment | undefined;
    for (;;) {
      const a = getTachiPayVaultPayment(first.id)!;
      const b = getTachiPayVaultPayment(second.id)!;
      if (a.status === "paid" || b.status === "paid") {
        winner = a.status === "paid" ? a : b;
        loser = a.status === "paid" ? b : a;
        break;
      }
      if (Date.now() >= deadline) throw new Error("neither colliding payment settled");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(winner.deposits.map((deposit) => deposit.txid)).toEqual(["7".repeat(64)]);
    expect(loser.status).toBe("watching");
    expect(loser.deposits).toHaveLength(0);
    expect(loser.amountReceivedSats).toBe("0");

    process.env.SATSLOOM_TACHI_PAY_VAULT_DEADLINE_MS = "5000";
    state.deposits = [
      { txid: "7".repeat(64), amountSats: 10_000n },
      { txid: "8".repeat(64), amountSats: 10_000n },
    ];
    const loserDone = await waitForPayment(loser.id);
    expect(loserDone.status).toBe("paid");
    expect(loserDone.deposits.map((deposit) => deposit.txid)).toEqual(["8".repeat(64)]);
  });

  it("flags a same-amount second deposit registration-blocked, keeps the claim, settles on retry", async () => {
    let blocked = false;
    const { stub, state } = stubAdapter({
      deposits: [],
      registerFor: (_amount, call) => blocked
        ? { broadcastHash: "", vtxoId: "d".repeat(64), feeSats: 0n }
        : { broadcastHash: "c".repeat(64), vtxoId: "d".repeat(64), feeSats: 1n },
    });
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    process.env.SATSLOOM_TACHI_PAY_VAULT_DEADLINE_MS = "5000";
    const payment = startTachiPayVaultPayment("invoice-blocked", 10_000n, null);
    await new Promise((resolve) => setTimeout(resolve, 60));
    state.deposits = [{ txid: "9".repeat(64), amountSats: 5_000n }];
    await waitForStatus(payment.id, "partial");
    // The first 5,000-sat VTXO is now unspent in the vault, so registering
    // the second 5,000-sat deposit hits the amount-keyed early return.
    state.unspentVtxos = [{ id: "d".repeat(64), amountSats: 5_000n }];
    blocked = true;
    state.deposits = [
      { txid: "9".repeat(64), amountSats: 5_000n },
      { txid: "a".repeat(64), amountSats: 5_000n },
    ];
    const failed = await waitForPayment(payment.id);
    expect(failed.status).toBe("failed");
    expect(failed.amountReceivedSats).toBe("10000");
    expect(failed.exceptions).toEqual(["registration-blocked"]);
    expect(failed.deposits).toHaveLength(2);
    expect(failed.deposits[1].registration).toBeNull();
    expect(failed.error).toMatch(/claimed to this invoice and recorded/);
    expect(failed.error).toMatch(/not lost/);

    // Merchant spends the blocking VTXO; retry registers and settles.
    state.unspentVtxos = [];
    blocked = false;
    retryTachiPayVaultPayment(payment.id, null);
    const done = await waitForPayment(payment.id);
    expect(done.status).toBe("paid");
    expect(done.exceptions).toEqual([]);
    expect(done.deposits[1].registration?.vtxoId).toBe("d".repeat(64));
  });

  it("selects deposits preferring exact cover, then least excess, then all partials", () => {
    const candidate = (txid: string, amountSats: bigint) => ({ txid, amountSats });
    expect(
      selectDepositsToClaim([candidate("a", 4_000n), candidate("b", 6_000n), candidate("c", 12_000n)], 10_000n)
        .map((deposit) => deposit.txid),
    ).toEqual(["a", "b"]);
    expect(
      selectDepositsToClaim([candidate("a", 15_000n), candidate("b", 11_000n)], 10_000n)
        .map((deposit) => deposit.txid),
    ).toEqual(["b"]);
    expect(
      selectDepositsToClaim([candidate("a", 1_000n), candidate("b", 2_000n)], 10_000n)
        .map((deposit) => deposit.txid),
    ).toEqual(["a", "b"]);
    expect(selectDepositsToClaim([candidate("a", 1_000n)], 0n)).toEqual([]);
  });

  it("exposes partial then overpaid state on the invoice API views", async () => {
    const { stub, state } = stubAdapter({ deposits: [] });
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    process.env.SATSLOOM_TACHI_PAY_VAULT_DEADLINE_MS = "8000";
    const invoiceId = await createInvoice(10_000);
    const started = await app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-vault`, payload: {} });
    expect(started.statusCode).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 60));
    state.deposits = [{ txid: "b1".repeat(32), amountSats: 4_000n }];

    const deadline = Date.now() + 5_000;
    let view: any;
    for (;;) {
      const res = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
      view = res.json().data;
      if (view.amountReceivedSats === "4000") break;
      if (Date.now() >= deadline) throw new Error(`invoice never showed partial: ${JSON.stringify(view)}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(view.merchantStatus).toBe("Processing");
    expect(view.amountRemainingSats).toBe("6000");
    expect(view.excessSats).toBe("0");
    expect(view.paymentExceptions).toEqual(["partial"]);

    state.deposits = [
      { txid: "b1".repeat(32), amountSats: 4_000n },
      { txid: "b2".repeat(32), amountSats: 8_000n },
    ];
    await waitForPayment(started.json().data.id);
    const settledRes = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    const settledView = settledRes.json().data;
    expect(settledView.merchantStatus).toBe("Settled");
    expect(settledView.amountReceivedSats).toBe("12000");
    expect(settledView.excessSats).toBe("2000");
    expect(settledView.paymentExceptions).toEqual(["overpaid"]);
    expect(settledView.settlement.excessSats).toBe("2000");
    expect(settledView.settlement.amountReceivedSats).toBe("12000");
  });

  it("settles late over HTTP when the covering deposit confirms after expiry", async () => {
    const { stub, state } = stubAdapter({ deposits: [] });
    setTachiMerchantVaultAdapterFactory(() => stub);
    await ensureMerchantVault();
    process.env.SATSLOOM_TACHI_PAY_VAULT_DEADLINE_MS = "8000";
    const created = await app.inject({
      method: "POST",
      url: "/api/invoices",
      payload: { amountSats: 10_000, expirySeconds: 1 },
    });
    expect(created.statusCode).toBe(200);
    const invoiceId = created.json().data.id as string;
    const started = await app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-vault`, payload: {} });
    expect(started.statusCode).toBe(202);
    // Baseline scan happens, the invoice expires, then the deposit confirms.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    state.deposits = [{ txid: "c1".repeat(32), amountSats: 10_000n }];
    const done = await waitForPayment(started.json().data.id);
    expect(done.status).toBe("paid");
    expect(done.exceptions).toEqual(["late"]);
    const res = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(res.json().data.merchantStatus).toBe("Settled");
    expect(res.json().data.paymentExceptions).toEqual(["late"]);
    expect(res.json().data.settlement.late).toBe(true);
  });
});
