import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { app } from "./server.js";
import { extraCredits } from "./commerce.ts";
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
import { clearTachiPayInstantPayments, getTachiPayInstantPayment } from "./tachi-pay-instant.ts";
import {
  clearTachiPayVaultPayments,
  getTachiPayVaultPayment,
  type PublicTachiPayVaultPayment,
} from "./tachi-pay-vault.ts";

/**
 * Audit proofs (tranche-2 lifecycle mediums):
 * 1. Multi-deposit settlements orphaned every registered VTXO except
 *    the largest, so refund/payout selection saw only part of the
 *    balance. Every registered deposit is now a spendable credit.
 * 2. Deposit identity was txid-only, so a second vault output of the
 *    same transaction could never be claimed. Identity is txid:vout.
 *
 * Commerce state is deliberately not reset between tests: settled
 * invoice credits live on server aggregates across tests, and each
 * test spends exactly the VTXOs it creates (change 0), so the spent
 * list is what keeps earlier credits out of later selections.
 */

let tmpDir = "";

type Deposit = { txid: string; vout: number; amountSats: bigint };
type TransferArgs = {
  amountSats: bigint;
  recipientXOnlyHex: string;
  feeSats?: bigint;
  inputs?: Array<{ fundingTxid: string; fundingVout: number; vtxoId: string }>;
};

const state = {
  deposits: [] as Deposit[],
  transfers: [] as TransferArgs[],
  registrations: 0,
};

function merchantAdapter(): TachiAdapter {
  return {
    network: "signet",
    getExplorerUrl: (txid: string) => `https://signet.tachibtcscan.com/tx/${txid}`,
    createVault: async () => ({ id: "tb1p_stub_merchant_vault", address: "tb1p_stub_merchant_vault", csvDelay: 1008 }),
    getFundingAddress: () => "tb1q_stub_merchant_funding",
    getVaultXOnlyKey: () => "9".repeat(64),
    estimateTransferFeeSats: async () => 1n,
    listUnspentVtxos: async () => [],
    listConfirmedVaultDeposits: async () => state.deposits,
    registerDeposit: async () => {
      state.registrations += 1;
      const vtxoId = state.registrations.toString(16).padStart(64, "0");
      return {
        broadcastHash: `f${state.registrations}`.padStart(64, "0"),
        vtxoId,
        vtxo: { id: vtxoId },
        feeSats: 1n,
      };
    },
    transferToXOnlyKey: async (args: TransferArgs) => {
      state.transfers.push(args);
      return {
        transferHash: `e${state.transfers.length}`.padStart(64, "0"),
        recipientVtxoId: "2".repeat(64),
        changeVtxoId: null,
        changeVout: null,
        epoch: 60,
        feeSats: 1n,
        inputVtxoId: args.inputs?.[0]?.vtxoId,
        inputVtxoIds: args.inputs?.map((entry) => entry.vtxoId) ?? [],
      };
    },
  } as unknown as TachiAdapter;
}

beforeEach(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "satsloom-multi-deposit-"));
  process.env.SATSLOOM_TACHI_FUND_ENABLED = "true";
  process.env.SATSLOOM_TACHI_MERCHANT_VAULT_FILE = join(tmpDir, "merchant-vault.json");
  process.env.SATSLOOM_TACHI_CUSTOMER_VAULT_FILE = join(tmpDir, "customer-vault.json");
  process.env.SATSLOOM_TACHI_INSTANT_PAYMENTS_DIR = join(tmpDir, "instant");
  process.env.SATSLOOM_TACHI_PAY_VAULT_PAYMENTS_DIR = join(tmpDir, "vault-payments");
  process.env.SATSLOOM_TACHI_PAY_VAULT_POLL_MS = "10";
  process.env.SATSLOOM_TACHI_PAY_VAULT_DEADLINE_MS = "8000";
  state.deposits = [];
  state.transfers = [];
  clearMerchantVault();
  clearCustomerVault();
  clearTachiPayInstantPayments();
  clearTachiPayVaultPayments();
  setTachiMerchantVaultAdapterFactory(() => merchantAdapter());
  await ensureMerchantVault();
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function createInvoice(amountSats: string): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/invoices", payload: { amountSats } });
  expect(res.statusCode).toBe(200);
  return res.json().data.id as string;
}

