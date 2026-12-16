import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * Per-endpoint webhook signing secrets.
 *
 * Unlike an API key (verified by hash), a signing secret must be
 * recoverable by the server on every delivery, so hashing is not an
 * option. The secret is generated per endpoint, shown to the merchant
 * exactly once at creation/rotation, and stored encrypted with
 * AES-256-GCM whenever key material exists in the API host's environment
 * (never in the database the commerce file is mirrored to):
 *
 *   SATSLOOM_WEBHOOK_ENCRYPTION_KEY  (preferred; dedicated to webhooks)
 *   SATSLOOM_VAULT_KEY               (the vault-mnemonic key, if set)
 *   SATSLOOM_ADMIN_TOKEN             (operator token; already required
 *                                     in production, so a deployed API
 *                                     encrypts by default)
 *   SATSLOOM_PROOF_SECRET            (last-resort existing secret)
 *
 * With none of those set (local demo), the secret is stored with an
 * explicit `plain:` prefix in the mode-0600 commerce file, exactly as
 * vault mnemonics behave without SATSLOOM_VAULT_KEY. Setting any of the
 * variables later upgrades records on their next write (create/rotate);
 * existing `plain:` records keep working and are never silently broken.
 *
 * Rotating the environment value an endpoint was encrypted under makes
 * that endpoint's secret undecryptable: deliveries fail visibly in the
 * log, and rotating the endpoint secret in the console (which re-encrypts
 * under the new value) fixes it. The ciphertext is never overwritten by
 * a failed decrypt.
 */

export const WEBHOOK_ENCRYPTION_KEY_ENV = "SATSLOOM_WEBHOOK_ENCRYPTION_KEY";

const KEY_ENVS = [
  WEBHOOK_ENCRYPTION_KEY_ENV,
  "SATSLOOM_VAULT_KEY",
  "SATSLOOM_ADMIN_TOKEN",
  "SATSLOOM_PROOF_SECRET",
] as const;

const ENC_PREFIX = "enc:v1:";
const PLAIN_PREFIX = "plain:";
const MIN_KEY_LENGTH = 16;

function keyMaterial(): string | null {
  for (const name of KEY_ENVS) {
    const value = process.env[name]?.trim();
    if (value && value.length >= MIN_KEY_LENGTH) return value;
  }
  return null;
}

export function isWebhookSecretEncryptionEnabled(): boolean {
  return keyMaterial() !== null;
}

function keyBytes(material: string): Buffer {
  // A base64 value decoding to exactly 32 bytes is the raw key; anything
  // else is hashed, so a long passphrase/token also works. Domain-separate
  // from vault-mnemonic encryption so one key never serves two purposes
  // byte-for-byte.
  const decoded = Buffer.from(material, "base64");
  const base = decoded.length === 32 && decoded.toString("base64") === material
    ? decoded
    : createHash("sha256").update(material, "utf8").digest();
  return createHash("sha256").update("satsloom-webhook-secret:v1:").update(base).digest();
}

/** A fresh signing secret: `whsec_` + 32 random bytes, shown once. */
export function newWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

/** Encrypt a secret for persistence (`enc:v1:...`, or `plain:...` keyless). */
export function encryptWebhookSecret(secret: string): string {
  const material = keyMaterial();
  if (!material) return `${PLAIN_PREFIX}${secret}`;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyBytes(material), iv);
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString("base64url")}:${tag.toString("base64url")}:${ciphertext.toString("base64url")}`;
}

/**
 * Recover a stored secret for signing. Throws with an operator-actionable
 * message when the record is encrypted but no matching key is configured;
 * the delivery then fails visibly instead of signing with a wrong secret.
 */
export function decryptWebhookSecret(stored: string): string {
  if (stored.startsWith(PLAIN_PREFIX)) return stored.slice(PLAIN_PREFIX.length);
  if (!stored.startsWith(ENC_PREFIX)) {
    throw new Error("stored webhook secret has an unknown format; rotate the endpoint secret in the console");
  }
  const material = keyMaterial();
  if (!material) {
    throw new Error(
      `webhook endpoint secret is encrypted but no encryption key is configured; restore ${WEBHOOK_ENCRYPTION_KEY_ENV} (or the value it was encrypted under) or rotate the endpoint secret`,
    );
  }
  const parts = stored.slice(ENC_PREFIX.length).split(":");
  if (parts.length !== 3) throw new Error("stored webhook secret has a malformed enc:v1 envelope; rotate the endpoint secret");
  const [iv, tag, ciphertext] = parts.map((part) => Buffer.from(part, "base64url"));
  try {
    const decipher = createDecipheriv("aes-256-gcm", keyBytes(material), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new Error(
      "could not decrypt the webhook endpoint secret; the configured encryption key does not match the one it was stored under — restore it or rotate the endpoint secret",
    );
  }
}
