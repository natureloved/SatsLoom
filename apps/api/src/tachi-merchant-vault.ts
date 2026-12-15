import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { generateMnemonic } from "@tachibtc/taurus-wallet-aggregator";
import { xOnlyKeyToP2trAddress, TachiSdkAdapter, type TachiAdapter } from "@satsloom/tachi-adapter";
import { satsloomDataDir } from "./data-dir.ts";
import { scheduleDurableSync } from "./durable-sync.ts";
import { decryptMnemonic, encryptMnemonic } from "./vault-secret.ts";

/**
 * The merchant's receiving key.
 *
 * Non-custodial by default: the merchant connects an x-only public key, or
 * creates one in the browser. This process stores that public key and the
 * P2TR address derived from it. The mnemonic never arrives here.
 *
 * The older server-held vault remains as an explicit demo. Its mnemonic is
 * still written to a mode-600 file, signet only, and the console labels it
 * "Demo vault (SatsLoom holds keys, signet only)". Pay-to-vault registration
 * signs a TxDeposit with that key, so it stays on the demo vault.
 *
 * Instant payments pay whichever key is active. A merchant-held key does not
 * need a loaded signer — the customer vault pays the public key.
 */

export const MERCHANT_ID = "merchant-demo";

export const MERCHANT_HOLDS_KEYS_LABEL = "You hold your keys";
export const DEMO_VAULT_LABEL = "Demo vault (SatsLoom holds keys, signet only)";

/** Why pay-to-vault cannot run against a key this process does not hold. */
export const PAY_VAULT_REQUIRES_DEMO =
  "Pay-to-vault is only on the demo vault (SatsLoom holds keys, signet only). Registering the deposit needs a signature from the vault key, and this service does not hold yours. Instant pay sends to your public key.";

/** Env override for the vault file (tests point it at a temp dir). */
export const TACHI_MERCHANT_VAULT_FILE_ENV = "SATSLOOM_TACHI_MERCHANT_VAULT_FILE";

export function tachiMerchantVaultFile(): string {
  return process.env[TACHI_MERCHANT_VAULT_FILE_ENV] ?? resolve(satsloomDataDir(), "tachi-merchant-vault.json");
}

export type MerchantCustody = "merchant" | "server";

export type MerchantVault = {
  merchantId: string;
  custody: MerchantCustody;
  /** 64 hex chars. Empty only for a demo vault whose adapter could not report one. */
  xOnlyKey: string;
  /** P2TR whose output key is the x-only key. Instant payments land here. */
  keyAddress: string;
  /** Script-path vault P2TR. Set for the demo vault. Null when the merchant holds the key. */
  vaultAddress: string | null;
  fundingAddress: string | null;
  network: string;
  explorerUrl: string;
  custodyLabel: string;
  createdAt: string;
  updatedAt: string;
};

/** Everything the API returns. No mnemonic, ever. */
export function publicMerchantVault(vault: MerchantVault): MerchantVault {
  return { ...vault };
}

type MerchantKeyRecord = {
  xOnlyKey: string;
  keyAddress: string;
  createdAt: string;
  updatedAt: string;
};

type PersistedMerchantVault = {
  version: 1 | 2;
  vault: MerchantVault;
  mnemonic: string | null;
  vaultId: string | null;
  consumedDepositTxids: string[];
  active?: MerchantCustody;
  merchantKey?: MerchantKeyRecord | null;
  /** Script vault, kept when a merchant-held key is the one being paid. */
  demo?: {
    vaultAddress: string;
    fundingAddress: string | null;
    network: string;
    xOnlyKey: string;
    createdAt: string;
  } | null;
};

type AdapterFactory = () => TachiAdapter;
let adapterFactory: AdapterFactory = () => new TachiSdkAdapter();

/** Test hook: swap the adapter factory so the vault can be created without a daemon. */
export function setTachiMerchantVaultAdapterFactory(factory: AdapterFactory | null): void {
  adapterFactory = factory ?? (() => new TachiSdkAdapter());
}

type VaultRuntime = { adapter: TachiAdapter; vaultId: string; mnemonic: string };

