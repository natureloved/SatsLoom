/**
 * Optional locked copy of the merchant's words, in this browser only.
 *
 * The ciphertext never goes to the server. The passphrase is not a backup:
 * clearing site data deletes the copy, and another device cannot unlock it.
 * The written-down words are the backup.
 */

const PREFIX = "satsloom.merchant-key.";

type StoredKey = {
  v: 1;
  salt: string;
  iv: string;
  ciphertext: string;
};

function bytesToB64(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

function b64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const text = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(text.length));
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  return bytes;
}

function tight(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function aesKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: tight(salt), iterations: 150_000, hash: "SHA-256" },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export function hasLocalKey(xOnlyKey: string): boolean {
  try {
    return Boolean(localStorage.getItem(PREFIX + xOnlyKey.toLowerCase()));
  } catch {
    return false;
  }
}

export async function saveLocalKey(xOnlyKey: string, mnemonic: string, passphrase: string): Promise<void> {
  if (passphrase.length < 8) throw new Error("Use a passphrase of at least 8 characters, or skip saving a copy.");
  const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const key = await aesKey(passphrase, salt);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: tight(iv) }, key, new TextEncoder().encode(mnemonic)));
  const record: StoredKey = { v: 1, salt: bytesToB64(salt), iv: bytesToB64(iv), ciphertext: bytesToB64(ciphertext) };
  localStorage.setItem(PREFIX + xOnlyKey.toLowerCase(), JSON.stringify(record));
}

export async function loadLocalKey(xOnlyKey: string, passphrase: string): Promise<string> {
  const raw = localStorage.getItem(PREFIX + xOnlyKey.toLowerCase());
  if (!raw) throw new Error("This browser has no saved copy of that key.");
  const record = JSON.parse(raw) as StoredKey;
  const key = await aesKey(passphrase, b64ToBytes(record.salt));
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: tight(b64ToBytes(record.iv)) }, key, tight(b64ToBytes(record.ciphertext)));
    return new TextDecoder().decode(plain);
  } catch {
    throw new Error("That passphrase did not unlock the saved copy.");
  }
}

/** Words held for this tab only, so a withdrawal can be signed without asking twice. */
let session: { xOnlyKey: string; mnemonic: string } | null = null;

export function rememberSessionMnemonic(xOnlyKey: string, mnemonic: string): void {
  session = { xOnlyKey: xOnlyKey.toLowerCase(), mnemonic };
}

export function sessionMnemonicFor(xOnlyKey: string): string | null {
  if (!session || session.xOnlyKey !== xOnlyKey.toLowerCase()) return null;
  return session.mnemonic;
}

export function clearSessionMnemonic(): void {
  session = null;
}
