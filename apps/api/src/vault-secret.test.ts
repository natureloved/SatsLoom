import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearMerchantVault,
  connectMerchantPublicKey,
  ensureMerchantVault,
  markDepositConsumed,
  restoreMerchantVault,
  setTachiMerchantVaultAdapterFactory,
  tachiMerchantVaultFile,
  type TachiAdapter,
} from "./tachi-merchant-vault.ts";
import { decryptMnemonic, encryptMnemonic, isVaultEncryptionEnabled } from "./vault-secret.ts";

const MNEMONIC = "abandon ability able about above absent absorb abstract absurd abuse access accident";
const KEY = "test-vault-key-with-plenty-of-entropy-0123456789";

beforeEach(() => {
  delete process.env.SATSLOOM_VAULT_KEY;
});

afterEach(() => {
  delete process.env.SATSLOOM_VAULT_KEY;
});

describe("vault-secret", () => {
  it("passes plaintext through unchanged when no key is configured", () => {
    expect(isVaultEncryptionEnabled()).toBe(false);
    expect(encryptMnemonic(MNEMONIC)).toBe(MNEMONIC);
    expect(decryptMnemonic(MNEMONIC)).toBe(MNEMONIC);
    expect(encryptMnemonic(null)).toBeNull();
    expect(decryptMnemonic(null)).toBeNull();
  });

  it("round-trips through AES-256-GCM when a key is configured", () => {
    process.env.SATSLOOM_VAULT_KEY = KEY;
    const stored = encryptMnemonic(MNEMONIC);
    expect(stored).toMatch(/^enc:v1:/);
    expect(stored).not.toContain("abandon");
    expect(decryptMnemonic(stored)).toBe(MNEMONIC);
    // Random IV: encrypting twice never yields the same envelope.
    expect(encryptMnemonic(MNEMONIC)).not.toBe(stored);
    // Never double-encrypts an already-encrypted value.
    expect(encryptMnemonic(stored)).toBe(stored);
  });

  it("accepts a base64 32-byte key", () => {
    process.env.SATSLOOM_VAULT_KEY = Buffer.alloc(32, 7).toString("base64");
    expect(decryptMnemonic(encryptMnemonic(MNEMONIC))).toBe(MNEMONIC);
  });

  it("still loads legacy plaintext records after a key is configured", () => {
    process.env.SATSLOOM_VAULT_KEY = KEY;
    expect(decryptMnemonic(MNEMONIC)).toBe(MNEMONIC);
  });

  it("refuses to decrypt an encrypted record without the key", () => {
    process.env.SATSLOOM_VAULT_KEY = KEY;
    const stored = encryptMnemonic(MNEMONIC);
    delete process.env.SATSLOOM_VAULT_KEY;
    expect(() => decryptMnemonic(stored)).toThrow(/SATSLOOM_VAULT_KEY is not set/);
  });

  it("refuses to decrypt with the wrong key or a tampered envelope", () => {
    process.env.SATSLOOM_VAULT_KEY = KEY;
    const stored = encryptMnemonic(MNEMONIC) as string;
    process.env.SATSLOOM_VAULT_KEY = "a-different-key-with-plenty-of-entropy-9876543210";
    expect(() => decryptMnemonic(stored)).toThrow(/does not match/);
    process.env.SATSLOOM_VAULT_KEY = KEY;
    const tampered = stored.slice(0, -2) + (stored.endsWith("A") ? "B" : "A") + stored.slice(-1);
    expect(() => decryptMnemonic(tampered)).toThrow(/does not match/);
    expect(() => decryptMnemonic("enc:v1:not-a-real-envelope")).toThrow(/malformed/);
  });

  it("refuses a too-short key instead of encrypting weakly", () => {
    process.env.SATSLOOM_VAULT_KEY = "short";
    expect(() => encryptMnemonic(MNEMONIC)).toThrow(/too short/);
  });
});