async function startPayVault(invoiceId: string): Promise<string> {
  const res = await app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-vault`, payload: {} });
  expect(res.statusCode).toBe(202);
  // Let the first scan snapshot the (empty or pre-existing) baseline
  // before the test deposits land, so they are claimable new money.
  await sleep(60);
  return res.json().data.id as string;
}

async function waitForPayment(
  id: string,
  done: (payment: PublicTachiPayVaultPayment) => boolean,
): Promise<PublicTachiPayVaultPayment> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const payment = getTachiPayVaultPayment(id);
    if (!payment) throw new Error(`payment ${id} disappeared`);
    if (done(payment)) return payment;
    if (payment.status === "failed") throw new Error(`payment failed: ${payment.error}`);
    if (Date.now() >= deadline) throw new Error(`payment ${id} stuck at ${payment.status}/${payment.stage}`);
    await sleep(20);
  }
}

const waitPaid = (id: string) => waitForPayment(id, (payment) => payment.status === "paid");

function depositVtxoIds(payment: PublicTachiPayVaultPayment): string[] {
  return payment.deposits.map((deposit) => deposit.registration!.vtxoId);
}

async function payout(amountSats: string): Promise<TransferArgs> {
  const before = state.transfers.length;
  const res = await app.inject({
    method: "POST",
    url: "/api/merchant/payouts",
    payload: { amountSats, destination: "f".repeat(64) },
  });
  expect(res.statusCode).toBe(200);
  expect(res.json().data.status).toBe("sent");
  expect(state.transfers.length).toBe(before + 1);
  return state.transfers[state.transfers.length - 1];
}

describe("multi-deposit settlement credits and outpoint identity", () => {
  it("settles a 1,000-sat invoice from vout 0 (600) and vout 1 (400) of one tx, and payout selection totals the 1,000 balance", async () => {
    const invoiceId = await createInvoice("1000");
    const paymentId = await startPayVault(invoiceId);
    const txid = "a".repeat(64);
    state.deposits = [
      { txid, vout: 0, amountSats: 600n },
      { txid, vout: 1, amountSats: 400n },
    ];
    const done = await waitPaid(paymentId);
    expect(done.deposits.map((deposit) => [deposit.vout, deposit.amountSats])).toEqual([
      [0, "600"],
      [1, "400"],
    ]);
    const invoice = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(invoice.json().data.lifecycle).toBe("SETTLED");
    expect(invoice.json().data.amountReceivedSats).toBe("1000");

    // Both deposit VTXOs are spendable credits, not only the largest.
    const vtxoIds = depositVtxoIds(done);
    const recorded = extraCredits().filter((credit) => vtxoIds.includes(credit.vtxoId));
    expect(recorded.map((credit) => credit.amountSats).sort()).toEqual(["400", "600"]);

    // Payout of 999 + 1 fee can only be funded by both VTXOs together:
    // selection total equals the full 1,000-sat balance.
    const transfer = await payout("999");
    expect(transfer.amountSats).toBe(999n);
    expect(new Set(transfer.inputs?.map((entry) => entry.vtxoId))).toEqual(new Set(vtxoIds));
    expect(transfer.inputs?.map((entry) => entry.fundingVout).sort()).toEqual([0, 1]);
  });

  it("settles a second invoice from vout 1 of a tx whose vout 0 settled another invoice", async () => {
    const txid = "c".repeat(64);
    const firstInvoice = await createInvoice("5000");
    const firstPayment = await startPayVault(firstInvoice);
    state.deposits = [{ txid, vout: 0, amountSats: 5000n }];
    const firstDone = await waitPaid(firstPayment);
    expect(firstDone.deposits.map((deposit) => deposit.vout)).toEqual([0]);

    const secondInvoice = await createInvoice("3000");
    const secondPayment = await startPayVault(secondInvoice);
    // Same transaction, second output: claimed and consumed identity is
    // the outpoint, so vout 1 is not blocked by vout 0.
    state.deposits = [
      { txid, vout: 0, amountSats: 5000n },
      { txid, vout: 1, amountSats: 3000n },
    ];
    const secondDone = await waitPaid(secondPayment);
    expect(secondDone.deposits.map((deposit) => [deposit.txid, deposit.vout, deposit.amountSats]))
      .toEqual([[txid, 1, "3000"]]);
    const invoice = await app.inject({ method: "GET", url: `/api/invoices/${secondInvoice}` });
    expect(invoice.json().data.lifecycle).toBe("SETTLED");

    const transfer = await payout("7999");
    expect(new Set(transfer.inputs?.map((entry) => entry.vtxoId)))
      .toEqual(new Set([...depositVtxoIds(firstDone), ...depositVtxoIds(secondDone)]));
  });

  it("refunds a partial plus top-up invoice from the two deposit VTXOs alone, at the invoice amount", async () => {
    const invoiceId = await createInvoice("10000");
    const paymentId = await startPayVault(invoiceId);
    state.deposits = [{ txid: "1".repeat(64), vout: 0, amountSats: 6000n }];
    const partial = await waitForPayment(
      paymentId,
      (payment) => payment.status === "partial" && Boolean(payment.deposits[0]?.registration),
    );
    expect(partial.amountReceivedSats).toBe("6000");
    expect(partial.amountRemainingSats).toBe("4000");
    // The partial VTXO is already a spendable credit before settlement.
    expect(extraCredits().some((credit) => credit.vtxoId === partial.deposits[0].registration!.vtxoId)).toBe(true);

    // Top-up overpays by 1 so amount + fee is exactly covered by the
    // two deposit VTXOs (6,000 + 4,001 = 10,000 refund + 1 fee).
    state.deposits = [
      { txid: "1".repeat(64), vout: 0, amountSats: 6000n },
      { txid: "2".repeat(64), vout: 0, amountSats: 4001n },
    ];
    const done = await waitPaid(paymentId);
    const vtxoIds = depositVtxoIds(done);
    const recorded = extraCredits().filter((credit) => vtxoIds.includes(credit.vtxoId));
    expect(recorded.map((credit) => credit.amountSats).sort()).toEqual(["4001", "6000"]);

    const refund = await app.inject({
      method: "POST",
      url: `/api/invoices/${invoiceId}/refund`,
      payload: { destinationXOnly: "f".repeat(64) },
    });
    expect(refund.statusCode).toBe(200);
    expect(refund.json().data.executed).toBe(true);
    expect(state.transfers).toHaveLength(1);
    // Invoice amount, not the largest deposit (6,000), funded by both
    // deposit VTXOs and nothing else.
    expect(state.transfers[0].amountSats).toBe(10000n);
    expect(state.transfers[0].inputs?.map((entry) => entry.vtxoId)).toEqual(vtxoIds);
    const after = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(after.json().data.merchantStatus).toBe("Refunded");
  });

  it("keeps the partial deposit spendable when the remainder settles instantly", async () => {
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
      funding: { txid: "b".repeat(64), vout: 0, vtxoId: "b".repeat(64), amountSats: "50000" },
      topUp: null,
    }), { mode: 0o600 });
    setTachiCustomerVaultAdapterFactory(() => ({
      network: "signet",
      getExplorerUrl: (txid: string) => `https://signet.tachibtcscan.com/tx/${txid}`,
      createVault: async () => ({ id: CUSTOMER_VAULT_ADDRESS, address: CUSTOMER_VAULT_ADDRESS }),
      getVaultXOnlyKey: () => "a".repeat(64),
      transferToMerchantVault: async () => ({
        transferHash: "d".repeat(64),
        merchantVtxoId: "e".repeat(64),
        changeVtxoId: null,
        changeVout: null,
        epoch: 61,
        feeSats: 1n,
        inputVtxoId: "b".repeat(64),
      }),
    }) as unknown as TachiAdapter);
    await restoreCustomerVault();

    const invoiceId = await createInvoice("10000");
    const paymentId = await startPayVault(invoiceId);
    state.deposits = [{ txid: "3".repeat(64), vout: 2, amountSats: 6000n }];
    const partial = await waitForPayment(
      paymentId,
      (payment) => payment.status === "partial" && Boolean(payment.deposits[0]?.registration),
    );
    const partialVtxoId = partial.deposits[0].registration!.vtxoId;

    const started = await app.inject({
      method: "POST",
      url: `/api/tachi/invoices/${invoiceId}/pay-instant`,
      payload: {},
    });
    expect(started.statusCode).toBe(202);
    const instantId = started.json().data.id as string;
    const deadline = Date.now() + 5_000;
    for (;;) {
      const payment = getTachiPayInstantPayment(instantId);
      if (payment?.status === "paid") break;
      if (payment?.status === "failed" || Date.now() >= deadline) {
        throw new Error(`instant payment did not settle: ${payment?.status} ${payment?.error ?? ""}`);
      }
      await sleep(20);
    }
    const invoice = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(invoice.json().data.lifecycle).toBe("SETTLED");
    expect(invoice.json().data.amountReceivedSats).toBe("10000");
    expect(extraCredits().some((credit) => credit.vtxoId === partialVtxoId && credit.amountSats === "6000")).toBe(true);

    // 9,999 + 1 fee needs the partial VTXO and the instant VTXO together.
    const transfer = await payout("9999");
    expect(new Set(transfer.inputs?.map((entry) => entry.vtxoId)))
      .toEqual(new Set([partialVtxoId, "e".repeat(64)]));
  });
});
