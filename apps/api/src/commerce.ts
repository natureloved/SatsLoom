import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { StoreCurrency } from "@satsloom/domain";
import type { PreparedTransfer } from "./payout-prepare.ts";
import type { BtcPrices } from "./rates.ts";
import { satsloomDataDir } from "./data-dir.ts";

/**
 * Store settings, API keys, payment links, and merchant payout history.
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
  title: string;
  kind: "fixed" | "open";
  currency: StoreCurrency;
  /** Fixed links only. Fiat major units, or sats. */
  amount?: string;
  note?: string;
  active: boolean;
  createdAt: string;
};

export type MerchantPayoutStatus = "sent" | "not-sent" | "failed" | "awaiting-signature";

export type MerchantPayout = {
  id: string;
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
  createdAt: string;
};

export type SpendableCredit = {
  vtxoId: string;
  fundingTxid: string;
  fundingVout: number;
  amountSats: string;
};

type CommerceState = {
  settings: StoreSettings;
  keys: ApiKeyRecord[];
  links: PaymentLink[];
  payouts: MerchantPayout[];
  /** Change outputs from a real withdrawal, spendable on the next one. */
  credits: SpendableCredit[];
  spentVtxos: string[];
  lastPrices?: BtcPrices;
};

const DEFAULT_SETTINGS: StoreSettings = { currency: "sats", sandbox: false };

function emptyState(): CommerceState {
  return { settings: { ...DEFAULT_SETTINGS }, keys: [], links: [], payouts: [], credits: [], spentVtxos: [] };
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
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (error) {
    console.error("[commerce] failed to persist store settings:", error instanceof Error ? error.message : String(error));
  }
}

export function loadCommerce(): void {
  const file = commerceFile();
  if (!file || !existsSync(file)) return;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<CommerceState>;
    state = {
      settings: {
        currency: parsed.settings?.currency === "USD" || parsed.settings?.currency === "NGN" ? parsed.settings.currency : "sats",
        sandbox: parsed.settings?.sandbox === true,
        webhookUrl: typeof parsed.settings?.webhookUrl === "string" ? parsed.settings.webhookUrl : undefined,
      },
      keys: Array.isArray(parsed.keys) ? parsed.keys : [],
      links: Array.isArray(parsed.links) ? parsed.links : [],
      payouts: Array.isArray(parsed.payouts) ? parsed.payouts : [],
      credits: Array.isArray(parsed.credits) ? parsed.credits : [],
      spentVtxos: Array.isArray(parsed.spentVtxos) ? parsed.spentVtxos : [],
      lastPrices: parsed.lastPrices,
    };
  } catch (error) {
    console.error("[commerce] unreadable store file, starting empty:", error instanceof Error ? error.message : String(error));
    state = emptyState();
  }
}

export function resetCommerce(): void {
  state = emptyState();
}

export function getStoreSettings(): StoreSettings {
  return { ...state.settings };
}

export function updateStoreSettings(next: Partial<StoreSettings>): StoreSettings {
  if (next.currency === "sats" || next.currency === "USD" || next.currency === "NGN") state.settings.currency = next.currency;
  if (typeof next.sandbox === "boolean") state.settings.sandbox = next.sandbox;
  if (next.webhookUrl === "") delete state.settings.webhookUrl;
  else if (typeof next.webhookUrl === "string") state.settings.webhookUrl = next.webhookUrl;
  persist();
  return getStoreSettings();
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
    label: key.label,
    prefix: key.prefix,
    scopes: key.scopes,
    sandbox: key.sandbox,
    createdAt: key.createdAt,
    revokedAt: key.revokedAt,
  };
}

export function createApiKey(input: { label: string; scopes: ApiScope[]; sandbox: boolean }): { key: PublicApiKey; secret: string } {
  const active = state.keys.filter((key) => !key.revokedAt).length;
  if (active >= 25) throw new Error("This store already has 25 active keys. Revoke one first.");
  const secret = `${input.sandbox ? "sl_test_" : "sl_live_"}${randomBytes(24).toString("base64url")}`;
  const record: ApiKeyRecord = {
    id: `key_${randomBytes(8).toString("hex")}`,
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

export function listApiKeys(): PublicApiKey[] {
  return [...state.keys].reverse().map(publicApiKey);
}

export function revokeApiKey(id: string): PublicApiKey | null {
  const key = state.keys.find((item) => item.id === id);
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

export function createPaymentLink(input: { title: string; kind: "fixed" | "open"; currency: StoreCurrency; amount?: string; note?: string }): PaymentLink {
  const link: PaymentLink = {
    id: `pl_${randomBytes(9).toString("base64url")}`,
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

export function listPaymentLinks(): PaymentLink[] {
  return [...state.links].reverse();
}

export function getPaymentLink(id: string): PaymentLink | null {
  return state.links.find((link) => link.id === id) ?? null;
}

export function disablePaymentLink(id: string): PaymentLink | null {
  const link = state.links.find((item) => item.id === id);
  if (!link) return null;
  link.active = false;
  persist();
  return link;
}

export function listMerchantPayouts(): MerchantPayout[] {
  return [...state.payouts].reverse();
}

export function addMerchantPayout(payout: MerchantPayout): MerchantPayout {
  state.payouts.push(payout);
  if (state.payouts.length > 500) state.payouts.splice(0, state.payouts.length - 500);
  persist();
  return payout;
}

export function getMerchantPayout(id: string): MerchantPayout | null {
  return state.payouts.find((payout) => payout.id === id) ?? null;
}

export function updateMerchantPayout(id: string, patch: Partial<MerchantPayout>): MerchantPayout | null {
  const payout = state.payouts.find((item) => item.id === id);
  if (!payout) return null;
  Object.assign(payout, patch);
  persist();
  return payout;
}

/** VTXOs reserved by a withdrawal that is waiting for the merchant's signature. */
export function reservedVtxoIds(): Set<string> {
  const ids = state.payouts
    .filter((payout) => payout.status === "awaiting-signature" && payout.prepared?.inputVtxoId)
    .map((payout) => payout.prepared!.inputVtxoId);
  return new Set(ids);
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

export function extraCredits(): SpendableCredit[] {
  return state.credits.filter((credit) => !state.spentVtxos.includes(credit.vtxoId));
}

export function addExtraCredit(credit: SpendableCredit): void {
  state.credits.push(credit);
  persist();
}

loadCommerce();
