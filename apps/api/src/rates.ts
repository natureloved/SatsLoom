import type { StoreCurrency } from "@satsloom/domain";

/**
 * Bitcoin price for fiat invoices.
 *
 * Sources, in order (all key-free):
 *   1. Coinbase spot — BTC-USD and BTC-NGN in parallel.
 *   2. CoinGecko simple price — USD and NGN in one call. Its free tier
 *      rate-limits shared datacenter IPs (429), so it is not primary.
 *   3. Kraken BTC/USD crossed with the open.er-api USD→NGN rate.
 * mempool.space is deliberately not a source: it has no NGN price, so it
 * could never complete a quote on a cold start.
 *
 * A fresh quote is cached for one minute. The last real quote is persisted
 * by the caller (commerce lastPrices, durable-synced) and seeded back on
 * boot, so a restart does not lose it. If every feed fails, the saved quote
 * is reused with its age labelled; the stand-in rate is the last resort and
 * is always labelled as such. The invoice stores whichever rate it was
 * created with and does not reprice later.
 */

export const RATE_CACHE_MS = 60_000;
export const RATE_FAILURE_COOLDOWN_MS = 15_000;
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

const USER_AGENT = "SatsLoom/1.0 (+https://satsloom.vercel.app)";
const COINBASE_USD_URL = "https://api.coinbase.com/v2/prices/BTC-USD/spot";
const COINBASE_NGN_URL = "https://api.coinbase.com/v2/prices/BTC-NGN/spot";
const COINGECKO_URL = "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd,ngn";
const KRAKEN_URL = "https://api.kraken.com/0/public/Ticker?pair=XBTUSD";
const FX_URL = "https://open.er-api.com/v6/latest/USD";

let cache: { at: number; prices: BtcPrices } | null = null;
let lastFailureAt = 0;
let provider: (() => Promise<BtcPrices>) | null = null;
let fetcher: typeof fetch = fetch;

export function setRateProvider(next: (() => Promise<BtcPrices>) | null): void {
  provider = next;
}

/** Test seam: replace the HTTP fetcher used by the live sources. */
export function setRateFetcher(next: typeof fetch | null): void {
  fetcher = next ?? fetch;
}

export function resetRateCache(): void {
  cache = null;
  lastFailureAt = 0;
}

export function seedRateCache(prices: BtcPrices): void {
  if (!sanePrices(prices.usd, prices.ngn) || prices.source === "satsloom-fallback") return;
  const at = Date.parse(prices.fetchedAt);
  cache = { at: Number.isFinite(at) ? at : 0, prices };
}

/** Reject garbage quotes before they can price an invoice. */
export function sanePrices(usd: number, ngn: number): boolean {
  if (!Number.isFinite(usd) || !Number.isFinite(ngn)) return false;
  if (usd < 1_000 || usd > 10_000_000) return false;
  const ngnPerUsd = ngn / usd;
  return ngnPerUsd > 100 && ngnPerUsd < 10_000;
}

function ageLabel(fetchedAt: string, now = Date.now()): string {
  const at = Date.parse(fetchedAt);
  if (!Number.isFinite(at)) return "from an unknown time";
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return "from under a minute ago";
  if (minutes === 1) return "from 1 minute ago";
  if (minutes < 60) return `from ${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `from about ${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `from about ${days} day${days === 1 ? "" : "s"} ago`;
}

export function fallbackPrices(note?: string): BtcPrices {
  if (cache && sanePrices(cache.prices.usd, cache.prices.ngn)) {
    return {
      ...cache.prices,
      fallback: true,
      note: note ?? `The live Bitcoin price did not answer. Using the saved price ${ageLabel(cache.prices.fetchedAt)}.`,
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
  const response = await fetcher(url, {
    signal: AbortSignal.timeout(4_000),
    headers: { "user-agent": USER_AGENT, accept: "application/json" },
  });
  if (!response.ok) throw new Error(`Price feed answered ${response.status}`);
  return response.json();
}

async function fromCoinbase(): Promise<BtcPrices> {
  const [usdBody, ngnBody] = await Promise.all([
    readJson(COINBASE_USD_URL) as Promise<{ data?: { amount?: unknown } }>,
    readJson(COINBASE_NGN_URL) as Promise<{ data?: { amount?: unknown } }>,
  ]);
  const usd = Number(usdBody?.data?.amount);
  const ngn = Number(ngnBody?.data?.amount);
  if (!sanePrices(usd, ngn)) throw new Error("Coinbase quote out of sane range");
  return { usd, ngn, source: "coinbase", fallback: false, fetchedAt: new Date().toISOString() };
}

async function fromCoinGecko(): Promise<BtcPrices> {
  const body = await readJson(COINGECKO_URL) as { bitcoin?: { usd?: unknown; ngn?: unknown } };
  const usd = Number(body?.bitcoin?.usd);
  const ngn = Number(body?.bitcoin?.ngn);
  if (!sanePrices(usd, ngn)) throw new Error("CoinGecko quote out of sane range");
  return { usd, ngn, source: "coingecko", fallback: false, fetchedAt: new Date().toISOString() };
}

async function fromKrakenCross(): Promise<BtcPrices> {
  const [ticker, fx] = await Promise.all([
    readJson(KRAKEN_URL) as Promise<{ result?: Record<string, { c?: unknown[] }> }>,
    readJson(FX_URL) as Promise<{ rates?: { NGN?: unknown } }>,
  ]);
  const pair = ticker?.result ? Object.values(ticker.result)[0] : undefined;
  const usd = Number(pair?.c?.[0]);
  const ngnPerUsd = Number(fx?.rates?.NGN);
  const ngn = usd * ngnPerUsd;
  if (!sanePrices(usd, ngn)) throw new Error("Kraken cross quote out of sane range");
  return {
    usd,
    ngn,
    source: "kraken+fx",
    fallback: true,
    fetchedAt: new Date().toISOString(),
    note: "The dollar price is live from Kraken. The naira price uses the daily dollar-to-naira rate.",
  };
}

const SOURCES: Array<() => Promise<BtcPrices>> = [fromCoinbase, fromCoinGecko, fromKrakenCross];

async function fetchLive(): Promise<BtcPrices> {
  let lastError: unknown = null;
  for (const source of SOURCES) {
    try {
      return await source();
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("No price source answered");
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
  // Do not hammer failing feeds on every invoice during an outage.
  if (Date.now() - lastFailureAt < RATE_FAILURE_COOLDOWN_MS) return fallbackPrices();
  try {
    const live = await fetchLive();
    cache = { at: Date.now(), prices: live };
    lastFailureAt = 0;
    return live;
  } catch {
    lastFailureAt = Date.now();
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
