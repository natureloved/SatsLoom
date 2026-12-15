import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CUSTOMER_VAULT_ADDRESS,
  clearCustomerVault,
  clearCustomerVaultFunding,
  getCustomerVaultFunding,
  restoreCustomerVault,
  setTachiCustomerVaultAdapterFactory,
} from "./tachi-customer-vault";
import { clearMerchantVault, ensureMerchantVault, setTachiMerchantVaultAdapterFactory } from "./tachi-merchant-vault";
import {
  clearTachiPayInstantPayments,
  getTachiPayInstantPayment,
  listTachiPayInstantPayments,
  restoreTachiPayInstantPayments,
  startTachiPayInstantPayment,
} from "./tachi-pay-instant";
import type { TachiAdapter } from "./tachi-adapter-interface";

/**
 * Instant payments settle into the merchant vault by an owner-signed Tachi
 * transfer, executed on the customer vault's adapter. The tests pin the
 * guarantees that matter when money is on the ledger: the payment record is
 * persisted before any broadcast, a failure is recorded verbatim (never a
 * fake success), and a payment interrupted by a restart is marked failed,
 * never resumed.
 */

const ORIGINAL_ENV = { ...process.env };

let dir: string;
let paymentsDir: string;

const MERCHANT_VAULT_ID = "tb1p_stub_merchant_vault";
const MERCHANT_XONLY_KEY = "9".repeat(64);
const FUNDING_TXID = "e".repeat(64);
const FUNDING_VTXO = "b".repeat(64);

function setTestDirs() {
  dir = join(tmpdir(), `satsloom-pay-instant-${process.pid}-${Math.random().toString(36).slice(2)}`);
  paymentsDir = join(dir, "instant-payments");
  mkdirSync(paymentsDir, { recursive: true, mode: 0o700 });
  process.env.SATSLOOM_TACHI_MERCHANT_VAULT_FILE = join(dir, "tachi-merchant-vault.json");
  process.env.SATSLOOM_TACHI_CUSTOMER_VAULT_FILE = join(dir, "tachi-customer-vault.json");
  process.env.SATSLOOM_TACHI_INSTANT_PAYMENTS_DIR = paymentsDir;
}

/** The customer vault's adapter: creates the experiment vault and pays from it. */
function customerStub(overrides: Record<string, unknown> = {}): TachiAdapter {
  const base: Record<string, unknown> = {
    createVault: async () => ({ id: CUSTOMER_VAULT_ADDRESS, address: CUSTOMER_VAULT_ADDRESS }),
    listUnspentVtxos: async () => [],
    getExplorerUrl: (hash: string) => `https://signet.tachibtcscan.com/tx/${hash}`,
    transferToMerchantVault: async (args: {
      vaultId: string;
      merchantXOnlyHex: string;
      amountSats: bigint;
      fundingTxid: string;
      fundingVout: number;
      vtxoId: string;
    }) => {
      expect(args.vaultId).toBe(CUSTOMER_VAULT_ADDRESS);
      expect(args.merchantXOnlyHex).toBe(MERCHANT_XONLY_KEY);
      expect(args.amountSats).toBe(5000n);
      expect(args.fundingTxid).toBe(FUNDING_TXID);
      expect(args.fundingVout).toBe(0);
      expect(args.vtxoId).toBe(FUNDING_VTXO);
      return {
        transferHash: "c".repeat(64),
        merchantVtxoId: "d".repeat(64),
        changeVtxoId: "f".repeat(64),
        changeVout: 1,
        epoch: 1976781,
        feeSats: 1n,
        inputVtxoId: FUNDING_VTXO,
      };
    },
  };
  return { ...base, ...overrides } as unknown as TachiAdapter;
}

function merchantStub(): TachiAdapter {
  return {
    createVault: async () => ({ id: MERCHANT_VAULT_ID, address: MERCHANT_VAULT_ID }),
    // The module calls getFundingAddress synchronously.
    getFundingAddress: () => "tb1q_stub_merchant_funding",
    getVaultXOnlyKey: () => MERCHANT_XONLY_KEY,
  } as unknown as TachiAdapter;
}

