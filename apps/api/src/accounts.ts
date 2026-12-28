import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { satsloomDataDir } from "./data-dir.ts";
import { scheduleDurableSync } from "./durable-sync.ts";
import { refuseCorruptStateInProduction } from "./corrupt-state.ts";

/**
 * Merchant accounts: email + password, one store per account, bearer
 * sessions. The pre-accounts data belongs to the legacy store, owned by the
 * operator (SATSLOOM_ADMIN_TOKEN), not by any account.
 *
 * Persisted as its own JSON document (accounts.json in the data directory,
 * mirrored to Postgres by durable-sync with the rest of the directory), in
 * the same single-instance style as commerce.json. Passwords are scrypt
 * hashes with a per-account salt; session tokens are random 32-byte values
 * stored only as sha256. Tests keep this in memory unless
 * SATSLOOM_ACCOUNTS_FILE points somewhere.
 */

export const LEGACY_STORE_ID = "legacy";

export const PASSWORD_MIN_LENGTH = 10;
const PASSWORD_MAX_LENGTH = 200;
const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;

/** Auth attempts allowed per client identity + email inside the window, then 429. */
export const AUTH_RATE_LIMIT = 10;
/**
 * Per-IP-only auth ceilings inside the same window (see client-ip.ts):
 * one keyed on the candidate+connecting pair, one on the connecting
 * IP alone. Rotating emails cannot bypass them, so mass registration
 * and credential stuffing from one address stop here even when every
 * attempt names a different account. The candidate ceiling keys on
 * the pair, never the candidate alone, because the candidate is
 * forgeable direct to Render: keyed alone, spoofed attempts naming a
 * victim's IP would burn the victim's ceiling. The connecting
 * ceiling is higher because on the Vercel-rewrite path that address
 * is a shared Vercel egress IP; the candidate-pair ceiling is the
 * tighter bound on the real client there (Vercel egress rotation
 * multiplies it, since each egress forms a new pair), and the
 * connecting ceiling is the bound a direct-to-Render caller cannot
 * rotate away.
 */
export const AUTH_IP_RATE_LIMIT = 30;
export const AUTH_CONNECTING_IP_RATE_LIMIT = 60;
export const AUTH_RATE_WINDOW_MS = 15 * 60_000;

export type AccountRecord = {
  id: string;
  email: string;
  /** `scrypt$N$r$p$saltB64$hashB64` — never the password itself. */
  passwordHash: string;
  storeId: string;
  createdAt: string;
};

export type StoreRecord = {
  id: string;
  name: string;
  /** Null for the legacy store: the operator owns it, no account does. */
  ownerAccountId: string | null;
  createdAt: string;
};

export type SessionRecord = {
  /** sha256 hex of the bearer token. The token itself is never stored. */
  tokenHash: string;
  accountId: string;
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
};

export type PasswordResetRecord = {
  /** sha256 hex of the reset code. The code itself is never stored. */
  codeHash: string;
  accountId: string;
  expiresAt: string;
};

type AccountsState = {
  version: 1;
  accounts: AccountRecord[];
  stores: StoreRecord[];
  sessions: SessionRecord[];
  passwordResets: PasswordResetRecord[];
};

function emptyState(): AccountsState {
  return { version: 1, accounts: [], stores: [], sessions: [], passwordResets: [] };
}

let state: AccountsState = emptyState();

function accountsFile(): string | null {
  const override = process.env.SATSLOOM_ACCOUNTS_FILE?.trim();
  if (override) return override;
  if (process.env.NODE_ENV === "test") return null;
  return join(satsloomDataDir(), "accounts.json");
}

function persist(): void {
  const file = accountsFile();
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    chmodSync(dirname(file), 0o700);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    scheduleDurableSync();
  } catch (error) {
    console.error("[accounts] failed to persist accounts:", error instanceof Error ? error.message : String(error));
  }
}

export function loadAccounts(): void {
  const file = accountsFile();
  if (!file || !existsSync(file)) {
    state = emptyState();
    return;
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<AccountsState>;
    const now = Date.now();
    state = {
      version: 1,
      accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
      stores: Array.isArray(parsed.stores) ? parsed.stores : [],
      sessions: (Array.isArray(parsed.sessions) ? parsed.sessions : []).filter(
        (session) => !session.revokedAt && Date.parse(session.expiresAt) > now,
      ),
      passwordResets: (Array.isArray(parsed.passwordResets) ? parsed.passwordResets : []).filter(
        (reset) => Date.parse(reset.expiresAt) > now,
      ),
    };
  } catch (error) {
    refuseCorruptStateInProduction("accounts", error);
    console.error("[accounts] unreadable accounts file, starting empty:", error instanceof Error ? error.message : String(error));
    state = emptyState();
  }
}

