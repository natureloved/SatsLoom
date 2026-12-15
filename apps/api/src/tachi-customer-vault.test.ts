import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CUSTOMER_TOP_UP_SATS,
  CUSTOMER_VAULT_ADDRESS,
  PAY_INSTANT_POOL_LOW_THRESHOLD_SATS,
  TOP_UP_SOURCE_FUNDING_ADDRESS,
  clearCustomerVault,
  clearCustomerVaultFunding,
  getCustomerTopUp,
  getCustomerVault,
  getCustomerVaultFunding,
  getPayInstantPoolStatus,
  importCustomerVault,
  restoreCustomerVault,
  setCustomerVaultFunding,
  setTachiCustomerVaultAdapterFactory,
  startCustomerVaultTopUp,
} from "./tachi-customer-vault";
import type { TachiAdapter } from "./tachi-adapter-interface";
import { encryptMnemonic } from "./vault-secret";

/**
 * The customer vault holds the demo payment funds, so its persistence rules
 * are pinned here: the mnemonic lives only in the mode-600 record file and
 * never in anything the API returns, and a top-up that has already funded
 * never deposits twice.
 */

const ORIGINAL_ENV = { ...process.env };

let dir: string;
let fundJobsDir: string;

function recordPath() {
  return join(dir, "tachi-customer-vault.json");
}

