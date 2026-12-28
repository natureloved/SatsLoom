import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { StoreCurrency } from "@satsloom/domain";
import type { PreparedTransfer } from "./payout-prepare.ts";
import type { BtcPrices } from "./rates.ts";
import { LEGACY_STORE_ID } from "./accounts.ts";
import { satsloomDataDir } from "./data-dir.ts";
import { scheduleDurableSync } from "./durable-sync.ts";
import { refuseCorruptStateInProduction } from "./corrupt-state.ts";
import { decryptWebhookSecret, encryptWebhookSecret, newWebhookSecret } from "./webhook-secret.ts";

/**
 * Store settings, API keys, payment links, and merchant payout history,
 * scoped by storeId. Records written before merchant accounts have no
 * storeId and belong to the legacy store; every function defaults to it,
 * so pre-accounts callers keep their meaning.
 *
 * Kept in its own JSON file (mirrored to Postgres with the rest of the data
 * directory) so the invoice ledger's save shape stays unchanged. Tests keep
 * this in memory. Secrets are stored only as sha256; the full key is returned
 * once, at creation.
 */

export const API_SCOPES = [
  "invoices:write",
  "invoices:read",
  "links:write",
  "payouts:write",
  "payouts:read",
  "webhooks:manage",
] as const;

export type ApiScope = (typeof API_SCOPES)[number];

export type StoreSettings = {
  currency: StoreCurrency;
  sandbox: boolean;
  webhookUrl?: string;
};

export type ApiKeyRecord = {
  id: string;
  /** Owning store. Absent on pre-accounts records: the legacy store. */
  storeId?: string;
  label: string;
  prefix: string;
  hash: string;
  scopes: ApiScope[];
  sandbox: boolean;
  createdAt: string;
  revokedAt?: string;
};

export type PaymentLink = {
  id: string;
  storeId?: string;
  title: string;
  kind: "fixed" | "open";
  currency: StoreCurrency;
  /** Fixed links only. Fiat major units, or sats. */
  amount?: string;
  note?: string;
  active: boolean;
  createdAt: string;
};

/**
 * A sellable thing on the point of sale. Priced in sats or in fiat
 * (USD/NGN major units, canonical `10.00`), following the same pricing
 * rules as invoices and payment links. Inactive items stay in the
 * console but leave the till.
 */
export type StoreItem = {
  id: string;
  storeId?: string;
  name: string;
  currency: StoreCurrency;
  price: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
};

export const MAX_STORE_ITEMS = 200;

export type MerchantPayoutStatus = "sent" | "not-sent" | "failed" | "awaiting-signature" | "submitting" | "cancelled" | "expired";

/** How long a prepared withdrawal holds its input while awaiting a signature. */
export const PAYOUT_RESERVATION_TTL_MS = 30 * 60_000;
/** How long the input is held while the unsigned transfer is being built. */
export const PAYOUT_PREPARE_TTL_MS = 5 * 60_000;
/** A submit claim older than this is treated as abandoned by a crashed process. */
export const PAYOUT_SUBMIT_CLAIM_TTL_MS = 5 * 60_000;

export type VtxoReservation = {
  vtxoId: string;
  storeId?: string;
  /** Opaque owner token; only the holder may release or bind the reservation. */
  token: string;
  purpose: "prepare" | "awaiting-signature" | "submitting" | "server-transfer";
  payoutId?: string;
  createdAt: string;
  expiresAt: string;
};

export type MerchantPayout = {
  id: string;
  storeId?: string;
  amountSats: string;
  destination: string;
  destinationKind: "x-only" | "signet-address" | "mainnet-address";
  status: MerchantPayoutStatus;
  simulation: false;
  executed: boolean;
  note: string;
  transferHash?: string;
  explorerUrl?: string;
  feeSats?: string;
  /** Unsigned transfer, present until the merchant signs it. No private key. */
  prepared?: PreparedTransfer;
  /** When the input reservation lapses; after this the VTXO may be reused. */
  reservationExpiresAt?: string;
  /** When the current submit attempt claimed this payout. */
  submissionClaimedAt?: string;
  /**
   * A submit attempt may have reached the daemon, so cancelling must not free
   * the input until the bounded reservation window closes or a retry succeeds.
   */
  submissionUncertain?: boolean;
  createdAt: string;
};