async function setupVaults() {
  setTachiMerchantVaultAdapterFactory(() => merchantStub());
  setTachiCustomerVaultAdapterFactory(() => customerStub());
  const merchant = await ensureMerchantVault();
  const now = new Date().toISOString();
  writeFileSync(
    join(dir, "tachi-customer-vault.json"),
    JSON.stringify({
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
      funding: { txid: FUNDING_TXID, vout: 0, vtxoId: FUNDING_VTXO, amountSats: "50000" },
      topUp: null,
    }),
    { mode: 0o600 },
  );
  await restoreCustomerVault();
  return merchant;
}

async function waitForPayment(paymentId: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const payment = getTachiPayInstantPayment(paymentId);
    if (payment && (payment.status === "paid" || payment.status === "failed")) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`payment ${paymentId} did not finish: ${JSON.stringify(getTachiPayInstantPayment(paymentId))}`);
}

beforeEach(() => {
  setTestDirs();
  clearMerchantVault();
  clearCustomerVault();
  clearTachiPayInstantPayments();
});

afterEach(() => {
  clearMerchantVault();
  clearCustomerVault();
  clearTachiPayInstantPayments();
  setTachiMerchantVaultAdapterFactory();
  setTachiCustomerVaultAdapterFactory();
  process.env = { ...ORIGINAL_ENV };
  rmSync(dir, { recursive: true, force: true });
});

describe("startTachiPayInstantPayment", () => {
  it("pays the invoice, records the transfer, and settles the invoice callback", async () => {
    await setupVaults();
    const onSettled = vi.fn();
    const payment = startTachiPayInstantPayment("inv-instant-1", 5000n, onSettled);
    expect(payment.status).toBe("paying");
    await waitForPayment(payment.id);
    const settled = getTachiPayInstantPayment(payment.id);
    expect(settled?.status).toBe("paid");
    expect(settled?.transfer?.hash).toBe("c".repeat(64));
    expect(settled?.transfer?.merchantVtxoId).toBe("d".repeat(64));
    expect(settled?.transfer?.epoch).toBe(1976781);
    expect(settled?.transfer?.feeSats).toBe("1");
    expect(settled?.error).toBeNull();
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled.mock.calls[0][0]).toMatchObject({ id: payment.id, status: "paid" });
    // The payment went to the merchant's x-only key, and the change VTXO
    // (owned by the customer key) is re-recorded as the next payment's
    // input — one top-up funds payments until its balance runs out.
    expect(settled?.merchantXOnlyKey).toBe(MERCHANT_XONLY_KEY);
    expect(getCustomerVaultFunding()).toMatchObject({
      txid: "c".repeat(64),
      vout: 1,
      vtxoId: "f".repeat(64),
      amountSats: "44999",
    });
  });

  it("rejects a second start for the same invoice while the first transfer is in flight", async () => {
    await setupVaults();
    let releaseTransfer: () => void = () => {};
    const transferGate = new Promise<void>((resolve) => { releaseTransfer = resolve; });
    let transferCalls = 0;
    setTachiCustomerVaultAdapterFactory(() =>
      customerStub({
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
            inputVtxoId: FUNDING_VTXO,
          };
        },
      }),
    );
    clearCustomerVault();
    await restoreCustomerVault();
    const payment = startTachiPayInstantPayment("inv-instant-inflight", 5000n, null);
    expect(payment.status).toBe("paying");
    // The invoice is still pending and the transfer has not settled: a second
    // start must be refused, not launch a second transfer on the same VTXO.
    expect(() => startTachiPayInstantPayment("inv-instant-inflight", 5000n, null)).toThrow(/already in flight/);
    expect(listTachiPayInstantPayments().filter((p) => p.invoiceId === "inv-instant-inflight")).toHaveLength(1);
    expect(readdirSync(paymentsDir).filter((name) => name.endsWith(".json"))).toHaveLength(1);
    releaseTransfer();
    await waitForPayment(payment.id);
    expect(getTachiPayInstantPayment(payment.id)?.status).toBe("paid");
    expect(transferCalls).toBe(1);
  });

  it("clears the funding mapping when a payment leaves no change", async () => {
    await setupVaults();
    setTachiCustomerVaultAdapterFactory(() =>
      customerStub({
        transferToMerchantVault: async () => ({
          transferHash: "c".repeat(64),
          merchantVtxoId: "d".repeat(64),
          changeVtxoId: null,
          changeVout: null,
          epoch: 1976781,
          feeSats: 1n,
          inputVtxoId: FUNDING_VTXO,
        }),
      }),
    );
    clearCustomerVault();
    await restoreCustomerVault();
    const payment = startTachiPayInstantPayment("inv-instant-no-change", 5000n, null);
    await waitForPayment(payment.id);
    expect(getTachiPayInstantPayment(payment.id)?.status).toBe("paid");
    expect(getCustomerVaultFunding()).toBeNull();
  });

  it("persists the payment record before the transfer broadcasts", async () => {
    await setupVaults();
    setTachiCustomerVaultAdapterFactory(() =>
      customerStub({
        transferToMerchantVault: async () => {
          // This runs inside the transfer call — the record must already be
          // on disk, in the paying state, before any broadcast happens.
          expect(existsSync(paymentsDir)).toBe(true);
          const files = readdirSync(paymentsDir).filter((name) => name.endsWith(".json"));
          expect(files.length).toBe(1);
          const record = JSON.parse(readFileSync(join(paymentsDir, files[0]), "utf8")) as {
            payment: { status: string };
          };
          expect(record.payment.status).toBe("paying");
          return {
            transferHash: "c".repeat(64),
            merchantVtxoId: "d".repeat(64),
            changeVtxoId: "f".repeat(64),
            changeVout: 1,
            epoch: 1976781,
            feeSats: 1n,
            inputVtxoId: FUNDING_VTXO,
          };
        },
      }),
    );
    // The factory swap above must take effect for the payment runner, so
    // re-restore the customer vault against the new factory.
    clearCustomerVault();
    await restoreCustomerVault();
    const payment = startTachiPayInstantPayment("inv-instant-2", 5000n, null);
    await waitForPayment(payment.id);
    expect(getTachiPayInstantPayment(payment.id)?.status).toBe("paid");
  });

  it("records a transfer failure verbatim and keeps the funding mapping", async () => {
    await setupVaults();
    setTachiCustomerVaultAdapterFactory(() =>
      customerStub({
        transferToMerchantVault: async () => {
          throw new Error("daemon rejected the transfer: mempool code 13");
        },
      }),
    );
    clearCustomerVault();
    await restoreCustomerVault();
    const payment = startTachiPayInstantPayment("inv-instant-3", 5000n, null);
    await waitForPayment(payment.id);
    const failed = getTachiPayInstantPayment(payment.id);
    expect(failed?.status).toBe("failed");
    expect(failed?.error).toMatch(/daemon rejected the transfer: mempool code 13/);
    expect(getCustomerVaultFunding()).toMatchObject({ vtxoId: FUNDING_VTXO });
  });

  it("fails loudly when the customer vault has never been topped up", async () => {
    await setupVaults();
    clearCustomerVaultFunding();
    const payment = startTachiPayInstantPayment("inv-instant-4", 5000n, null);
    await waitForPayment(payment.id);
    const failed = getTachiPayInstantPayment(payment.id);
    expect(failed?.status).toBe("failed");
    expect(failed?.error).toMatch(/no spendable VTXO/i);
  });
});

