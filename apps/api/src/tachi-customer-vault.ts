import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { TachiSdkAdapter, type TachiAdapter } from "@satsloom/tachi-adapter";
import { satsloomDataDir } from "./data-dir.ts";
import { scheduleDurableSync } from "./durable-sync.ts";
import { decryptMnemonic, encryptMnemonic } from "./vault-secret.ts";
import { tachiFundJobsDir } from "./tachi-fund.ts";

/**
 * The demo customer vault: one persistent vault that pays invoices instantly.
 *
 * This is the other half of the instant-payment model. The customer vault is
 * topped up once (or once per payment) by an L1 Bitcoin deposit — a slow
 * ~10-minute signet confirmation, exactly like the old pay-to-vault route —
 * and from then on every payment is an owner-signed Tachi transfer
 * (TxTransfer) from that vault to the merchant's x-only key. The
 * transfer commits on the Tachi ledger in seconds: no quorum cosign, no L1
 * transaction, no block confirmation on the payment leg. That is the flow
 * the Tachi team asked for on 2026-11-28, and the one the signet experiment
 * proved the same day (transfer A51F1E4…, 5,000 sats, epoch 1976781).
 *
 * A transfer's change VTXO is owned by the sender vault's own x-only key
 * (the 2026-11-30 fix: payment and change both pay x-only keys, never vault
 * P2TR addresses), so the customer key CAN re-spend it: the change becomes
 * the next payment's input, and one top-up funds payments until its balance
 * runs out. The old model — one funded VTXO funds exactly one payment,
 * because change was owned by the vault's internal key — died with the fix.
 *
 * The merchant's payment VTXO is likewise owned by the merchant's x-only
 * key, so the merchant can re-spend it with their own signature. The
 * stranded VTXOs the old model minted (payments and change sent to vault
 * P2TR addresses, owned by output keys nobody holds) are unrecoverable and
 * are never used as inputs.
 *
 * The vault itself is the one the 2026-11-28 experiment created and funded
 * (P2TR tb1pyaz8v…); it is imported here from its mnemonic, never
 * re-created, so the demo keeps the same customer vault across restarts.
 *
 * Persistence mirrors the merchant vault: the record (including its
 * mnemonic) is written to a mode-600 file the moment the vault is imported,
 * and re-read on server start, so a restart resumes the customer instead of
 * stranding its vault. Same trade-off as the merchant vault (recoverability
 * over memory-only secrecy), only acceptable for disposable signet-only
 * vaults, never for mainnet funds. The mnemonic never appears in logs, API
 * responses, or the public vault record — only in that locked file.
 *
 * The record also tracks the funding outpoint of the one spendable VTXO
 * (`funding`): the L1 deposit txid/vout that minted it, plus the VTXO id —
 * or, after a payment, the transfer hash and output index that minted the
 * change VTXO. A transfer's PSBT input needs that exact outpoint, so the
 * mapping is authoritative — a payment re-records it to its change, and a
 * top-up re-records it to a fresh deposit. A top-up that finds the recorded
 * VTXO still unspent deposits nothing — the vault is already funded for
 * one payment. A top-up already running is a caller error, not a second
 * deposit.
 */

/** The experiment customer vault. Import refuses any other address. */
export const CUSTOMER_VAULT_ADDRESS = "tb1pyaz8v5fha6ke2t00kvzahm9qjuacfquhzntgl2cxkm7scx628k3s7cydz0";

/** One top-up deposit, in sats. Yields one spendable VTXO. */
export const CUSTOMER_TOP_UP_SATS = 50_000n;

/**
 * Low-pool warning threshold for the demo pay-instant pool, in sats.
 * Below this the operator console warns: at 5,000 sats an invoice the pool
 * covers fewer than four more instant payments, which is inside one demo
 * rehearsal plus recording.
 */
export const PAY_INSTANT_POOL_LOW_THRESHOLD_SATS = 20_000n;

/** Env override for the vault file (tests point it at a temp dir). */
export const TACHI_CUSTOMER_VAULT_FILE_ENV = "SATSLOOM_TACHI_CUSTOMER_VAULT_FILE";