/**
 * A merchant-managed webhook endpoint (self-serve). The signing secret is
 * shown once at creation/rotation and stored encrypted (see
 * webhook-secret.ts); `secretPrefix` is the only part ever listed again.
 * The legacy single store webhookUrl in settings keeps working alongside
 * endpoints — see README "Webhooks".
 */
export type WebhookEndpointRecord = {
  id: string;
  storeId?: string;
  url: string;
  description?: string;
  enabled: boolean;
  /** `enc:v1:...` ciphertext, or `plain:...` when no key is configured. */
  secretStored: string;
  secretPrefix: string;
  createdAt: string;
  updatedAt: string;
};

export type PublicWebhookEndpoint = {
  id: string;
  url: string;
  description?: string;
  enabled: boolean;
  secretPrefix: string;
  createdAt: string;
  updatedAt: string;
};

export type SpendableCredit = {
  vtxoId: string;
  storeId?: string;
  fundingTxid: string;
  fundingVout: number;
  amountSats: string;
};

type CommerceState = {
  /** Legacy store settings, mirrored for rollback. settingsByStore wins. */
  settings: StoreSettings;
  settingsByStore: Record<string, StoreSettings>;
  keys: ApiKeyRecord[];
  links: PaymentLink[];
  items: StoreItem[];
  payouts: MerchantPayout[];
  /** Change outputs from a real withdrawal, spendable on the next one. */
  credits: SpendableCredit[];
  spentVtxos: string[];
  /** Inputs held by an in-flight withdrawal; persisted so a restart keeps the hold. */
  vtxoReservations: VtxoReservation[];
  /** Merchant-managed webhook endpoints; absent in pre-endpoint files. */
  webhookEndpoints: WebhookEndpointRecord[];
  lastPrices?: BtcPrices;
};

const DEFAULT_SETTINGS: StoreSettings = { currency: "sats", sandbox: false };

function emptyState(): CommerceState {
  return { settings: { ...DEFAULT_SETTINGS }, settingsByStore: {}, keys: [], links: [], items: [], payouts: [], credits: [], spentVtxos: [], vtxoReservations: [], webhookEndpoints: [] };
}

/** The store a record belongs to; pre-accounts records are the legacy store's. */
export function recordStoreId(record: { storeId?: string }): string {
  return record.storeId || LEGACY_STORE_ID;
}

function settingsOf(storeId: string): StoreSettings {
  let settings = state.settingsByStore[storeId];
  if (!settings) {
    settings = storeId === LEGACY_STORE_ID ? { ...state.settings } : { ...DEFAULT_SETTINGS };
    state.settingsByStore[storeId] = settings;
  }
  return settings;
}

let state: CommerceState = emptyState();

function commerceFile(): string | null {
  const override = process.env.SATSLOOM_COMMERCE_FILE?.trim();
  if (override) return override;
  if (process.env.NODE_ENV === "test") return null;
  return join(satsloomDataDir(), "commerce.json");
}

function persist(): void {
  const file = commerceFile();
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    chmodSync(dirname(file), 0o700);
    // Keep the top-level `settings` as the legacy store's, so a rollback to
    // pre-accounts code still reads the legacy store's settings.
    state.settings = { ...settingsOf(LEGACY_STORE_ID) };
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    scheduleDurableSync();
  } catch (error) {
    console.error("[commerce] failed to persist store settings:", error instanceof Error ? error.message : String(error));
  }
}