type DemoSnapshot = {
  vaultAddress: string;
  fundingAddress: string | null;
  network: string;
  xOnlyKey: string;
  createdAt: string;
};

type Entry = {
  active: MerchantCustody;
  vault: MerchantVault;
  /** Demo vault signer. Null when the merchant holds the only key. */
  runtime: VaultRuntime | null;
  mnemonic: string | null;
  /**
   * Raw enc:v1: ciphertext that could not be decrypted at restore (key
   * missing or wrong). Carried so persist() writes it back unchanged —
   * overwriting it with null would irreversibly destroy the demo vault
   * signing material. Null whenever the mnemonic is usable or absent.
   */
  sealedMnemonic: string | null;
  merchantKey: MerchantKeyRecord | null;
  demo: DemoSnapshot | null;
  consumedDepositTxids: string[];
};

let entry: Entry | null = null;

function vaultNetwork(): "signet" | "regtest" {
  return process.env.TACHI_NETWORK?.trim() === "regtest" ? "regtest" : "signet";
}

function labelFor(custody: MerchantCustody): string {
  return custody === "merchant" ? MERCHANT_HOLDS_KEYS_LABEL : DEMO_VAULT_LABEL;
}

function keyAddressFor(xOnlyKey: string): string {
  if (!/^[0-9a-f]{64}$/i.test(xOnlyKey)) return "";
  try {
    return xOnlyKeyToP2trAddress(xOnlyKey, vaultNetwork());
  } catch {
    return "";
  }
}

function readXOnlyKey(adapter: TachiAdapter, vaultId: string): string {
  if (typeof adapter.getVaultXOnlyKey !== "function") return "";
  try {
    const key = adapter.getVaultXOnlyKey(vaultId);
    return /^[0-9a-f]{64}$/i.test(key) ? key.toLowerCase() : "";
  } catch {
    return "";
  }
}

function merchantView(key: MerchantKeyRecord, previous?: MerchantVault): MerchantVault {
  const now = new Date().toISOString();
  return {
    merchantId: MERCHANT_ID,
    custody: "merchant",
    xOnlyKey: key.xOnlyKey,
    keyAddress: key.keyAddress,
    vaultAddress: null,
    fundingAddress: null,
    network: vaultNetwork(),
    explorerUrl: "https://signet.tachibtcscan.com",
    custodyLabel: MERCHANT_HOLDS_KEYS_LABEL,
    createdAt: previous?.custody === "merchant" ? previous.createdAt : key.createdAt,
    updatedAt: now,
  };
}

function serverView(input: {
  vaultAddress: string;
  fundingAddress: string | null;
  network: string;
  xOnlyKey: string;
  createdAt: string;
  updatedAt: string;
}): MerchantVault {
  return {
    merchantId: MERCHANT_ID,
    custody: "server",
    xOnlyKey: input.xOnlyKey,
    keyAddress: keyAddressFor(input.xOnlyKey),
    vaultAddress: input.vaultAddress,
    fundingAddress: input.fundingAddress,
    network: input.network,
    explorerUrl: "https://signet.tachibtcscan.com",
    custodyLabel: DEMO_VAULT_LABEL,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  };
}

function persist(required: boolean): void {
  if (!entry) return;
  const record: PersistedMerchantVault = {
    version: entry.merchantKey ? 2 : 1,
    active: entry.active,
    vault: entry.vault,
    mnemonic: entry.mnemonic ? encryptMnemonic(entry.mnemonic) : entry.sealedMnemonic,
    vaultId: entry.runtime?.vaultId ?? null,
    consumedDepositTxids: entry.consumedDepositTxids,
    merchantKey: entry.merchantKey,
    demo: entry.demo,
  };
  const file = tachiMerchantVaultFile();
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
    console.error("[tachi-merchant-vault] failed to persist merchant vault:", error instanceof Error ? error.message : String(error));
  }
}

/** Test hook: drop the in-memory vault without touching the persisted file. */
export function clearMerchantVault(): void {
  entry = null;
}

