import { describe, expect, it } from "vitest";
import { FALLBACK_BTC_NGN, FALLBACK_BTC_USD, canonicalFiat, currentPrices, fiatToSats, resetRateCache, setRateProvider } from "./rates.ts";

describe("fiat to sats", () => {
  it("converts a dollar and a naira amount at a locked price", () => {
    expect(canonicalFiat("10")).toBe("10.00");
    expect(canonicalFiat("10.5")).toBe("10.50");
    expect(canonicalFiat("10.555")).toBeNull();
    expect(fiatToSats("1.00", 100_000)).toBe(1_000n);
    expect(fiatToSats("1500", 150_000_000)).toBe(1_000n);
    expect(fiatToSats("0", 100_000)).toBeNull();
  });

  it("uses the stand-in rate when the feed throws", async () => {
    resetRateCache();
    setRateProvider(async () => {
      throw new Error("offline");
    });
    const prices = await currentPrices();
    expect(prices.fallback).toBe(true);
    expect(prices.source).toBe("satsloom-fallback");
    expect(prices.usd).toBe(FALLBACK_BTC_USD);
    expect(prices.ngn).toBe(FALLBACK_BTC_NGN);
    expect(prices.note).toMatch(/stand-in/);
    setRateProvider(null);
    resetRateCache();
  });
});

import { seedRateCache, setRateFetcher } from "./rates.ts";

function fakeFetch(routes: Record<string, { status?: number; body: unknown }>): typeof fetch {
  return (async (url: string) => {
    const hit = Object.entries(routes).find(([needle]) => String(url).includes(needle));
    if (!hit) return new Response("nope", { status: 404 });
    return new Response(JSON.stringify(hit[1].body), { status: hit[1].status ?? 200 });
  }) as typeof fetch;
}

describe("price sources", () => {
  it("uses Coinbase USD and NGN first", async () => {
    resetRateCache();
    setRateFetcher(fakeFetch({
      "BTC-USD": { body: { data: { amount: "43813.07" } } },
      "BTC-NGN": { body: { data: { amount: "60323860.68" } } },
    }));
    const prices = await currentPrices();
    expect(prices.source).toBe("coinbase");
    expect(prices.fallback).toBe(false);
    expect(prices.usd).toBeCloseTo(43813.07);
    expect(prices.ngn).toBeCloseTo(60323860.68);
    setRateFetcher(null);
    resetRateCache();
  });

  it("falls through a CoinGecko 429 to the Kraken cross", async () => {
    resetRateCache();
    setRateFetcher(fakeFetch({
      "coinbase": { status: 500, body: {} },
      "coingecko": { status: 429, body: { status: { error_code: 429 } } },
      "kraken": { body: { result: { XXBTZUSD: { c: ["43823.90"] } } } },
      "er-api": { body: { rates: { NGN: 1377 } } },
    }));
    const prices = await currentPrices();
    expect(prices.source).toBe("kraken+fx");
    expect(prices.usd).toBeCloseTo(43823.9);
    expect(prices.ngn).toBeCloseTo(43823.9 * 1377);
    expect(prices.note).toMatch(/Kraken/);
    setRateFetcher(null);
    resetRateCache();
  });

  it("reuses the saved quote with its age when every feed fails", async () => {
    resetRateCache();
    seedRateCache({
      usd: 44000, ngn: 60_000_000, source: "coinbase", fallback: false,
      fetchedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
    });
    setRateFetcher(fakeFetch({}));
    const prices = await currentPrices();
    expect(prices.source).toBe("coinbase");
    expect(prices.fallback).toBe(true);
    expect(prices.usd).toBe(44000);
    expect(prices.note).toMatch(/saved price from about 3 hours ago/);
    setRateFetcher(null);
    resetRateCache();
  });

  it("rejects insane quotes and never seeds the stand-in", async () => {
    resetRateCache();
    seedRateCache({
      usd: FALLBACK_BTC_USD, ngn: FALLBACK_BTC_NGN, source: "satsloom-fallback",
      fallback: true, fetchedAt: new Date().toISOString(),
    });
    setRateFetcher(fakeFetch({
      "BTC-USD": { body: { data: { amount: "5" } } },
      "BTC-NGN": { body: { data: { amount: "9" } } },
    }));
    const prices = await currentPrices();
    expect(prices.source).toBe("satsloom-fallback");
    expect(prices.note).toMatch(/stand-in/);
    setRateFetcher(null);
    resetRateCache();
  });

  it("cools down after total failure instead of hammering feeds", async () => {
    resetRateCache();
    let calls = 0;
    setRateFetcher((async () => { calls += 1; return new Response("down", { status: 503 }); }) as typeof fetch);
    await currentPrices();
    const afterFirst = calls;
    expect(afterFirst).toBeGreaterThan(0);
    await currentPrices();
    expect(calls).toBe(afterFirst);
    setRateFetcher(null);
    resetRateCache();
  });
});