export function tachiCustomerVaultFile(): string {
  return process.env[TACHI_CUSTOMER_VAULT_FILE_ENV] ?? resolve(satsloomDataDir(), "tachi-customer-vault.json");
}

/** Env override for the fund job that sources top-up deposits. */
export const TACHI_CUSTOMER_TOP_UP_JOB_ENV = "SATSLOOM_TACHI_CUSTOMER_TOP_UP_JOB_ID";
/** The completed fund run whose funding wallet holds the top-up coins. */
export const DEFAULT_TOP_UP_JOB_ID = "8cf6303e-1acf-47df-9652-25f8a0b05c01";
/** That funding wallet's P2WPKH address — the top-up refuses any other source. */
export const TOP_UP_SOURCE_FUNDING_ADDRESS = "tb1qp4uqqjte740vkyensr7mkffsrdjh2wyy5fvc6m";

export function tachiCustomerTopUpJobId(): string {
  return process.env[TACHI_CUSTOMER_TOP_UP_JOB_ENV] ?? DEFAULT_TOP_UP_JOB_ID;
}

export type CustomerVault = {
  vaultAddress: string;
  /** The vault's own P2WPKH funding wallet. Unused for receiving top-ups: they come from the fund wallet. */
  fundingAddress: string | null;
  network: string;
  explorerUrl: string;
  createdAt: string;
  updatedAt: string;
};

/** Everything the API returns for the customer vault. No mnemonic, ever. */
export function publicCustomerVault(vault: CustomerVault): CustomerVault {
  return { ...vault };
}

/** The L1 deposit that minted the one spendable VTXO, plus that VTXO. */
export type CustomerVaultFunding = {
  txid: string;
  vout: number;
  vtxoId: string;
  amountSats: string;
};

export type CustomerTopUpStage = "checking" | "depositing" | "waiting-confirmation" | "registering" | "complete" | "failed";

export type CustomerTopUp = {
  status: "idle" | "running" | "complete" | "failed";
  stage: CustomerTopUpStage;
  depositTxid: string | null;
  error: string | null;
  updatedAt: string;
};

type PersistedCustomerVault = {
  version: 1;
  vault: CustomerVault;
  mnemonic: string | null;
  vaultId: string | null;
  funding: CustomerVaultFunding | null;
  topUp: CustomerTopUp | null;
};

type AdapterFactory = () => TachiAdapter;
let adapterFactory: AdapterFactory = () => new TachiSdkAdapter();

/** Test hook: swap the adapter factory so the vault can be created without a daemon. */
export function setTachiCustomerVaultAdapterFactory(factory: AdapterFactory | null): void {
  adapterFactory = factory ?? (() => new TachiSdkAdapter());
}

type VaultRuntime = { adapter: TachiAdapter; vaultId: string; mnemonic: string };

let entry: { vault: CustomerVault; runtime: VaultRuntime | null; mnemonic: string | null; funding: CustomerVaultFunding | null; topUp: CustomerTopUp | null } | null = null;
let topUpRunning = false;

function persist(required: boolean): void {
  if (!entry) return;
  const record: PersistedCustomerVault = {
    version: 1,
    vault: entry.vault,
    mnemonic: encryptMnemonic(entry.mnemonic),
    vaultId: entry.runtime?.vaultId ?? null,
    funding: entry.funding,
    topUp: entry.topUp,
  };
  const file = tachiCustomerVaultFile();
  try {
    const dir = dirname(file);
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o700);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    scheduleDurableSync();
  } catch (error) {
    if (required) throw error;
    console.error("[tachi-customer-vault] failed to persist customer vault:", error instanceof Error ? error.message : String(error));
  }
}

/** Test hook: drop the in-memory vault without touching the persisted file. */
export function clearCustomerVault(): void {
  entry = null;
  topUpRunning = false;
}

export function getCustomerVault(): CustomerVault | null {
  return entry ? publicCustomerVault(entry.vault) : null;
}