export function getMerchantVault(): MerchantVault | null {
  return entry ? publicMerchantVault(entry.vault) : null;
}

/**
 * The key instant payments pay. Merchant-held keys do not need a signer.
 * A demo vault falls back to the loaded adapter when the file predates the
 * stored public key.
 */
export function getMerchantReceivingKey(): { xOnlyKey: string; address: string } | null {
  if (!entry) return null;
  if (entry.active === "merchant" && entry.merchantKey) {
    return { xOnlyKey: entry.merchantKey.xOnlyKey, address: entry.merchantKey.keyAddress };
  }
  const stored = entry.vault.xOnlyKey;
  if (/^[0-9a-f]{64}$/i.test(stored)) {
    return { xOnlyKey: stored.toLowerCase(), address: entry.vault.keyAddress || entry.vault.vaultAddress || "" };
  }
  if (entry.runtime) {
    const key = readXOnlyKey(entry.runtime.adapter, entry.runtime.vaultId);
    if (key) return { xOnlyKey: key, address: entry.vault.vaultAddress ?? "" };
  }
  return null;
}

/** Adapter + vault id for the demo vault. Null when the merchant holds the key, or the demo vault was never created. */
export function getMerchantVaultRuntime(): { adapter: TachiAdapter; vaultId: string } | null {
  if (entry?.active !== "server") return null;
  return entry.runtime ? { adapter: entry.runtime.adapter, vaultId: entry.runtime.vaultId } : null;
}

export function isDepositConsumed(txid: string): boolean {
  return entry?.consumedDepositTxids.includes(txid.toLowerCase()) ?? false;
}

/**
 * Marks a deposit txid as settled, so a later invoice of the same amount
 * cannot re-match it. Persisted immediately: the L1 output stays unspent
 * after registration, so this list is the only thing stopping a double credit.
 */
export function markDepositConsumed(txid: string): void {
  if (!entry) return;
  const normalized = txid.toLowerCase();
  if (!entry.consumedDepositTxids.includes(normalized)) {
    entry.consumedDepositTxids.push(normalized);
    entry.vault.updatedAt = new Date().toISOString();
    persist(false);
  }
}

/**
 * Reads the persisted record without restoring it, so a fresh entry can
 * carry an existing demo mnemonic (plaintext or sealed ciphertext) forward
 * instead of overwriting it. Null when no readable record exists.
 */
function readPersistedRecord(): PersistedMerchantVault | null {
  const file = tachiMerchantVaultFile();
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as PersistedMerchantVault;
  } catch {
    return null;
  }
}

/** Splits a stored mnemonic into usable plaintext vs sealed ciphertext. */
function splitStoredMnemonic(stored: string | null | undefined): { mnemonic: string | null; sealedMnemonic: string | null } {
  if (!stored) return { mnemonic: null, sealedMnemonic: null };
  try {
    return { mnemonic: decryptMnemonic(stored), sealedMnemonic: null };
  } catch {
    return { mnemonic: null, sealedMnemonic: stored };
  }
}

/**
 * Stores a merchant-supplied x-only key and makes it the active receiving
 * key. The mnemonic is not accepted. A previously created demo vault stays
 * on disk so it can be selected again.
 */