/** Test hook: drop every account/store/session and the rate-limit buckets. */
export function resetAccounts(): void {
  state = emptyState();
  authAttempts.clear();
}

/**
 * The legacy store: everything that existed before accounts (the seeded
 * demo store, its vault, invoices, keys) belongs to it. Created on first
 * use; the operator-facing name follows SATSLOOM_STORE_NAME, so the server
 * re-asserts it at boot. Never owned by an account.
 */
export function ensureLegacyStore(name: string): StoreRecord {
  let legacy = state.stores.find((store) => store.id === LEGACY_STORE_ID);
  if (!legacy) {
    legacy = {
      id: LEGACY_STORE_ID,
      name: name || "SatsLoom",
      ownerAccountId: null,
      createdAt: new Date().toISOString(),
    };
    state.stores.push(legacy);
    persist();
  } else if (name && legacy.name !== name) {
    legacy.name = name;
    persist();
  }
  return legacy;
}

export function listStores(): StoreRecord[] {
  return state.stores.map((store) => ({ ...store }));
}

export function getStore(storeId: string): StoreRecord | null {
  return state.stores.find((store) => store.id === storeId) ?? null;
}

export function storeNameOf(storeId: string, fallback: string): string {
  return getStore(storeId)?.name || fallback;
}

export function publicAccount(account: AccountRecord): { id: string; email: string } {
  return { id: account.id, email: account.email };
}

export function publicStore(store: StoreRecord): { id: string; name: string } {
  return { id: store.id, name: store.name };
}

/* ------------------------------------------------------------------ passwords */

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

function scryptAsync(password: string, salt: Buffer, keylen: number, params: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, params, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || N < 2 || N > 1_048_576) return false;
  const salt = Buffer.from(parts[4], "base64");
  const expected = Buffer.from(parts[5], "base64");
  if (salt.length === 0 || expected.length === 0) return false;
  const actual = await scryptAsync(password, salt, expected.length, { N, r, p });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * A real scrypt hash of a random password, verified against when the email
 * is unknown so login timing does not reveal whether an account exists.
 */
let dummyPasswordHash: Promise<string> | null = null;
function dummyHash(): Promise<string> {
  dummyPasswordHash ??= hashPassword(randomBytes(24).toString("base64url"));
  return dummyPasswordHash;
}

export function passwordPolicyError(password: unknown): string | null {
  if (typeof password !== "string" || password.length < PASSWORD_MIN_LENGTH) {
    return `Password must be at least ${PASSWORD_MIN_LENGTH} characters.`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) return "Password is too long.";
  return null;
}

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

export function normalizeStoreName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim().slice(0, 80);
  if (!name || /[\u0000-\u001f]/.test(name)) return null;
  return name;
}

/* ------------------------------------------------------------------ sessions */

function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function issueSession(accountId: string): { sessionToken: string; expiresAt: string } {
  const sessionToken = randomBytes(32).toString("base64url");
  const now = Date.now();
  const expiresAt = new Date(now + SESSION_TTL_MS).toISOString();
  // Prune dead sessions while we are here; the file stays small.
  state.sessions = state.sessions.filter(
    (session) => !session.revokedAt && Date.parse(session.expiresAt) > now,
  );
  state.sessions.push({
    tokenHash: hashSessionToken(sessionToken),
    accountId,
    createdAt: new Date(now).toISOString(),
    expiresAt,
  });
  persist();
  return { sessionToken, expiresAt };
}

export type SessionContext = { account: AccountRecord; store: StoreRecord; session: SessionRecord };

/** Resolve a bearer session token. Null for unknown, expired, or revoked. */
export function resolveSession(token: string | undefined): SessionContext | null {
  if (!token) return null;
  const digest = Buffer.from(hashSessionToken(token));
  const session = state.sessions.find((candidate) => {
    const stored = Buffer.from(candidate.tokenHash);
    return stored.length === digest.length && timingSafeEqual(stored, digest);
  });
  if (!session || session.revokedAt || Date.parse(session.expiresAt) <= Date.now()) return null;
  const account = state.accounts.find((candidate) => candidate.id === session.accountId);
  if (!account) return null;
  const store = getStore(account.storeId);
  if (!store) return null;
  return { account, store, session };
}