/** Adapter + vault id the instant-payment runner needs. Null until the vault exists. */
export function getCustomerVaultRuntime(): { adapter: TachiAdapter; vaultId: string } | null {
  return entry?.runtime ? { adapter: entry.runtime.adapter, vaultId: entry.runtime.vaultId } : null;
}

/** The funding outpoint of the one spendable VTXO, or null when the vault needs a top-up. */
export function getCustomerVaultFunding(): CustomerVaultFunding | null {
  return entry?.funding ? { ...entry.funding } : null;
}

/** The top-up's last recorded state, or null when one never ran. */
export function getCustomerTopUp(): CustomerTopUp | null {
  return entry?.topUp ? { ...entry.topUp } : null;
}

export type PayInstantPoolStatus = {
  /** False when no customer vault is loaded; the pool fields are then null. */
  vaultPresent: boolean;
  /**
   * Sats the next pay-instant payments can actually draw on: the recorded
   * funding VTXO, the single input a pay-instant transfer spends. This is
   * deliberately not the vault spendable total — refund VTXOs and other
   * unrecorded VTXOs sit in that total but pay-instant cannot spend them,
   * so the total overstates the usable pool. Null with no vault, "0" when
   * the recorded VTXO is spent and a top-up is owed.
   */
  usableSats: string | null;
  thresholdSats: string;
  /** True when usableSats is below the warning threshold. */
  low: boolean;
  /** True when the vault exists but holds no recorded spendable VTXO. */
  needsTopUp: boolean;
  topUpStatus: CustomerTopUp["status"] | null;
};

/**
 * Operator-facing status of the finite demo pool pay-instant spends from.
 * Read from the persisted funding record, so it costs no daemon call; the
 * record is re-written after every payment and top-up. Served only on the
 * operator-authenticated overview — the public customer-vault read keeps
 * reporting the spendable total it already reported, nothing new leaks.
 */
export function getPayInstantPoolStatus(): PayInstantPoolStatus {
  const thresholdSats = PAY_INSTANT_POOL_LOW_THRESHOLD_SATS.toString();
  if (!entry) {
    return { vaultPresent: false, usableSats: null, thresholdSats, low: false, needsTopUp: false, topUpStatus: null };
  }
  const usable = entry.funding ? BigInt(entry.funding.amountSats) : 0n;
  return {
    vaultPresent: true,
    usableSats: usable.toString(),
    thresholdSats,
    low: usable < PAY_INSTANT_POOL_LOW_THRESHOLD_SATS,
    needsTopUp: entry.funding === null,
    topUpStatus: entry.topUp?.status ?? null,
  };
}

/**
 * Clears the funding mapping after a payment spends the VTXO with no change
 * left. Persisted immediately: the VTXO is spent, so a restart must not try
 * to spend it again — the next payment fails loudly with "top up first"
 * instead.
 */
export function clearCustomerVaultFunding(): void {
  if (!entry) return;
  entry.funding = null;
  entry.vault.updatedAt = new Date().toISOString();
  persist(false);
}

/**
 * Records the funding mapping for the next payment — either a fresh top-up
 * deposit's outpoint or, after a payment, the change VTXO's outpoint
 * (transfer hash + output index). The change VTXO is owned by the sender
 * vault's own x-only key, so it is spendable by the next payment; recording
 * it here is what lets one top-up fund several payments. Persisted
 * immediately: a restart must resume from the same spendable VTXO.
 */
export function setCustomerVaultFunding(funding: CustomerVaultFunding): void {
  if (!entry) return;
  entry.funding = { ...funding };
  entry.vault.updatedAt = new Date().toISOString();
  persist(false);
}

/**
 * Live spendable balance: the user-key-owned VTXOs a deposit minted. The
 * vault-key-owned change of a past payment is NOT counted — the customer key
 * cannot spend it, so counting it would overstate what can be paid. Null
 * when the vault is not loaded (the caller falls back to the persisted
 * funding record).
 */