export function loadCommerce(): void {
  const file = commerceFile();
  if (!file || !existsSync(file)) return;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<CommerceState>;
    const cleanSettings = (raw: Partial<StoreSettings> | undefined): StoreSettings => ({
      currency: raw?.currency === "USD" || raw?.currency === "NGN" ? raw.currency : "sats",
      sandbox: raw?.sandbox === true,
      webhookUrl: typeof raw?.webhookUrl === "string" ? raw.webhookUrl : undefined,
    });
    const settingsByStore: Record<string, StoreSettings> = {};
    const rawByStore = (parsed as { settingsByStore?: Record<string, Partial<StoreSettings>> }).settingsByStore;
    if (rawByStore && typeof rawByStore === "object") {
      for (const [storeId, raw] of Object.entries(rawByStore)) settingsByStore[storeId] = cleanSettings(raw);
    }
    state = {
      settings: cleanSettings(parsed.settings),
      settingsByStore,
      keys: Array.isArray(parsed.keys) ? parsed.keys : [],
      links: Array.isArray(parsed.links) ? parsed.links : [],
      items: Array.isArray(parsed.items)
        ? parsed.items.filter((row): row is StoreItem =>
            Boolean(row) && typeof row.id === "string" && typeof row.name === "string" &&
            typeof row.price === "string" &&
            (row.currency === "sats" || row.currency === "USD" || row.currency === "NGN"))
        : [],
      payouts: Array.isArray(parsed.payouts) ? parsed.payouts : [],
      credits: Array.isArray(parsed.credits) ? parsed.credits : [],
      spentVtxos: Array.isArray(parsed.spentVtxos) ? parsed.spentVtxos : [],
      vtxoReservations: Array.isArray(parsed.vtxoReservations)
        ? parsed.vtxoReservations.filter((row): row is VtxoReservation =>
            Boolean(row) && typeof row.vtxoId === "string" && typeof row.token === "string" && typeof row.expiresAt === "string")
        : [],
      webhookEndpoints: Array.isArray(parsed.webhookEndpoints)
        ? parsed.webhookEndpoints.filter((row): row is WebhookEndpointRecord =>
            Boolean(row) && typeof row.id === "string" && typeof row.url === "string" && typeof row.secretStored === "string")
        : [],
      lastPrices: parsed.lastPrices,
    };
  } catch (error) {
    refuseCorruptStateInProduction("commerce", error);
    console.error("[commerce] unreadable store file, starting empty:", error instanceof Error ? error.message : String(error));
    state = emptyState();
  }
}

export function resetCommerce(): void {
  state = emptyState();
}

export function getStoreSettings(storeId: string = LEGACY_STORE_ID): StoreSettings {
  return { ...settingsOf(storeId) };
}

export function updateStoreSettings(next: Partial<StoreSettings>, storeId: string = LEGACY_STORE_ID): StoreSettings {
  const settings = settingsOf(storeId);
  if (next.currency === "sats" || next.currency === "USD" || next.currency === "NGN") settings.currency = next.currency;
  if (typeof next.sandbox === "boolean") settings.sandbox = next.sandbox;
  if (next.webhookUrl === "") delete settings.webhookUrl;
  else if (typeof next.webhookUrl === "string") settings.webhookUrl = next.webhookUrl;
  persist();
  return getStoreSettings(storeId);
}

export function rememberPrices(prices: BtcPrices): void {
  if (prices.fallback && prices.source === "satsloom-fallback") return;
  state.lastPrices = prices;
  persist();
}

export function savedPrices(): BtcPrices | undefined {
  return state.lastPrices;
}

