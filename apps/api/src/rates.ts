import type { StoreCurrency } from "@satsloom/domain";

/**
 * Bitcoin price for fiat invoices.
 *
 * A fresh quote is cached for one minute. If the public feed does not answer,
 * the last saved quote is reused and marked as a fallback. If nothing was ever
 * saved, a stand-in rate is used and marked the same way. The invoice stores
 * whichever rate it was created with and does not reprice later.
 */

export const RATE_CACHE_MS = 60_000;
export const FALLBACK_BTC_USD = 100_000;
export const FALLBACK_BTC_NGN = 150_000_000;

export type BtcPrices = {
  usd: number;
  ngn: number;
  source: string;
  fallback: boolean;
  fetchedAt: string;
  note?: string;
};

const COINGECKO_URL = "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd,ngn";
const MEMPOOL_URL = "https://mempool.space/api/v1/prices";

let cache: { at: number; prices: BtcPrices } | null = null;
let provider: (() => Promise<BtcPrices>) | null = null;

export function setRateProvider(next: (() => Promise<BtcPrices>) | null): void {
  provider = next;
}

export function resetRateCache(): void {
  cache = null;
}

export function seedRateCache(prices: BtcPrices): void {
  const at = Date.parse(prices.fetchedAt);
  cache = { at: Number.isFinite(at) ? at : 0, prices };
}

export function fallbackPrices(note?: string): BtcPrices {
  if (cache && cache.prices.usd > 0 && cache.prices.ngn > 0) {
    return {
      ...cache.prices,
      fallback: true,
      note: note ?? `The live Bitcoin price did not answer. Using the price from ${cache.prices.fetchedAt}.`,
    };
  }
  return {
    usd: FALLBACK_BTC_USD,
    ngn: FALLBACK_BTC_NGN,
    source: "satsloom-fallback",
    fallback: true,
    fetchedAt: new Date().toISOString(),
    note: note ?? "The Bitcoin price feed was unreachable and no earlier price was saved. This stand-in rate is locked for this invoice.",
  };
}

async function readJson(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(4_000) });
  if (!response.ok) throw new Error(`Price feed answered ${response.status}`);
  return response.json();
}

async function fetchLive(): Promise<BtcPrices> {
  try {
    const body = await readJson(COINGECKO_URL) as { bitcoin?: { usd?: unknown; ngn?: unknown } };
    const usd = Number(body?.bitcoin?.usd);
    const ngn = Number(body?.bitcoin?.ngn);
    if (!(usd > 0) || !(ngn > 0)) throw new Error("Price feed did not include USD and NGN");
    return { usd, ngn, source: "coingecko", fallback: false, fetchedAt: new Date().toISOString() };
  } catch (error) {
    const mempool = await readJson(MEMPOOL_URL).catch(() => null) as { USD?: unknown } | null;
    const usd = Number(mempool?.USD);
    const ngn = cache?.prices.ngn ?? 0;
    if (usd > 0 && ngn > 0) {
      return {
        usd,
        ngn,
        source: "mempool.space",
        fallback: true,
        fetchedAt: new Date().toISOString(),
        note: "The US dollar price is from mempool.space. The naira price is the last one saved.",
      };
    }
    throw error;
  }
}

export async function currentPrices(): Promise<BtcPrices> {
  if (provider) {
    try {
      return await provider();
    } catch {
      return fallbackPrices();
    }
  }
  if (cache && Date.now() - cache.at < RATE_CACHE_MS && !cache.prices.fallback) return cache.prices;
  try {
    const live = await fetchLive();
    cache = { at: Date.now(), prices: live };
    return live;
  } catch {
    return fallbackPrices();
  }
}

/** `10`, `10.5`, and `10.50` are accepted. More than two decimal places is not. */
export function canonicalFiat(amount: string): string | null {
  const trimmed = amount.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return null;
  const [whole, frac = ""] = trimmed.split(".");
  if (whole.length > 12) return null;
  return `${whole}.${(frac + "00").slice(0, 2)}`;
}

/**
 * Converts a fiat major-unit string into sats at `btcPrice` (fiat per 1 BTC).
 * Rounds to the nearest sat. Returns null for a zero, unparsable, or overflowing amount.
 */
export function fiatToSats(amount: string, btcPrice: number): bigint | null {
  const canonical = canonicalFiat(amount);
  if (!canonical || !Number.isFinite(btcPrice) || btcPrice <= 0) return null;
  const [whole, frac] = canonical.split(".");
  const minor = BigInt(whole) * 100n + BigInt(frac);
  const priceMinor = BigInt(Math.round(btcPrice * 100));
  if (priceMinor <= 0n || minor <= 0n) return null;
  const sats = (minor * 100_000_000n + priceMinor / 2n) / priceMinor;
  const supply = 21_000_000n * 100_000_000n;
  if (sats <= 0n || sats > supply) return null;
  return sats;
}

export function priceForCurrency(prices: BtcPrices, currency: Exclude<StoreCurrency, "sats">): number {
  return currency === "USD" ? prices.usd : prices.ngn;
}