export function connectMerchantPublicKey(xOnlyKey: string): MerchantVault {
  const key = xOnlyKey.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) {
    throw new Error("Paste the 64-character x-only public key from your Tachi vault.");
  }
  let keyAddress: string;
  try {
    keyAddress = xOnlyKeyToP2trAddress(key, vaultNetwork());
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`That is not a Tachi vault public key. ${detail}`);
  }
  const now = new Date().toISOString();
  const merchantKey: MerchantKeyRecord = {
    xOnlyKey: key,
    keyAddress,
    createdAt: entry?.merchantKey?.xOnlyKey === key ? entry.merchantKey.createdAt : now,
    updatedAt: now,
  };
  if (!entry) {
    // No restored entry (e.g. an encrypted demo record without its key
    // restores to null). Carry any on-disk demo mnemonic forward so this
    // persist cannot overwrite sealed ciphertext with null.
    const existing = readPersistedRecord();
    const { mnemonic, sealedMnemonic } = splitStoredMnemonic(existing?.mnemonic);
    entry = {
      active: "merchant",
      vault: merchantView(merchantKey),
      runtime: null,
      mnemonic,
      sealedMnemonic,
      merchantKey,
      demo: existing?.demo ?? null,
      consumedDepositTxids: existing?.consumedDepositTxids ?? [],
    };
  } else {
    if (entry.active === "server" && entry.vault.vaultAddress) {
      entry.demo = {
        vaultAddress: entry.vault.vaultAddress,
        fundingAddress: entry.vault.fundingAddress,
        network: entry.vault.network,
        xOnlyKey: entry.vault.xOnlyKey,
        createdAt: entry.vault.createdAt,
      };
    }
    entry.active = "merchant";
    entry.merchantKey = merchantKey;
    entry.vault = merchantView(merchantKey, entry.vault);
  }
  persist(true);
  return publicMerchantVault(entry.vault);
}

/**
 * Creates the demo vault if it does not exist yet, and selects it. The
 * mnemonic must be on disk before the address is ever shown.
 */
export async function ensureMerchantVault(): Promise<MerchantVault> {
  // A sealed demo record must never be replaced by a fresh vault: that
  // would overwrite the ciphertext and strand the original vault funds.
  const sealed = entry?.sealedMnemonic ?? splitStoredMnemonic(readPersistedRecord()?.mnemonic).sealedMnemonic;
  if (sealed && !entry?.runtime) {
    throw new Error(
      "The demo vault record is encrypted and SATSLOOM_VAULT_KEY is missing or wrong; restore the correct key and restart instead of creating a replacement vault over it.",
    );
  }
  if (entry?.runtime && entry.mnemonic && entry.demo) {
    entry.active = "server";
    const xOnlyKey = entry.demo.xOnlyKey || readXOnlyKey(entry.runtime.adapter, entry.runtime.vaultId);
    entry.vault = serverView({
      vaultAddress: entry.demo.vaultAddress,
      fundingAddress: entry.demo.fundingAddress,
      network: entry.runtime.adapter.network || entry.demo.network,
      xOnlyKey,
      createdAt: entry.demo.createdAt,
      updatedAt: new Date().toISOString(),
    });
    entry.demo = {
      vaultAddress: entry.vault.vaultAddress!,
      fundingAddress: entry.vault.fundingAddress,
      network: entry.vault.network,
      xOnlyKey: entry.vault.xOnlyKey,
      createdAt: entry.vault.createdAt,
    };
    persist(false);
    return publicMerchantVault(entry.vault);
  }
  const adapter = adapterFactory();
  const mnemonic = generateMnemonic();
  const vault = await adapter.createVault({ mnemonic });
  const now = new Date().toISOString();
  const xOnlyKey = readXOnlyKey(adapter, vault.id);
  const view = serverView({
    vaultAddress: vault.address,
    fundingAddress: adapter.getFundingAddress(vault.id),
    network: adapter.network,
    xOnlyKey,
    createdAt: now,
    updatedAt: now,
  });
  const previous = entry;
  entry = {
    active: "server",
    vault: view,
    runtime: { adapter, vaultId: vault.id, mnemonic },
    mnemonic,
    sealedMnemonic: null,
    merchantKey: previous?.merchantKey ?? null,
    demo: {
      vaultAddress: view.vaultAddress!,
      fundingAddress: view.fundingAddress,
      network: view.network,
      xOnlyKey: view.xOnlyKey,
      createdAt: view.createdAt,
    },
    consumedDepositTxids: previous?.consumedDepositTxids ?? [],
  };
  persist(true);
  return publicMerchantVault(entry.vault);
}

function isMerchantVaultShape(value: unknown): value is MerchantVault {
  if (!value || typeof value !== "object") return false;
  const vault = value as Partial<MerchantVault>;
  return typeof vault.merchantId === "string";
}

/**
 * Restores the active key after a restart. A demo vault is re-derived from
 * its mnemonic. A merchant-held key is restored from the public key alone.
 */