export async function getCustomerVaultSpendable(): Promise<{ spendableSats: bigint; vtxos: Array<{ id: string; amountSats: bigint }> } | null> {
  const runtime = getCustomerVaultRuntime();
  if (!runtime) return null;
  const vtxos = await runtime.adapter.listUnspentVtxos(runtime.vaultId);
  return { spendableSats: vtxos.reduce((sum, vtxo) => sum + vtxo.amountSats, 0n), vtxos };
}

function touchTopUp(patch: Partial<CustomerTopUp>): void {
  if (!entry) return;
  entry.topUp = {
    status: entry.topUp?.status ?? "idle",
    stage: entry.topUp?.stage ?? "checking",
    depositTxid: entry.topUp?.depositTxid ?? null,
    error: entry.topUp?.error ?? null,
    updatedAt: new Date().toISOString(),
    ...patch,
  };
  persist(false);
}

/**
 * Imports the experiment customer vault from its mnemonic and persists it.
 * The derived address must equal the experiment vault's P2TR — a different
 * mnemonic produces a valid-looking vault that holds nothing, so this fails
 * outright instead of importing the wrong vault.
 */
export async function importCustomerVault(mnemonic: string): Promise<CustomerVault> {
  if (entry) return publicCustomerVault(entry.vault);
  const adapter = adapterFactory();
  const vault = await adapter.createVault({ mnemonic });
  if (vault.address !== CUSTOMER_VAULT_ADDRESS) {
    throw new Error(`Imported customer vault address mismatch: derived ${vault.address}, expected ${CUSTOMER_VAULT_ADDRESS}`);
  }
  const now = new Date().toISOString();
  entry = {
    vault: {
      vaultAddress: vault.address,
      fundingAddress: adapter.getFundingAddress(vault.id),
      network: adapter.network,
      explorerUrl: "https://signet.tachibtcscan.com",
      createdAt: now,
      updatedAt: now,
    },
    runtime: { adapter, vaultId: vault.id, mnemonic },
    mnemonic,
    funding: null,
    topUp: null,
  };
  persist(true);
  return publicCustomerVault(entry.vault);
}

/**
 * Restores the customer vault from its persisted file after a restart, and
 * re-derives the vault from the stored mnemonic so the adapter can pay from
 * it. Returns the public vault, or null when no vault was ever imported.
 */
export async function restoreCustomerVault(): Promise<CustomerVault | null> {
  const file = tachiCustomerVaultFile();
  if (!existsSync(file)) return null;
  let record: PersistedCustomerVault;
  try {
    record = JSON.parse(readFileSync(file, "utf8")) as PersistedCustomerVault;
  } catch (error) {
    console.error("[tachi-customer-vault] skipping unreadable customer vault file:", error instanceof Error ? error.message : String(error));
    return null;
  }
  try {
    record.mnemonic = decryptMnemonic(record.mnemonic);
  } catch (error) {
    console.error("[tachi-customer-vault] customer vault unavailable:", error instanceof Error ? error.message : String(error));
    return null;
  }
  if (!record?.vault?.vaultAddress || !record.mnemonic) return null;
  if (record.vault.vaultAddress !== CUSTOMER_VAULT_ADDRESS) {
    throw new Error(`Restored customer vault address mismatch: file holds ${record.vault.vaultAddress}, expected ${CUSTOMER_VAULT_ADDRESS}`);
  }
  const adapter = adapterFactory();
  const vault = await adapter.createVault({ mnemonic: record.mnemonic });
  if (vault.address !== record.vault.vaultAddress) {
    throw new Error(`Restored customer vault address mismatch: derived ${vault.address}, expected ${record.vault.vaultAddress}`);
  }
  entry = {
    vault: record.vault,
    runtime: { adapter, vaultId: vault.id, mnemonic: record.mnemonic },
    mnemonic: record.mnemonic,
    funding: record.funding ?? null,
    topUp: record.topUp ?? null,
  };
  return publicCustomerVault(entry.vault);
}