function hashKey(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export function isApiScope(value: string): value is ApiScope {
  return (API_SCOPES as readonly string[]).includes(value);
}

export type PublicApiKey = {
  id: string;
  storeId: string;
  label: string;
  prefix: string;
  scopes: ApiScope[];
  sandbox: boolean;
  createdAt: string;
  revokedAt?: string;
};

export function publicApiKey(key: ApiKeyRecord): PublicApiKey {
  return {
    id: key.id,
    storeId: recordStoreId(key),
    label: key.label,
    prefix: key.prefix,
    scopes: key.scopes,
    sandbox: key.sandbox,
    createdAt: key.createdAt,
    revokedAt: key.revokedAt,
  };
}

export function createApiKey(input: { label: string; scopes: ApiScope[]; sandbox: boolean; storeId?: string }): { key: PublicApiKey; secret: string } {
  const storeId = input.storeId || LEGACY_STORE_ID;
  const active = state.keys.filter((key) => !key.revokedAt && recordStoreId(key) === storeId).length;
  if (active >= 25) throw new Error("This store already has 25 active keys. Revoke one first.");
  const secret = `${input.sandbox ? "sl_test_" : "sl_live_"}${randomBytes(24).toString("base64url")}`;
  const record: ApiKeyRecord = {
    id: `key_${randomBytes(8).toString("hex")}`,
    storeId,
    label: input.label,
    prefix: secret.slice(0, 14),
    hash: hashKey(secret),
    scopes: input.scopes,
    sandbox: input.sandbox,
    createdAt: new Date().toISOString(),
  };
  state.keys.push(record);
  persist();
  return { key: publicApiKey(record), secret };
}

export function listApiKeys(storeId: string = LEGACY_STORE_ID): PublicApiKey[] {
  return [...state.keys].reverse().filter((key) => recordStoreId(key) === storeId).map(publicApiKey);
}

export function revokeApiKey(id: string, storeId: string = LEGACY_STORE_ID): PublicApiKey | null {
  const key = state.keys.find((item) => item.id === id && recordStoreId(item) === storeId);
  if (!key) return null;
  if (!key.revokedAt) {
    key.revokedAt = new Date().toISOString();
    persist();
  }
  return publicApiKey(key);
}

export function lookupApiKey(secret: string): ApiKeyRecord | null {
  if (!secret.startsWith("sl_test_") && !secret.startsWith("sl_live_")) return null;
  const digest = hashKey(secret);
  const key = state.keys.find((item) => {
    const actual = Buffer.from(item.hash);
    const expected = Buffer.from(digest);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  });
  return key ?? null;
}

/* --------------------------------------------------- webhook endpoints */

export const MAX_WEBHOOK_ENDPOINTS_PER_STORE = 20;

export function publicWebhookEndpoint(endpoint: WebhookEndpointRecord): PublicWebhookEndpoint {
  return {
    id: endpoint.id,
    url: endpoint.url,
    description: endpoint.description,
    enabled: endpoint.enabled,
    secretPrefix: endpoint.secretPrefix,
    createdAt: endpoint.createdAt,
    updatedAt: endpoint.updatedAt,
  };
}

/** Create an endpoint; the returned secret is the only time it is shown. */
export function createWebhookEndpoint(input: {
  url: string;
  description?: string;
  storeId?: string;
}): { endpoint: PublicWebhookEndpoint; secret: string } {
  const storeId = input.storeId || LEGACY_STORE_ID;
  const existing = state.webhookEndpoints.filter((row) => recordStoreId(row) === storeId).length;
  if (existing >= MAX_WEBHOOK_ENDPOINTS_PER_STORE) {
    throw new Error(`This store already has ${MAX_WEBHOOK_ENDPOINTS_PER_STORE} webhook endpoints. Delete one first.`);
  }
  const secret = newWebhookSecret();
  const now = new Date().toISOString();
  const record: WebhookEndpointRecord = {
    id: `whe_${randomBytes(9).toString("base64url")}`,
    storeId,
    url: input.url,
    description: input.description,
    enabled: true,
    secretStored: encryptWebhookSecret(secret),
    secretPrefix: secret.slice(0, 12),
    createdAt: now,
    updatedAt: now,
  };
  state.webhookEndpoints.push(record);
  persist();
  return { endpoint: publicWebhookEndpoint(record), secret };
}

export function listWebhookEndpoints(storeId: string = LEGACY_STORE_ID): PublicWebhookEndpoint[] {
  return state.webhookEndpoints
    .filter((row) => recordStoreId(row) === storeId)
    .map(publicWebhookEndpoint);
}

/** Enabled endpoints that receive a store's invoice events. */
export function enabledWebhookEndpoints(storeId: string): WebhookEndpointRecord[] {
  return state.webhookEndpoints.filter((row) => recordStoreId(row) === storeId && row.enabled);
}

/** Store-scoped lookup: another store's endpoint is indistinguishable from absent. */
export function getWebhookEndpoint(id: string, storeId: string): WebhookEndpointRecord | null {
  return state.webhookEndpoints.find((row) => row.id === id && recordStoreId(row) === storeId) ?? null;
}

export function updateWebhookEndpoint(
  id: string,
  storeId: string,
  patch: { url?: string; description?: string; enabled?: boolean },
): PublicWebhookEndpoint | null {
  const record = getWebhookEndpoint(id, storeId);
  if (!record) return null;
  if (typeof patch.url === "string") record.url = patch.url;
  if (patch.description !== undefined) record.description = patch.description || undefined;
  if (typeof patch.enabled === "boolean") record.enabled = patch.enabled;
  record.updatedAt = new Date().toISOString();
  persist();
  return publicWebhookEndpoint(record);
}

export function deleteWebhookEndpoint(id: string, storeId: string): boolean {
  const index = state.webhookEndpoints.findIndex((row) => row.id === id && recordStoreId(row) === storeId);
  if (index < 0) return false;
  state.webhookEndpoints.splice(index, 1);
  persist();
  return true;
}

/** Replace the signing secret; the new secret is shown once, the old stops working immediately. */
export function rotateWebhookEndpointSecret(
  id: string,
  storeId: string,
): { endpoint: PublicWebhookEndpoint; secret: string } | null {
  const record = getWebhookEndpoint(id, storeId);
  if (!record) return null;
  const secret = newWebhookSecret();
  record.secretStored = encryptWebhookSecret(secret);
  record.secretPrefix = secret.slice(0, 12);
  record.updatedAt = new Date().toISOString();
  persist();
  return { endpoint: publicWebhookEndpoint(record), secret };
}

/** The signing secret for a delivery. Throws when it cannot be decrypted. */
export function webhookEndpointSecret(record: WebhookEndpointRecord): string {
  return decryptWebhookSecret(record.secretStored);
}

export function createPaymentLink(input: { title: string; kind: "fixed" | "open"; currency: StoreCurrency; amount?: string; note?: string; storeId?: string }): PaymentLink {
  const link: PaymentLink = {
    id: `pl_${randomBytes(9).toString("base64url")}`,
    storeId: input.storeId || LEGACY_STORE_ID,
    title: input.title,
    kind: input.kind,
    currency: input.currency,
    amount: input.kind === "fixed" ? input.amount : undefined,
    note: input.note,
    active: true,
    createdAt: new Date().toISOString(),
  };
  state.links.push(link);
  persist();
  return link;
}

export function listPaymentLinks(storeId: string = LEGACY_STORE_ID): PaymentLink[] {
  return [...state.links].reverse().filter((link) => recordStoreId(link) === storeId);
}

export function getPaymentLink(id: string): PaymentLink | null {
  return state.links.find((link) => link.id === id) ?? null;
}

export function disablePaymentLink(id: string, storeId: string = LEGACY_STORE_ID): PaymentLink | null {
  const link = state.links.find((item) => item.id === id && recordStoreId(item) === storeId);
  if (!link) return null;
  link.active = false;
  persist();
  return link;
}

/** Public item shape: the storeId is routing, not merchant data. */
export type PublicStoreItem = Omit<StoreItem, "storeId">;

function publicStoreItem(item: StoreItem): PublicStoreItem {
  const { storeId: _storeId, ...rest } = item;
  return rest;
}

/** Items in the order the merchant added them — the till keeps that order. */
export function listStoreItems(storeId: string = LEGACY_STORE_ID): PublicStoreItem[] {
  return state.items.filter((item) => recordStoreId(item) === storeId).map(publicStoreItem);
}

export function getStoreItem(id: string, storeId: string = LEGACY_STORE_ID): StoreItem | null {
  return state.items.find((item) => item.id === id && recordStoreId(item) === storeId) ?? null;
}

export function createStoreItem(input: { name: string; currency: StoreCurrency; price: string; storeId?: string }): PublicStoreItem {
  const storeId = input.storeId || LEGACY_STORE_ID;
  const count = state.items.filter((item) => recordStoreId(item) === storeId).length;
  if (count >= MAX_STORE_ITEMS) throw new Error(`This store already has ${MAX_STORE_ITEMS} items. Delete one first.`);
  const now = new Date().toISOString();
  const item: StoreItem = {
    id: `item_${randomBytes(9).toString("base64url")}`,
    storeId,
    name: input.name,
    currency: input.currency,
    price: input.price,
    active: true,
    createdAt: now,
    updatedAt: now,
  };
  state.items.push(item);
  persist();
  return publicStoreItem(item);
}

export function updateStoreItem(
  id: string,
  patch: Partial<Pick<StoreItem, "name" | "currency" | "price" | "active">>,
  storeId: string = LEGACY_STORE_ID,
): PublicStoreItem | null {
  const item = getStoreItem(id, storeId);
  if (!item) return null;
  if (patch.name !== undefined) item.name = patch.name;
  if (patch.currency !== undefined) item.currency = patch.currency;
  if (patch.price !== undefined) item.price = patch.price;
  if (typeof patch.active === "boolean") item.active = patch.active;
  item.updatedAt = new Date().toISOString();
  persist();
  return publicStoreItem(item);
}

export function deleteStoreItem(id: string, storeId: string = LEGACY_STORE_ID): boolean {
  const before = state.items.length;
  state.items = state.items.filter((item) => !(item.id === id && recordStoreId(item) === storeId));
  if (state.items.length === before) return false;
  persist();
  return true;
}

export function listMerchantPayouts(storeId: string = LEGACY_STORE_ID): MerchantPayout[] {
  sweepExpiredPayoutReservations();
  return [...state.payouts].reverse().filter((payout) => recordStoreId(payout) === storeId);
}

export function addMerchantPayout(payout: MerchantPayout): MerchantPayout {
  state.payouts.push(payout);
  if (state.payouts.length > 500) state.payouts.splice(0, state.payouts.length - 500);
  persist();
  return payout;
}

export function getMerchantPayout(id: string, storeId?: string): MerchantPayout | null {
  sweepExpiredPayoutReservations();
  return state.payouts.find((payout) => payout.id === id && (storeId === undefined || recordStoreId(payout) === storeId)) ?? null;
}

export function updateMerchantPayout(id: string, patch: Partial<MerchantPayout>): MerchantPayout | null {
  const payout = state.payouts.find((item) => item.id === id);
  if (!payout) return null;
  Object.assign(payout, patch);
  persist();
  return payout;
}

function payoutReservationExpiry(payout: MerchantPayout): number {
  const explicit = payout.reservationExpiresAt ? Date.parse(payout.reservationExpiresAt) : NaN;
  if (Number.isFinite(explicit)) return explicit;
  // Records written before reservations existed: bound the hold from creation.
  const created = Date.parse(payout.createdAt);
  return Number.isFinite(created) ? created + PAYOUT_RESERVATION_TTL_MS : 0;
}

function submissionClaimIsFresh(payout: MerchantPayout, now: number): boolean {
  if (payout.status !== "submitting") return false;
  const claimedAt = payout.submissionClaimedAt ? Date.parse(payout.submissionClaimedAt) : NaN;
  return Number.isFinite(claimedAt) && claimedAt + PAYOUT_SUBMIT_CLAIM_TTL_MS > now;
}

/**
 * Drop lapsed reservations and expire withdrawals whose signature window has
 * closed. A payout with a fresh submit claim is never expired or unreserved:
 * its broadcast may already be in flight. A stale claim (the process died
 * during submit) returns to awaiting-signature as submission-uncertain, with
 * the input held for the bounded reservation window. Returns true when state
 * changed.
 */
export function sweepExpiredPayoutReservations(now = Date.now()): boolean {
  let changed = false;

  for (const payout of state.payouts) {
    if (payout.status === "submitting" && !submissionClaimIsFresh(payout, now)) {
      payout.status = "awaiting-signature";
      payout.submissionClaimedAt = undefined;
      payout.submissionUncertain = true;
      payout.note = "The previous submit attempt did not finish cleanly. Retry the same signed withdrawal; the balance stays held meanwhile.";
      const holdUntil = now + PAYOUT_RESERVATION_TTL_MS;
      if (payoutReservationExpiry(payout) < holdUntil) {
        payout.reservationExpiresAt = new Date(holdUntil).toISOString();
      }
      for (const row of state.vtxoReservations) {
        if (row.payoutId === payout.id && Date.parse(row.expiresAt) < holdUntil) {
          row.purpose = "awaiting-signature";
          row.expiresAt = new Date(holdUntil).toISOString();
        }
      }
      changed = true;
    }
  }

  const submittingPayoutIds = new Set(
    state.payouts.filter((payout) => submissionClaimIsFresh(payout, now)).map((payout) => payout.id),
  );
  const before = state.vtxoReservations.length;
  state.vtxoReservations = state.vtxoReservations.filter(
    (row) => Date.parse(row.expiresAt) > now || Boolean(row.payoutId && submittingPayoutIds.has(row.payoutId)),
  );
  if (state.vtxoReservations.length !== before) changed = true;

  const expiredPayoutIds = new Set<string>();
  for (const payout of state.payouts) {
    if (payout.status === "awaiting-signature" && payoutReservationExpiry(payout) <= now) {
      payout.status = "expired";
      payout.executed = false;
      payout.note = payout.submissionUncertain
        ? "This withdrawal expired after an unfinished submit attempt. Check the ledger before starting a new withdrawal."
        : "This withdrawal expired before it was signed. Nothing was broadcast; start a new withdrawal.";
      payout.prepared = undefined;
      payout.submissionClaimedAt = undefined;
      payout.submissionUncertain = undefined;
      expiredPayoutIds.add(payout.id);
      changed = true;
    }
  }
  if (expiredPayoutIds.size > 0) {
    state.vtxoReservations = state.vtxoReservations.filter((row) => !row.payoutId || !expiredPayoutIds.has(row.payoutId));
  }
  if (changed) persist();
  return changed;
}

/**
 * Claim a payout for submission synchronously, before any await. The status
 * change and reservation extension are persisted in the same synchronous run,
 * so concurrent submits, cancel, and the expiry sweep cannot interleave with
 * the broadcast. Returns a snapshot of the prepared transfer so later state
 * changes cannot mutate what the submitter is broadcasting.
 */
export function claimMerchantPayoutSubmission(
  id: string,
  now = Date.now(),
  storeId?: string,
): { payout: MerchantPayout; prepared: PreparedTransfer } | null {
  sweepExpiredPayoutReservations(now);
  const payout = state.payouts.find((item) => item.id === id && (storeId === undefined || recordStoreId(item) === storeId));
  if (!payout || payout.status !== "awaiting-signature" || !payout.prepared) return null;

  const prepared = structuredClone(payout.prepared);
  const holdUntil = Math.max(payoutReservationExpiry(payout), now + PAYOUT_RESERVATION_TTL_MS);
  payout.status = "submitting";
  payout.submissionClaimedAt = new Date(now).toISOString();
  payout.submissionUncertain = true;
  payout.reservationExpiresAt = new Date(holdUntil).toISOString();
  payout.note = "Submitting the signed withdrawal to the Tachi ledger.";

  const row = state.vtxoReservations.find((item) => item.payoutId === payout.id);
  if (row) {
    row.purpose = "submitting";
    row.expiresAt = new Date(holdUntil).toISOString();
  } else if (prepared.inputVtxoId) {
    state.vtxoReservations.push({
      vtxoId: prepared.inputVtxoId,
      storeId: recordStoreId(payout),
      token: randomBytes(16).toString("hex"),
      purpose: "submitting",
      payoutId: payout.id,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(holdUntil).toISOString(),
    });
  }
  persist();
  return { payout, prepared };
}

/**
 * Record a failed/ambiguous submit without freeing the input. The payout can
 * be retried with the same signed transfer, but cancel stays refused while
 * submissionUncertain is set and the reservation window is open.
 */
export function failMerchantPayoutSubmission(id: string): MerchantPayout | null {
  const payout = state.payouts.find((item) => item.id === id);
  if (!payout || payout.status !== "submitting") return payout ?? null;
  payout.status = "awaiting-signature";
  payout.submissionClaimedAt = undefined;
  payout.submissionUncertain = true;
  payout.note = "The submit attempt did not finish cleanly. Retry the same signed withdrawal; the balance stays held meanwhile.";
  for (const row of state.vtxoReservations) {
    if (row.payoutId === payout.id) row.purpose = "awaiting-signature";
  }
  persist();
  return payout;
}

/** VTXOs held by an in-flight withdrawal (preparing, awaiting signature, or sending). */
export function reservedVtxoIds(now = Date.now(), storeId?: string): Set<string> {
  sweepExpiredPayoutReservations(now);
  const ids = new Set<string>();
  for (const row of state.vtxoReservations) {
    if (storeId === undefined || recordStoreId(row) === storeId) ids.add(row.vtxoId);
  }
  for (const payout of state.payouts) {
    if (storeId !== undefined && recordStoreId(payout) !== storeId) continue;
    if ((payout.status === "awaiting-signature" || payout.status === "submitting") && payout.prepared?.inputVtxoId) {
      ids.add(payout.prepared.inputVtxoId);
    }
  }
  return ids;
}

/**
 * Reserve one VTXO input synchronously, before any await. The check and the
 * insert happen in the same synchronous run, so two concurrent preparations
 * cannot both hold the same input. The reservation is persisted (and mirrored
 * to Postgres by durable-sync), so it survives a restart until it expires.
 * Returns the owner token, or null when the input is spent or already held.
 */
export function reserveVtxo(
  vtxoId: string,
  purpose: VtxoReservation["purpose"],
  ttlMs: number,
  now = Date.now(),
  storeId: string = LEGACY_STORE_ID,
): string | null {
  if (state.spentVtxos.includes(vtxoId)) return null;
  // Global check on purpose: one VTXO can never be held twice, whatever
  // store asks. Credits are store-scoped, so this only fires on a race.
  if (reservedVtxoIds(now).has(vtxoId)) return null;
  const token = randomBytes(16).toString("hex");
  state.vtxoReservations.push({
    vtxoId,
    storeId,
    token,
    purpose,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
  });
  persist();
  return token;
}

/** Bind a prepare-stage reservation to its payout and extend it to the signature window. */
export function bindVtxoReservation(token: string, payoutId: string, ttlMs = PAYOUT_RESERVATION_TTL_MS, now = Date.now()): string | null {
  const row = state.vtxoReservations.find((item) => item.token === token);
  if (!row) return null;
  row.purpose = "awaiting-signature";
  row.payoutId = payoutId;
  row.expiresAt = new Date(now + ttlMs).toISOString();
  persist();
  return row.expiresAt;
}

/** Release a reservation by owner token, or every reservation bound to a payout. */
export function releaseVtxoReservation(tokenOrPayoutId: string): boolean {
  const before = state.vtxoReservations.length;
  state.vtxoReservations = state.vtxoReservations.filter(
    (row) => row.token !== tokenOrPayoutId && row.payoutId !== tokenOrPayoutId,
  );
  if (state.vtxoReservations.length === before) return false;
  persist();
  return true;
}

export function listVtxoReservations(): VtxoReservation[] {
  sweepExpiredPayoutReservations();
  return [...state.vtxoReservations];
}

export function spentVtxoIds(): Set<string> {
  return new Set(state.spentVtxos);
}

export function markVtxoSpent(vtxoId: string): void {
  if (!state.spentVtxos.includes(vtxoId)) {
    state.spentVtxos.push(vtxoId);
    persist();
  }
}

export function extraCredits(storeId: string = LEGACY_STORE_ID): SpendableCredit[] {
  return state.credits.filter(
    (credit) => recordStoreId(credit) === storeId && !state.spentVtxos.includes(credit.vtxoId),
  );
}

export function addExtraCredit(credit: SpendableCredit): void {
  // Idempotent by VTXO id: a retried/duplicated submit completion must never
  // record the same change output twice.
  if (state.credits.some((item) => item.vtxoId === credit.vtxoId)) return;
  state.credits.push({ ...credit, storeId: credit.storeId || LEGACY_STORE_ID });
  persist();
}

loadCommerce();