export function revokeSession(token: string | undefined): boolean {
  if (!token) return false;
  const digest = hashSessionToken(token);
  const session = state.sessions.find((candidate) => candidate.tokenHash === digest);
  if (!session || session.revokedAt) return false;
  session.revokedAt = new Date().toISOString();
  persist();
  return true;
}

/* ------------------------------------------------------------------ auth flows */

export type AuthResult =
  | { ok: true; account: AccountRecord; store: StoreRecord; sessionToken: string; expiresAt: string }
  | { ok: false; status: number; error: string };

/**
 * Register one account with its one store. The duplicate-email answer is
 * deliberately generic (same words whatever collided) and the password is
 * hashed before the duplicate check, so neither the body nor the timing
 * enumerates registered emails. The check-and-insert after the hash is
 * synchronous, so concurrent registrations of one email cannot both win
 * in this single process.
 */
export async function registerAccount(input: {
  email: unknown;
  password: unknown;
  storeName: unknown;
}): Promise<AuthResult> {
  const email = normalizeEmail(input.email);
  if (!email) return { ok: false, status: 400, error: "Enter a valid email address." };
  const policyError = passwordPolicyError(input.password);
  if (policyError) return { ok: false, status: 400, error: policyError };
  const storeName = normalizeStoreName(input.storeName);
  if (!storeName) return { ok: false, status: 400, error: "Give your store a name." };

  const passwordHash = await hashPassword(input.password as string);
  if (state.accounts.some((account) => account.email === email)) {
    return { ok: false, status: 409, error: "Could not create that account. Try signing in, or use a different email." };
  }
  const now = new Date().toISOString();
  const store: StoreRecord = {
    id: `store_${randomBytes(9).toString("base64url")}`,
    name: storeName,
    ownerAccountId: null,
    createdAt: now,
  };
  const account: AccountRecord = {
    id: `acct_${randomBytes(9).toString("base64url")}`,
    email,
    passwordHash,
    storeId: store.id,
    createdAt: now,
  };
  store.ownerAccountId = account.id;
  state.stores.push(store);
  state.accounts.push(account);
  const { sessionToken, expiresAt } = issueSession(account.id);
  return { ok: true, account, store, sessionToken, expiresAt };
}

/** Identical failure for unknown email and wrong password, body and timing. */
export async function loginAccount(input: { email: unknown; password: unknown }): Promise<AuthResult> {
  const email = normalizeEmail(input.email);
  const password = typeof input.password === "string" ? input.password : "";
  const account = email ? state.accounts.find((candidate) => candidate.email === email) : undefined;
  const stored = account?.passwordHash ?? (await dummyHash());
  const matches = await verifyPassword(password, stored);
  if (!account || !matches) {
    return { ok: false, status: 401, error: "Email or password is incorrect." };
  }
  const store = getStore(account.storeId);
  if (!store) return { ok: false, status: 401, error: "Email or password is incorrect." };
  const { sessionToken, expiresAt } = issueSession(account.id);
  return { ok: true, account, store, sessionToken, expiresAt };
}

/**
 * Change the password and revoke every other session. The session that
 * made the change stays signed in.
 */
export async function changePassword(
  context: SessionContext,
  input: { currentPassword: unknown; newPassword: unknown },
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const current = typeof input.currentPassword === "string" ? input.currentPassword : "";
  if (!(await verifyPassword(current, context.account.passwordHash))) {
    return { ok: false, status: 401, error: "Current password is incorrect." };
  }
  const policyError = passwordPolicyError(input.newPassword);
  if (policyError) return { ok: false, status: 400, error: policyError };
  context.account.passwordHash = await hashPassword(input.newPassword as string);
  const now = new Date().toISOString();
  for (const session of state.sessions) {
    if (session.accountId === context.account.id && session.tokenHash !== context.session.tokenHash && !session.revokedAt) {
      session.revokedAt = now;
    }
  }
  persist();
  return { ok: true };
}

const PASSWORD_RESET_TTL_MS = 60 * 60_000;

/** One live code per account; issuing a new one replaces the old one. */
export function issuePasswordReset(emailInput: unknown): { code: string; expiresAt: string } | null {
  const email = normalizeEmail(emailInput);
  const account = email ? state.accounts.find((candidate) => candidate.email === email) : undefined;
  if (!account) return null;
  const now = Date.now();
  const code = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now + PASSWORD_RESET_TTL_MS).toISOString();
  state.passwordResets = state.passwordResets.filter(
    (reset) => reset.accountId !== account.id && Date.parse(reset.expiresAt) > now,
  );
  state.passwordResets.push({ codeHash: hashSessionToken(code), accountId: account.id, expiresAt });
  persist();
  return { code, expiresAt };
}