/**
 * Tops the customer vault up with one fresh spendable VTXO: deposits
 * CUSTOMER_TOP_UP_SATS from the completed fund run's funding wallet into
 * the customer vault P2TR, waits for one signet confirmation, finds the
 * deposit's vout, and registers the deposit through the same register path
 * the fund flow uses. The funding outpoint and the minted VTXO id are
 * recorded before the top-up reports complete — a payment needs that exact
 * outpoint for its PSBT input.
 *
 * Runs in the background (the L1 confirmation alone takes ~10 minutes on
 * signet); the returned state is the state at start, and the persisted
 * record carries the run to completion or failure. A top-up that finds the
 * recorded VTXO still unspent deposits nothing — the vault is already
 * funded for one payment. A top-up already running is a caller error, not
 * a second deposit.
 */
export function startCustomerVaultTopUp(): CustomerTopUp {
  if (!entry?.runtime) throw new Error("No customer vault exists; import one first");
  if (topUpRunning) throw new Error("A customer vault top-up is already running");
  topUpRunning = true;
  const initial: CustomerTopUp = {
    status: "running",
    stage: "checking",
    depositTxid: null,
    error: null,
    updatedAt: new Date().toISOString(),
  };
  entry.topUp = initial;
  persist(false);
  void runCustomerVaultTopUp();
  return { ...initial };
}