describe("vault-secret wired into merchant vault persistence", () => {
  let vaultDir: string;

  function stubAdapter(): TachiAdapter {
    return {
      network: "signet",
      getExplorerUrl: (txid: string) => `https://signet.tachibtcscan.com/tx/${txid}`,
      createVault: async () => ({ id: "tb1p_stub", address: "tb1p_stub", csvDelay: 1008 }),
      getFundingAddress: () => "tb1q_stub",
    } as unknown as TachiAdapter;
  }

  beforeEach(() => {
    vaultDir = mkdtempSync(join(tmpdir(), "satsloom-vault-secret-"));
    process.env.SATSLOOM_TACHI_MERCHANT_VAULT_FILE = join(vaultDir, "merchant-vault.json");
    clearMerchantVault();
    setTachiMerchantVaultAdapterFactory(() => stubAdapter());
  });

  afterEach(() => {
    setTachiMerchantVaultAdapterFactory(null);
    delete process.env.SATSLOOM_TACHI_MERCHANT_VAULT_FILE;
    clearMerchantVault();
    rmSync(vaultDir, { recursive: true, force: true });
  });

  it("persists ciphertext with a key set and restores after a restart", async () => {
    process.env.SATSLOOM_VAULT_KEY = KEY;
    const created = await ensureMerchantVault();
    const record = JSON.parse(readFileSync(tachiMerchantVaultFile(), "utf8")) as { mnemonic: string };
    expect(record.mnemonic).toMatch(/^enc:v1:/);
    expect(record.mnemonic.split(" ").length).toBe(1); // not a word phrase anymore

    clearMerchantVault();
    const restored = await restoreMerchantVault();
    expect(restored?.vaultAddress).toBe(created.vaultAddress);
  });

  it("loads a legacy plaintext record with a key configured, then upgrades it on write", async () => {
    // Create without a key: legacy plaintext record, as on the live deployment.
    const created = await ensureMerchantVault();
    const before = JSON.parse(readFileSync(tachiMerchantVaultFile(), "utf8")) as { mnemonic: string };
    expect(before.mnemonic).not.toMatch(/^enc:v1:/);

    // Enable encryption and restart: the plaintext record still loads.
    process.env.SATSLOOM_VAULT_KEY = KEY;
    clearMerchantVault();
    const restored = await restoreMerchantVault();
    expect(restored?.vaultAddress).toBe(created.vaultAddress);

    // The next persist (restore itself does not rewrite) upgrades the record.
    const { markDepositConsumed } = await import("./tachi-merchant-vault.ts");
    markDepositConsumed("c".repeat(64));
    const after = JSON.parse(readFileSync(tachiMerchantVaultFile(), "utf8")) as { mnemonic: string };
    expect(after.mnemonic).toMatch(/^enc:v1:/);
    expect(decryptMnemonic(after.mnemonic)).toBe(before.mnemonic);
  });

  it("leaves the encrypted record untouched when the key is missing at restore", async () => {
    process.env.SATSLOOM_VAULT_KEY = KEY;
    await ensureMerchantVault();
    const file = tachiMerchantVaultFile();
    const onDisk = readFileSync(file, "utf8");

    delete process.env.SATSLOOM_VAULT_KEY;
    clearMerchantVault();
    const restored = await restoreMerchantVault();
    expect(restored).toBeNull(); // demo vault unavailable, not silently recreated
    expect(readFileSync(file, "utf8")).toBe(onDisk); // ciphertext preserved for recovery

    // Restoring the key recovers the vault.
    process.env.SATSLOOM_VAULT_KEY = KEY;
    clearMerchantVault();
    expect((await restoreMerchantVault())?.vaultAddress).toBe("tb1p_stub");
  });

  it("keeps current plaintext behaviour when the key is never set", async () => {
    await ensureMerchantVault();
    const record = JSON.parse(readFileSync(tachiMerchantVaultFile(), "utf8")) as { mnemonic: string };
    expect(record.mnemonic.split(" ").length).toBe(24);
    clearMerchantVault();
    expect((await restoreMerchantVault())?.vaultAddress).toBe("tb1p_stub");
    // A hand-written legacy file also loads.
    const legacy = { ...record, mnemonic: MNEMONIC };
    writeFileSync(tachiMerchantVaultFile(), JSON.stringify(legacy));
    clearMerchantVault();
    await restoreMerchantVault(); // stub adapter accepts any mnemonic
  });

  it("never overwrites sealed ciphertext when a merchant key persists without the vault key", async () => {
    const X_ONLY = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    process.env.SATSLOOM_VAULT_KEY = KEY;
    await ensureMerchantVault();
    connectMerchantPublicKey(X_ONLY); // record now holds merchantKey + enc:v1: demo mnemonic
    const sealed = (JSON.parse(readFileSync(tachiMerchantVaultFile(), "utf8")) as { mnemonic: string }).mnemonic;
    expect(sealed).toMatch(/^enc:v1:/);

    // Restart with the key missing: merchant key restores, demo stays sealed.
    delete process.env.SATSLOOM_VAULT_KEY;
    clearMerchantVault();
    const restored = await restoreMerchantVault();
    expect(restored?.custody).toBe("merchant");

    // Routine persists must write the ciphertext back unchanged, not null.
    connectMerchantPublicKey(X_ONLY);
    let record = JSON.parse(readFileSync(tachiMerchantVaultFile(), "utf8")) as { mnemonic: string | null };
    expect(record.mnemonic).toBe(sealed);
    markDepositConsumed("d".repeat(64));
    record = JSON.parse(readFileSync(tachiMerchantVaultFile(), "utf8")) as { mnemonic: string | null };
    expect(record.mnemonic).toBe(sealed);

    // Creating a replacement demo vault over the sealed record is refused.
    await expect(ensureMerchantVault()).rejects.toThrow(/SATSLOOM_VAULT_KEY/);
    record = JSON.parse(readFileSync(tachiMerchantVaultFile(), "utf8")) as { mnemonic: string | null };
    expect(record.mnemonic).toBe(sealed);

    // Restoring the key recovers the demo vault.
    process.env.SATSLOOM_VAULT_KEY = KEY;
    clearMerchantVault();
    expect((await restoreMerchantVault())?.custody).toBe("merchant");
    expect((await ensureMerchantVault()).vaultAddress).toBe("tb1p_stub");
  });

  it("preserves sealed ciphertext when connecting a key with no restored entry", async () => {
    const X_ONLY = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    process.env.SATSLOOM_VAULT_KEY = KEY;
    await ensureMerchantVault(); // demo-only record, no merchantKey
    const sealed = (JSON.parse(readFileSync(tachiMerchantVaultFile(), "utf8")) as { mnemonic: string }).mnemonic;
    expect(sealed).toMatch(/^enc:v1:/);

    delete process.env.SATSLOOM_VAULT_KEY;
    clearMerchantVault();
    expect(await restoreMerchantVault()).toBeNull(); // nothing restores without the key

    connectMerchantPublicKey(X_ONLY);
    const record = JSON.parse(readFileSync(tachiMerchantVaultFile(), "utf8")) as { mnemonic: string | null };
    expect(record.mnemonic).toBe(sealed);
  });
});