function setTestDirs() {
  dir = join(tmpdir(), `satsloom-customer-vault-${process.pid}-${Math.random().toString(36).slice(2)}`);
  fundJobsDir = join(tmpdir(), `satsloom-fund-jobs-${process.pid}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  mkdirSync(fundJobsDir, { recursive: true, mode: 0o700 });
  process.env.SATSLOOM_TACHI_CUSTOMER_VAULT_FILE = recordPath();
  process.env.SATSLOOM_TACHI_FUND_JOBS_DIR = fundJobsDir;
  process.env.SATSLOOM_TACHI_CUSTOMER_TOP_UP_JOB_ID = "8cf6303e-1acf-47df-9652-25f8a0b05c01";
}

function writeTopUpJobFile() {
  writeFileSync(
    join(fundJobsDir, "8cf6303e-1acf-47df-9652-25f8a0b05c01.json"),
    JSON.stringify({ mnemonic: "source mnemonic" }),
    { mode: 0o600 },
  );
}

type StubOverrides = Partial<Record<string, unknown>>;

/** A stub adapter that can play both the customer vault and the fund-run source vault. */
function stubAdapter(overrides: StubOverrides = {}): TachiAdapter {
  const calls: Record<string, unknown[]> = {};
  const record = (name: string, args: unknown[]) => {
    (calls[name] ??= []).push(args);
  };
  const base: Record<string, unknown> = {
    calls,
    createVault: async (opts: { mnemonic?: string }) => {
      record("createVault", [opts]);
      if (opts.mnemonic === "source mnemonic") {
        return { id: "tb1p_stub_source_vault", address: "tb1p_stub_source_vault" };
      }
      return { id: CUSTOMER_VAULT_ADDRESS, address: CUSTOMER_VAULT_ADDRESS };
    },
    // The module calls getFundingAddress synchronously — an async stub would
    // hand it a Promise and fail the source check.
    getFundingAddress: (vaultId: string) => {
      record("getFundingAddress", [vaultId]);
      if (vaultId === "tb1p_stub_source_vault") return TOP_UP_SOURCE_FUNDING_ADDRESS;
      return "tb1q_stub_customer_funding";
    },
    listUnspentVtxos: async () => {
      record("listUnspentVtxos", []);
      return [];
    },
    depositFromVaultToVault: async () => {
      record("depositFromVaultToVault", []);
      return { txid: "e".repeat(64), amountSats: CUSTOMER_TOP_UP_SATS };
    },
    waitForSignetDepositConfirmation: async () => {
      record("waitForSignetDepositConfirmation", []);
    },
    listConfirmedVaultDeposits: async () => {
      record("listConfirmedVaultDeposits", []);
      return [{ txid: "e".repeat(64), vout: 0, amountSats: CUSTOMER_TOP_UP_SATS }];
    },
    registerDeposit: async () => {
      record("registerDeposit", []);
      return { broadcastHash: "a".repeat(64), vtxoId: "b".repeat(64), vtxo: { amountSats: CUSTOMER_TOP_UP_SATS }, feeSats: 1n };
    },
    getFundingWalletBalance: async () => {
      record("getFundingWalletBalance", []);
      return 400_000n;
    },
  };
  return { ...base, ...overrides } as unknown as TachiAdapter;
}

async function waitForTopUp(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const state = getCustomerTopUp();
    if (state && (state.status === "complete" || state.status === "failed")) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`top-up did not finish: ${JSON.stringify(getCustomerTopUp())}`);
}

beforeEach(() => {
  setTestDirs();
  clearCustomerVault();
});

afterEach(() => {
  clearCustomerVault();
  setTachiCustomerVaultAdapterFactory();
  process.env = { ...ORIGINAL_ENV };
  rmSync(dir, { recursive: true, force: true });
  rmSync(fundJobsDir, { recursive: true, force: true });
});

describe("importCustomerVault", () => {
  it("persists a mode-600 record and never exposes the mnemonic in the public vault", async () => {
    setTachiCustomerVaultAdapterFactory(() => stubAdapter());
    const entry = await importCustomerVault("test customer mnemonic");
    expect(entry.vaultAddress).toBe(CUSTOMER_VAULT_ADDRESS);
    expect(existsSync(recordPath())).toBe(true);
    expect(statSync(recordPath()).mode & 0o777).toBe(0o600);
    // The mnemonic is stored in the mode-600 file (restore needs it) — the
    // guarantee is that nothing the API returns carries it.
    const record = JSON.parse(readFileSync(recordPath(), "utf8")) as Record<string, unknown>;
    expect((record.vault as Record<string, unknown>).vaultAddress).toBe(CUSTOMER_VAULT_ADDRESS);
    expect(record.mnemonic).toBe("test customer mnemonic");
    expect(getCustomerVault()).not.toHaveProperty("mnemonic");
  });

  it("refuses a mnemonic that derives a different vault address", async () => {
    setTachiCustomerVaultAdapterFactory(() =>
      stubAdapter({
        createVault: async () => ({ id: "tb1p_some_other_vault", address: "tb1p_some_other_vault" }),
      }),
    );
    await expect(importCustomerVault("test customer mnemonic")).rejects.toThrow(/address mismatch/i);
  });
});

describe("startCustomerVaultTopUp", () => {
  it("deposits, waits, registers, and records the funding mapping", async () => {
    writeTopUpJobFile();
    const adapter = stubAdapter();
    setTachiCustomerVaultAdapterFactory(() => adapter);
    await importCustomerVault("test customer mnemonic");
    const started = startCustomerVaultTopUp();
    expect(started.status).toBe("running");
    await waitForTopUp();
    const state = getCustomerTopUp();
    expect(state?.status).toBe("complete");
    const funding = getCustomerVaultFunding();
    expect(funding).toMatchObject({
      txid: "e".repeat(64),
      vout: 0,
      vtxoId: "b".repeat(64),
      amountSats: CUSTOMER_TOP_UP_SATS.toString(),
    });
    // The persisted record survives a restart: restore re-derives the same
    // vault and keeps the funding mapping.
    clearCustomerVault();
    setTachiCustomerVaultAdapterFactory(() => adapter);
    await restoreCustomerVault();
    expect(getCustomerVaultFunding()).toMatchObject({ txid: "e".repeat(64), vtxoId: "b".repeat(64) });
  });

  it("skips the deposit when the recorded VTXO is still unspent", async () => {
    writeTopUpJobFile();
    const adapter = stubAdapter({
      listUnspentVtxos: async () => [{ id: "b".repeat(64), amountSats: CUSTOMER_TOP_UP_SATS }],
    });
    setTachiCustomerVaultAdapterFactory(() => adapter);
    await importCustomerVault("test customer mnemonic");
    // Pre-seed a completed funding mapping by hand, the way a restore would
    // have left it after a first top-up.
    const now = new Date().toISOString();
    writeFileSync(
      recordPath(),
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
        funding: { txid: "e".repeat(64), vout: 0, vtxoId: "b".repeat(64), amountSats: CUSTOMER_TOP_UP_SATS.toString() },
        topUp: null,
      }),
      { mode: 0o600 },
    );
    clearCustomerVault();
    setTachiCustomerVaultAdapterFactory(() => adapter);
    await restoreCustomerVault();
    startCustomerVaultTopUp();
    await waitForTopUp();
    expect(getCustomerTopUp()?.status).toBe("complete");
    expect((adapter as unknown as { calls: Record<string, unknown[]> }).calls.depositFromVaultToVault).toBeUndefined();
  });

  it("records a deposit failure verbatim and leaves the funding alone", async () => {
    writeTopUpJobFile();
    const adapter = stubAdapter({
      depositFromVaultToVault: async () => {
        throw new Error("daemon rejected the deposit: code 8");
      },
    });
    setTachiCustomerVaultAdapterFactory(() => adapter);
    await importCustomerVault("test customer mnemonic");
    startCustomerVaultTopUp();
    await waitForTopUp();
    const state = getCustomerTopUp();
    expect(state?.status).toBe("failed");
    expect(state?.error).toMatch(/daemon rejected the deposit: code 8/);
    expect(getCustomerVaultFunding()).toBeNull();
  });

  it("refuses a second concurrent top-up", async () => {
    writeTopUpJobFile();
    setTachiCustomerVaultAdapterFactory(() => stubAdapter());
    await importCustomerVault("test customer mnemonic");
    startCustomerVaultTopUp();
    expect(() => startCustomerVaultTopUp()).toThrow(/already running/i);
    // Let the first top-up finish before the temp dir is torn down.
    await waitForTopUp();
  });

  it("decrypts an encrypted fund-job mnemonic before topping up", async () => {
    process.env.SATSLOOM_VAULT_KEY = "test-vault-key-with-plenty-of-entropy-0123456789";
    writeFileSync(
      join(fundJobsDir, "8cf6303e-1acf-47df-9652-25f8a0b05c01.json"),
      JSON.stringify({ mnemonic: encryptMnemonic("source mnemonic") }),
      { mode: 0o600 },
    );
    setTachiCustomerVaultAdapterFactory(() => stubAdapter());
    await importCustomerVault("test customer mnemonic");
    startCustomerVaultTopUp();
    await waitForTopUp();
    expect(getCustomerTopUp()?.status).toBe("complete");
  });
});

describe("getPayInstantPoolStatus", () => {
  it("reports no vault before one is imported", () => {
    expect(getPayInstantPoolStatus()).toEqual({
      vaultPresent: false,
      usableSats: null,
      thresholdSats: PAY_INSTANT_POOL_LOW_THRESHOLD_SATS.toString(),
      low: false,
      needsTopUp: false,
      topUpStatus: null,
    });
  });

  it("reports the recorded funding VTXO as the usable pool, not a spendable total", async () => {
    setTachiCustomerVaultAdapterFactory(() => stubAdapter());
    await importCustomerVault("test customer mnemonic");
    // Imported but never topped up: the pool cannot pay and owes a top-up.
    expect(getPayInstantPoolStatus()).toMatchObject({ vaultPresent: true, usableSats: "0", low: true, needsTopUp: true });
    setCustomerVaultFunding({ txid: "e".repeat(64), vout: 0, vtxoId: "b".repeat(64), amountSats: "33996" });
    expect(getPayInstantPoolStatus()).toMatchObject({ usableSats: "33996", low: false, needsTopUp: false });
  });

  it("warns below the threshold and not at it", async () => {
    setTachiCustomerVaultAdapterFactory(() => stubAdapter());
    await importCustomerVault("test customer mnemonic");
    setCustomerVaultFunding({ txid: "e".repeat(64), vout: 0, vtxoId: "b".repeat(64), amountSats: "19999" });
    expect(getPayInstantPoolStatus().low).toBe(true);
    setCustomerVaultFunding({ txid: "e".repeat(64), vout: 0, vtxoId: "b".repeat(64), amountSats: "20000" });
    expect(getPayInstantPoolStatus().low).toBe(false);
    // A payment that spends the VTXO with no change empties the pool.
    clearCustomerVaultFunding();
    expect(getPayInstantPoolStatus()).toMatchObject({ usableSats: "0", low: true, needsTopUp: true });
  });
});