async function runCustomerVaultTopUp(): Promise<void> {
  if (!entry?.runtime) {
    topUpRunning = false;
    return;
  }
  const { adapter, vaultId } = entry.runtime;
  try {
    // Already funded? The recorded VTXO still unspent means the vault can
    // already pay — depositing again would strand a second L1 output behind
    // a registration keyed by amount. Verify the VTXO on the ledger rather
    // than trusting the record: a restart may have missed the payment that
    // spent it.
    touchTopUp({ status: "running", stage: "checking", error: null });
    const spendable = await adapter.listUnspentVtxos(vaultId);
    const recorded = entry.funding;
    if (recorded && spendable.some((vtxo) => vtxo.id === recorded.vtxoId)) {
      touchTopUp({ status: "complete", stage: "complete" });
      topUpRunning = false;
      return;
    }
    if (recorded) {
      // The recorded VTXO is spent (or gone): the mapping is stale, clear
      // it now so a failed top-up cannot leave a spent VTXO behind as the
      // next payment's input.
      entry.funding = null;
      persist(false);
    } else {
      // No recorded mapping, but a spendable VTXO may still exist: a crash
      // in the milliseconds between registering and persisting the mapping
      // strands exactly this. Recover it when the attribution is
      // unambiguous — one unspent VTXO of the top-up amount and one
      // unspent confirmed deposit of the same amount — and complete without
      // depositing again. Anything else is genuinely ambiguous and fails
      // loudly instead of guessing an outpoint.
      const candidates = spendable.filter((vtxo) => vtxo.amountSats === CUSTOMER_TOP_UP_SATS);
      if (candidates.length > 0) {
        const deposits = await adapter.listConfirmedVaultDeposits(vaultId);
        const depositCandidates = deposits.filter((deposit) => deposit.amountSats === CUSTOMER_TOP_UP_SATS);
        if (candidates.length === 1 && depositCandidates.length === 1) {
          entry.funding = {
            txid: depositCandidates[0].txid,
            vout: depositCandidates[0].vout,
            vtxoId: candidates[0].id,
            amountSats: candidates[0].amountSats.toString(),
          };
          entry.vault.updatedAt = new Date().toISOString();
          touchTopUp({ status: "complete", stage: "complete" });
          topUpRunning = false;
          return;
        }
        throw new Error(
          `Customer vault holds ${candidates.length} unspent ${CUSTOMER_TOP_UP_SATS}-sat VTXO(s) and ` +
            `${depositCandidates.length} matching confirmed deposit(s) with no recorded funding outpoint, so the ` +
            `VTXO cannot be attributed to a deposit. Check the ledger and re-import the funding mapping before topping up again.`,
        );
      }
    }

    // The fund source: the completed fund run's funding wallet, in the same
    // adapter instance — depositToVault accepts a vault and a funding wallet
    // from different mnemonics, and the source vault must be loaded here
    // for the deposit to find its wallet.
    const jobFile = join(tachiFundJobsDir(), `${tachiCustomerTopUpJobId()}.json`);
    let jobRecord: { mnemonic?: unknown; job?: { fundingAddress?: unknown } };
    try {
      jobRecord = JSON.parse(readFileSync(jobFile, "utf8")) as typeof jobRecord;
    } catch (error) {
      throw new Error(`Cannot read the top-up source fund job ${tachiCustomerTopUpJobId()}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const sourceMnemonic = decryptMnemonic(typeof jobRecord.mnemonic === "string" ? jobRecord.mnemonic : null) ?? "";
    if (!sourceMnemonic) throw new Error(`Top-up source fund job ${tachiCustomerTopUpJobId()} holds no mnemonic`);
    const sourceVault = await adapter.createVault({ mnemonic: sourceMnemonic });
    const sourceFundingAddress = adapter.getFundingAddress(sourceVault.id);
    if (sourceFundingAddress !== TOP_UP_SOURCE_FUNDING_ADDRESS) {
      throw new Error(
        `Top-up source funding address mismatch: derived ${sourceFundingAddress}, expected ${TOP_UP_SOURCE_FUNDING_ADDRESS}`,
      );
    }
    const sourceBalance = await adapter.getFundingWalletBalance(sourceVault.id);
    if (sourceBalance < CUSTOMER_TOP_UP_SATS + 2_000n) {
      throw new Error(
        `Top-up source funding wallet holds ${sourceBalance} sats, below the ${CUSTOMER_TOP_UP_SATS}-sat top-up plus fee margin`,
      );
    }

    touchTopUp({ status: "running", stage: "depositing" });
    const deposit = await adapter.depositFromVaultToVault(sourceVault.id, vaultId, CUSTOMER_TOP_UP_SATS);
    touchTopUp({ depositTxid: deposit.txid });

    touchTopUp({ status: "running", stage: "waiting-confirmation" });
    await adapter.waitForSignetDepositConfirmation(deposit.txid, 1);

    // The deposit's vout: the scan lists the vault's confirmed unspent
    // outputs with their vouts, and the deposit is confirmed by now.
    const deposits = await adapter.listConfirmedVaultDeposits(vaultId);
    const match = deposits.find((candidate) => candidate.txid.toLowerCase() === deposit.txid.toLowerCase());
    if (!match) {
      throw new Error(
        `Top-up deposit ${deposit.txid} confirmed on signet but is not visible in the customer vault's confirmed outputs; ` +
          `the daemon scan may be lagging — retry the top-up once the scan catches up.`,
      );
    }

    touchTopUp({ status: "running", stage: "registering" });
    const registered = await adapter.registerDeposit(vaultId, CUSTOMER_TOP_UP_SATS);
    if (!registered.broadcastHash) {
      throw new Error(
        `Registration returned an already-registered VTXO (${registered.vtxoId}) with no broadcast hash, so the new deposit ` +
          `cannot be attributed to it. The funding outpoint would be ambiguous — check the ledger before topping up again.`,
      );
    }
    const registeredVtxo = registered.vtxo as { amountSats?: unknown; amount?: unknown } | undefined;
    const rawAmount = registeredVtxo?.amountSats ?? registeredVtxo?.amount;
    const mintedAmount = typeof rawAmount === "bigint" ? rawAmount : BigInt(Math.round(Number(rawAmount)));
    entry.funding = {
      txid: deposit.txid,
      vout: match.vout,
      vtxoId: registered.vtxoId,
      amountSats: mintedAmount.toString(),
    };
    entry.vault.updatedAt = new Date().toISOString();
    touchTopUp({ status: "complete", stage: "complete" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    touchTopUp({ status: "failed", stage: "failed", error: message });
    console.error("[tachi-customer-vault] top-up failed:", message);
  } finally {
    topUpRunning = false;
  }
}