export async function restoreMerchantVault(): Promise<MerchantVault | null> {
  const file = tachiMerchantVaultFile();
  if (!existsSync(file)) return null;
  let record: PersistedMerchantVault;
  try {
    record = JSON.parse(readFileSync(file, "utf8")) as PersistedMerchantVault;
  } catch (error) {
    console.error("[tachi-merchant-vault] skipping unreadable merchant vault file:", error instanceof Error ? error.message : String(error));
    return null;
  }
  let sealedMnemonic: string | null = null;
  try {
    record.mnemonic = decryptMnemonic(record.mnemonic);
  } catch (error) {
    // Encrypted record without its key: the demo vault stays unavailable
    // (and its record untouched) until the key is restored; a merchant-held
    // key in the same record still restores below. The raw ciphertext is
    // carried on the entry so any later persist writes it back unchanged
    // instead of overwriting it with null.
    console.error("[tachi-merchant-vault] demo vault unavailable:", error instanceof Error ? error.message : String(error));
    sealedMnemonic = record.mnemonic;
    record.mnemonic = null;
  }
  const merchantKey = record.merchantKey?.xOnlyKey ? record.merchantKey : null;
  let runtime: VaultRuntime | null = null;
  let serverVault: MerchantVault | null = null;
  const demoAddress = record.demo?.vaultAddress || (record.active === "merchant" ? null : record.vault?.vaultAddress) || record.vault?.vaultAddress;
  if (record.mnemonic && demoAddress) {
    const expected = demoAddress;
    if (!expected) return merchantKey ? restoreMerchantOnly(record, merchantKey, sealedMnemonic) : null;
    const adapter = adapterFactory();
    const vault = await adapter.createVault({ mnemonic: record.mnemonic });
    if (vault.address !== expected) {
      throw new Error(`Restored merchant vault address mismatch: derived ${vault.address}, expected ${expected}`);
    }
    runtime = { adapter, vaultId: vault.id, mnemonic: record.mnemonic };
    const xOnlyKey = record.vault.xOnlyKey || readXOnlyKey(adapter, vault.id);
    serverVault = serverView({
      vaultAddress: vault.address,
      fundingAddress: record.demo?.fundingAddress ?? record.vault.fundingAddress ?? adapter.getFundingAddress(vault.id),
      network: adapter.network || record.demo?.network || record.vault.network,
      xOnlyKey: record.demo?.xOnlyKey || xOnlyKey,
      createdAt: record.demo?.createdAt || record.vault.createdAt,
      updatedAt: record.vault.updatedAt,
    });
  }
  const active: MerchantCustody = record.active === "merchant" && merchantKey ? "merchant" : serverVault ? "server" : merchantKey ? "merchant" : "server";
  if (!serverVault && !merchantKey) return null;
  if (!isMerchantVaultShape(record.vault) && !merchantKey) return null;
  const view = active === "merchant" && merchantKey
    ? merchantView(merchantKey)
    : serverVault;
  if (!view) return null;
  entry = {
    active,
    vault: view,
    runtime,
    mnemonic: record.mnemonic,
    sealedMnemonic,
    merchantKey,
    demo: serverVault?.vaultAddress
      ? {
        vaultAddress: serverVault.vaultAddress,
        fundingAddress: serverVault.fundingAddress,
        network: serverVault.network,
        xOnlyKey: serverVault.xOnlyKey,
        createdAt: serverVault.createdAt,
      }
      : record.demo ?? null,
    consumedDepositTxids: record.consumedDepositTxids ?? [],
  };
  return publicMerchantVault(entry.vault);
}

function restoreMerchantOnly(record: PersistedMerchantVault, merchantKey: MerchantKeyRecord, sealedMnemonic: string | null = null): MerchantVault {
  entry = {
    active: "merchant",
    vault: merchantView(merchantKey),
    runtime: null,
    mnemonic: null,
    sealedMnemonic,
    merchantKey,
    demo: record.demo ?? null,
    consumedDepositTxids: record.consumedDepositTxids ?? [],
  };
  return publicMerchantVault(entry.vault);
}
