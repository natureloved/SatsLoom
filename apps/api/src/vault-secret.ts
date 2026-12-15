import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * Optional app-level encryption for persisted vault mnemonics.
 *
 * The demo/customer/fund vault records are JSON files mirrored into Postgres
 * by durable-sync, so database access alone currently yields signing
 * material. Setting SATSLOOM_VAULT_KEY (kept in the host's env, never in the
 * database) encrypts the mnemonic field with AES-256-GCM before it is
 * written, so the file and its Postgres mirror hold only ciphertext.
 *
 * Behaviour contract:
 * - Key unset: disabled. Mnemonics persist exactly as before (plaintext),
 *   so existing deployments and the live seeded vaults are unaffected.
 * - Key set: new writes are encrypted (`enc:v1:...`). Reads accept both
 *   encrypted records and legacy plaintext records, so enabling the key
 *   needs no migration: records upgrade themselves on their next write.
 * - Encrypted record but key missing or wrong: decryption throws. Callers
 *   log loudly and leave the vault unavailable rather than guessing —
 *   restoring the correct key and restarting recovers it. The ciphertext
 *   record is never overwritten in that state.
 *
 * Generate a key with: openssl rand -base64 32
 * Losing the key loses the vaults it encrypted. Back it up like a mnemonic.
 */

export const VAULT_KEY_ENV = "SATSLOOM_VAULT_KEY";

const PREFIX = "enc:v1:";
const MIN_KEY_LENGTH = 16;

export function isVaultEncryptionEnabled(): boolean {
  return Boolean(process.env[VAULT_KEY_ENV]?.trim());
}

function keyBytes(): Buffer {
  const raw = process.env[VAULT_KEY_ENV]?.trim() ?? "";
  if (raw.length < MIN_KEY_LENGTH) {
    throw new Error(
      `${VAULT_KEY_ENV} is too short (${raw.length} chars); use at least ${MIN_KEY_LENGTH}, ideally the output of: openssl rand -base64 32`,
    );
  }
  // A base64 value that decodes to exactly 32 bytes is used as the raw key;
  // anything else is hashed, so a long passphrase also works.
  const decoded = Buffer.from(raw, "base64");
  if (decoded.length === 32 && decoded.toString("base64") === raw) return decoded;
  return createHash("sha256").update(raw, "utf8").digest();
}

/**
 * Encrypts a mnemonic for persistence. Returns the plaintext unchanged when
 * encryption is disabled, and null for null either way.
 */
export function encryptMnemonic(mnemonic: string | null): string | null {
  if (mnemonic === null) return null;
  if (!isVaultEncryptionEnabled()) return mnemonic;
  if (mnemonic.startsWith(PREFIX)) return mnemonic; // never double-encrypt
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyBytes(), iv);
  const ciphertext = Buffer.concat([cipher.update(mnemonic, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64url")}:${tag.toString("base64url")}:${ciphertext.toString("base64url")}`;
}

/**
 * Decrypts a persisted mnemonic. Legacy plaintext records (no prefix) pass
 * through unchanged, with or without a key configured. Encrypted records
 * throw when the key is missing, too short, or wrong.
 */
export function decryptMnemonic(stored: string | null): string | null {
  if (stored === null) return null;
  if (!stored.startsWith(PREFIX)) return stored;
  if (!isVaultEncryptionEnabled()) {
    throw new Error(
      `persisted vault mnemonic is encrypted but ${VAULT_KEY_ENV} is not set; set the key it was encrypted with and restart`,
    );
  }
  const parts = stored.slice(PREFIX.length).split(":");
  if (parts.length !== 3) throw new Error("persisted vault mnemonic has a malformed enc:v1 envelope");
  const [iv, tag, ciphertext] = parts.map((part) => Buffer.from(part, "base64url"));
  try {
    const decipher = createDecipheriv("aes-256-gcm", keyBytes(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error(
      `could not decrypt persisted vault mnemonic; ${VAULT_KEY_ENV} does not match the key it was encrypted with`,
    );
  }
}
