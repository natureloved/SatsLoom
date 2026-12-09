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