export async function resetPasswordWithCode(
  code: unknown,
  newPassword: unknown,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const invalid = { ok: false as const, status: 400, error: "This reset code is invalid or has expired." };
  if (typeof code !== "string" || !code) return invalid;
  const policyError = passwordPolicyError(newPassword);
  if (policyError) return { ok: false, status: 400, error: policyError };
  const codeHash = hashSessionToken(code);
  const usable = (reset: PasswordResetRecord) =>
    reset.codeHash === codeHash && Date.parse(reset.expiresAt) > Date.now();
  if (!state.passwordResets.some(usable)) return invalid;
  const passwordHash = await hashPassword(newPassword as string);
  // Re-check after the await and consume synchronously: single use holds
  // even when two requests race with the same code.
  const reset = state.passwordResets.find(usable);
  const account = reset && state.accounts.find((candidate) => candidate.id === reset.accountId);
  if (!reset || !account) return invalid;
  state.passwordResets = state.passwordResets.filter((candidate) => candidate !== reset);
  account.passwordHash = passwordHash;
  state.sessions = state.sessions.filter((session) => session.accountId !== account.id);
  persist();
  return { ok: true };
}

export function renameStore(context: SessionContext, name: unknown): StoreRecord | null {
  const normalized = normalizeStoreName(name);
  if (!normalized) return null;
  context.store.name = normalized;
  persist();
  return context.store;
}

/* ------------------------------------------------------------------ rate limit */

const authAttempts = new Map<string, { startedAt: number; count: number }>();

function bumpAuthBucket(key: string, now: number): number {
  let bucket = authAttempts.get(key);
  if (!bucket || now - bucket.startedAt >= AUTH_RATE_WINDOW_MS) {
    bucket = { startedAt: now, count: 0 };
    authAttempts.set(key, bucket);
  }
  bucket.count += 1;
  return bucket.count;
}

/** Current count without recording an attempt; expired windows read 0. */
function peekAuthBucket(key: string, now: number): number {
  const bucket = authAttempts.get(key);
  if (!bucket || now - bucket.startedAt >= AUTH_RATE_WINDOW_MS) return 0;
  return bucket.count;
}

/**
 * Auth attempt budgets for register/login/change-password. Returns
 * true when the attempt is over any budget (caller answers 429).
 * Active in tests too, unlike the general API limiter, so the limits
 * are provable.
 *
 * The per-email budget keys on candidateIp + connectingIp + email
 * (client-ip.ts): two clients behind different proxy chains get
 * independent buckets, and a direct-to-Render caller spoofing a
 * victim's candidate IP cannot burn the victim's budget because the
 * connecting IP differs. The candidate ceiling keys on the
 * candidate+connecting pair for the same reason — the candidate
 * alone is forgeable direct to Render, so keying on it alone would
 * let spoofed attempts lock the named victim out via Vercel. The
 * connecting ceiling keys on the connecting IP alone, so rotating
 * emails or candidate IPs does not bypass it. Vercel egress rotation
 * multiplies the candidate-pair bound (each egress is a new pair);
 * the connecting ceiling still bounds direct-to-Render rotation.
 *
 * Buckets are peeked before any is bumped: an attempt already over
 * the email or candidate budget records nothing, so it cannot keep
 * bumping the shared connecting bucket and burn the connecting
 * ceiling for every other user on the same Vercel egress.
 */
export function authRateLimited(
  identity: { candidateIp: string; connectingIp: string },
  emailKey: string,
  now = Date.now(),
): boolean {
  const emailBucket =
    `email:${identity.connectingIp}|${identity.candidateIp}:${emailKey.toLowerCase()}`;
  const candidateBucket = `ip:${identity.connectingIp}|${identity.candidateIp}`;
  const connectingBucket = `connecting:${identity.connectingIp}`;
  if (authAttempts.size > 5_000) {
    for (const [bucketKey, value] of authAttempts) {
      if (now - value.startedAt >= AUTH_RATE_WINDOW_MS) authAttempts.delete(bucketKey);
    }
  }
  if (
    peekAuthBucket(emailBucket, now) >= AUTH_RATE_LIMIT ||
    peekAuthBucket(candidateBucket, now) >= AUTH_IP_RATE_LIMIT ||
    peekAuthBucket(connectingBucket, now) >= AUTH_CONNECTING_IP_RATE_LIMIT
  ) {
    return true;
  }
  bumpAuthBucket(emailBucket, now);
  bumpAuthBucket(candidateBucket, now);
  bumpAuthBucket(connectingBucket, now);
  return false;
}

loadAccounts();
