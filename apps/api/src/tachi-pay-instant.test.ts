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
  payInstantDemoAllowance,
  restoreTachiPayInstantPayments,
  setReconcileDelayForTests,
  setReconcileTerminalAfterForTests,
  startTachiPayInstantPayment,
} from "./tachi-pay-instant";
import { TransferRejectedError, type TachiAdapter } from "@satsloom/tachi-adapter";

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
    listOwnerVtxos: async () => [{ id: FUNDING_VTXO, amountSats: 50000n }],
    getAccountNonce: async () => 7n,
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

describe("transfer reconciliation", () => {
  const BROADCAST = {
    transferHash: "c".repeat(64),
    recipientXOnlyHex: MERCHANT_XONLY_KEY,
    senderXOnlyHex: "a".repeat(64),
    amountSats: "5000",
    changeSats: "44999",
    feeSats: "1",
    inputVtxoIds: [FUNDING_VTXO],
    priorRecipientIds: [],
    priorSenderIds: [FUNDING_VTXO],
    broadcastAt: new Date().toISOString(),
    accountNonce: "7",
  };
  const FINISHED = {
    transferHash: BROADCAST.transferHash,
    recipientVtxoId: "d".repeat(64),
    changeVtxoId: "f".repeat(64),
    changeVout: 1,
    epoch: 7,
    feeSats: 1n,
    inputVtxoId: FUNDING_VTXO,
    inputVtxoIds: [FUNDING_VTXO],
  };
  const timeoutAfterBroadcast = async (args: { onBroadcast?: (b: typeof BROADCAST) => void }) => {
    args.onBroadcast?.(BROADCAST);
    throw new Error("timed out waiting for commit");
  };
  async function useStub(overrides: Record<string, unknown>) {
    setTachiCustomerVaultAdapterFactory(() => customerStub(overrides));
    clearCustomerVault();
    await restoreCustomerVault();
  }
  beforeEach(() => setReconcileDelayForTests(5));
  afterEach(() => {
    setReconcileDelayForTests(null);
    setReconcileTerminalAfterForTests(null);
  });

  it("settles a transfer that commits after the wait timed out, and moves the pool on", async () => {
    await setupVaults();
    let reads = 0;
    await useStub({
      transferToMerchantVault: timeoutAfterBroadcast,
      finishTransfer: async () => {
        reads += 1;
        if (reads < 3) throw new Error("not indexed yet");
        return FINISHED;
      },
    });
    const onSettled = vi.fn();
    const payment = startTachiPayInstantPayment("inv-late", 5000n, onSettled);
    await waitForPayment(payment.id);
    const settled = getTachiPayInstantPayment(payment.id);
    expect(settled?.status).toBe("paid");
    expect(settled).not.toHaveProperty("broadcast");
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(getCustomerVaultFunding()).toMatchObject({ vtxoId: "f".repeat(64), amountSats: "44999" });
  });

  it("fails a definitively rejected transfer and keeps the pool coin", async () => {
    await setupVaults();
    await useStub({
      transferToMerchantVault: timeoutAfterBroadcast,
      finishTransfer: async () => { throw new TransferRejectedError("rejected, code 7"); },
    });
    const payment = startTachiPayInstantPayment("inv-rejected", 5000n, null);
    await waitForPayment(payment.id);
    expect(getTachiPayInstantPayment(payment.id)?.status).toBe("failed");
    expect(getCustomerVaultFunding()).toMatchObject({ vtxoId: FUNDING_VTXO });
  });

  it("fails a thrown SDK daemon-code rejection instead of reconciling forever", async () => {
    await setupVaults();
    const sdkRejection = Object.assign(
      new Error("waitForTachiTxCommit: tx CCC failed on the daemon (state=failed, code=7): rejected"),
      { name: "VtxoBroadcastError", tendermintCode: 7, tendermintLog: "rejected" },
    );
    await useStub({
      transferToMerchantVault: timeoutAfterBroadcast,
      finishTransfer: async () => { throw sdkRejection; },
    });
    const payment = startTachiPayInstantPayment("inv-sdk-rejected", 5000n, null);
    await waitForPayment(payment.id);
    expect(getTachiPayInstantPayment(payment.id)?.status).toBe("failed");
    expect(getCustomerVaultFunding()).toMatchObject({ vtxoId: FUNDING_VTXO });
  });

  it("keeps a timeout pending and persists the pre-broadcast hash", async () => {
    await setupVaults();
    await useStub({
      transferToMerchantVault: async (args: { onBroadcast?: (b: typeof BROADCAST) => void }) => {
        args.onBroadcast?.(BROADCAST);
        throw Object.assign(
          new Error("broadcast to https://rpc-signet.tachibtc.com/tachi_txBroadcastSync failed: fetch failed"),
          { name: "VtxoBroadcastError" },
        );
      },
      finishTransfer: async () => { throw new Error("daemon unreachable"); },
    });
    const payment = startTachiPayInstantPayment("inv-prehash", 5000n, null);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const live = getTachiPayInstantPayment(payment.id);
    expect(live?.status).toBe("paying");
    const persisted = JSON.parse(readFileSync(join(paymentsDir, `${payment.id}.json`), "utf8")) as {
      payment: { broadcast?: { transferHash: string }; status: string };
    };
    expect(persisted.payment.status).toBe("paying");
    expect(persisted.payment.broadcast?.transferHash).toBe(BROADCAST.transferHash);
  });

  it("terminates a never-indexed broadcast after proof and lets a new payment start", async () => {
    await setupVaults();
    setReconcileTerminalAfterForTests(0);
    let sends = 0;
    const staleBroadcast = {
      ...BROADCAST,
      broadcastAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString(),
    };
    await useStub({
      transferToMerchantVault: async (args: { onBroadcast?: (b: typeof BROADCAST) => void }) => {
        sends += 1;
        if (sends === 1) {
          args.onBroadcast?.(staleBroadcast);
          throw new Error("broadcast connection dropped before the daemon received it");
        }
        return {
          transferHash: "e".repeat(64),
          merchantVtxoId: "d".repeat(64),
          changeVtxoId: "f".repeat(64),
          changeVout: 1,
          epoch: 8,
          feeSats: 1n,
          inputVtxoId: FUNDING_VTXO,
        };
      },
      finishTransfer: async () => { throw new Error("transfer hash not indexed"); },
      listOwnerVtxos: async () => [{ id: FUNDING_VTXO, amountSats: 50000n }],
      getAccountNonce: async () => 7n,
    });
    const firstSettled = vi.fn();
    const stuck = startTachiPayInstantPayment("inv-never-indexed", 5000n, firstSettled);
    await waitForPayment(stuck.id);
    const terminated = getTachiPayInstantPayment(stuck.id);
    expect(terminated?.status).toBe("failed");
    expect(terminated?.poolSpendUncertain).toBe(true);
    expect(terminated?.confirmationDelayed).toBe(false);
    expect(terminated?.error).toMatch(/input VTXO is still unspent.*nonce unused/i);
    expect(firstSettled).not.toHaveBeenCalled();
    expect(getCustomerVaultFunding()).toMatchObject({ vtxoId: FUNDING_VTXO });

    const nextSettled = vi.fn();
    const next = startTachiPayInstantPayment("inv-after-terminal", 5000n, nextSettled);
    await waitForPayment(next.id);
    expect(getTachiPayInstantPayment(next.id)?.status).toBe("paid");
    expect(nextSettled).toHaveBeenCalledTimes(1);
    expect(sends).toBe(2);
  });

  it("does not terminate when the nonce proof shows the envelope may have landed", async () => {
    await setupVaults();
    setReconcileTerminalAfterForTests(0);
    const staleBroadcast = {
      ...BROADCAST,
      broadcastAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString(),
    };
    await useStub({
      transferToMerchantVault: async (args: { onBroadcast?: (b: typeof BROADCAST) => void }) => {
        args.onBroadcast?.(staleBroadcast);
        throw new Error("timed out waiting for commit");
      },
      finishTransfer: async () => { throw new Error("transfer hash not indexed"); },
      listOwnerVtxos: async () => [{ id: FUNDING_VTXO, amountSats: 50000n }],
      getAccountNonce: async () => 8n,
    });
    const payment = startTachiPayInstantPayment("inv-nonce-consumed", 5000n, null);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(getTachiPayInstantPayment(payment.id)?.status).toBe("paying");
    expect(() => startTachiPayInstantPayment("inv-still-paused", 5000n, null)).toThrow(/paused/);
  });

  it("terminates an old broadcast record without nonce metadata after stable proof", async () => {
    await setupVaults();
    setReconcileTerminalAfterForTests(0);
    await useStub({
      finishTransfer: async () => { throw new Error("transfer hash not indexed"); },
      listOwnerVtxos: async () => [{ id: FUNDING_VTXO, amountSats: 50000n }],
      getAccountNonce: async () => 7n,
    });
    const createdAt = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    const { broadcastAt: _broadcastAt, accountNonce: _accountNonce, ...legacyBroadcast } = BROADCAST;
    writeFileSync(join(paymentsDir, "legacy-stuck.json"), JSON.stringify({
      version: 1,
      payment: {
        id: "legacy-stuck", invoiceId: "inv-legacy-stuck", merchantId: "m", amountSats: "5000",
        vaultAddress: MERCHANT_VAULT_ID, merchantXOnlyKey: MERCHANT_XONLY_KEY,
        customerVaultAddress: CUSTOMER_VAULT_ADDRESS, status: "paying", stage: "transferring",
        network: "signet", explorerUrl: "", transfer: null, error: null,
        broadcast: legacyBroadcast, createdAt, updatedAt: createdAt,
      },
    }));
    restoreTachiPayInstantPayments(null);
    await waitForPayment("legacy-stuck");
    expect(getTachiPayInstantPayment("legacy-stuck")).toMatchObject({
      status: "failed",
      poolSpendUncertain: true,
      confirmationDelayed: false,
    });
  });

  it("pauses new payments while an earlier transfer is unconfirmed", async () => {
    await setupVaults();
    await useStub({
      transferToMerchantVault: timeoutAfterBroadcast,
      finishTransfer: async () => { throw new Error("daemon unreachable"); },
    });
    startTachiPayInstantPayment("inv-stuck", 5000n, null);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(() => startTachiPayInstantPayment("inv-next", 5000n, null)).toThrow(/paused/);
  });

  it("resumes a broadcast transfer after a restart without sending again", async () => {
    await setupVaults();
    let sends = 0;
    await useStub({
      transferToMerchantVault: async () => { sends += 1; throw new Error("must not send"); },
      finishTransfer: async () => FINISHED,
    });
    const now = new Date().toISOString();
    writeFileSync(join(paymentsDir, "resume.json"), JSON.stringify({
      version: 1,
      payment: {
        id: "resume", invoiceId: "inv-resume", merchantId: "m", amountSats: "5000",
        vaultAddress: MERCHANT_VAULT_ID, merchantXOnlyKey: MERCHANT_XONLY_KEY,
        customerVaultAddress: CUSTOMER_VAULT_ADDRESS, status: "paying", stage: "transferring",
        network: "signet", explorerUrl: "", transfer: null, error: null,
        broadcast: BROADCAST, createdAt: now, updatedAt: now,
      },
    }));
    const onSettled = vi.fn();
    restoreTachiPayInstantPayments(onSettled);
    await waitForPayment("resume");
    expect(getTachiPayInstantPayment("resume")?.status).toBe("paid");
    expect(sends).toBe(0);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("refills the default allowance after 24 hours", async () => {
    await setupVaults();
    const now = Date.now();
    const old = (hours: number) => ({
      storeId: "store-1", amountSats: "2500", status: "paid",
      createdAt: new Date(now - hours * 3_600_000).toISOString(),
    }) as never;
    expect(payInstantDemoAllowance("store-1", [old(1)], now).storeRemainingSats).toBe("0");
    expect(payInstantDemoAllowance("store-1", [old(25)], now).storeRemainingSats).toBe("2500");
  });
});