describe("restoreTachiPayInstantPayments", () => {
  it("marks an interrupted payment failed and never resumes it", () => {
    const onSettled = vi.fn();
    const paymentId = "interrupted-payment";
    const now = new Date().toISOString();
    writeFileSync(
      join(paymentsDir, `${paymentId}.json`),
      JSON.stringify({
        version: 1,
        payment: {
          id: paymentId,
          invoiceId: "inv-interrupted",
          merchantId: "merchant-demo",
          amountSats: "5000",
          vaultAddress: MERCHANT_VAULT_ID,
          merchantXOnlyKey: MERCHANT_XONLY_KEY,
          customerVaultAddress: CUSTOMER_VAULT_ADDRESS,
          status: "paying",
          stage: "transferring",
          network: "signet",
          explorerUrl: "https://signet.tachibtcscan.com",
          transfer: null,
          error: null,
          createdAt: now,
          updatedAt: now,
        },
      }),
      { mode: 0o600 },
    );
    const restored = restoreTachiPayInstantPayments(onSettled);
    expect(restored).toHaveLength(1);
    expect(restored[0].status).toBe("failed");
    expect(restored[0].error).toMatch(/restart/i);
    const payment = getTachiPayInstantPayment(paymentId);
    expect(payment?.status).toBe("failed");
    expect(onSettled).not.toHaveBeenCalled();
  });
});
