import { describe, expect, it } from "vitest";
import { checkoutTokenMatches, hashCheckoutToken, newCheckoutToken, presentedCheckoutToken, webhookSimulation } from "./checkout-auth.ts";

describe("checkout tokens", () => {
  it("matches only the token that was issued", () => {
    const token = newCheckoutToken();
    const hash = hashCheckoutToken(token);
    expect(checkoutTokenMatches(hash, token)).toBe(true);
    expect(checkoutTokenMatches(hash, `${token}x`)).toBe(false);
    expect(checkoutTokenMatches(hash, null)).toBe(false);
    expect(presentedCheckoutToken(`Checkout ${token}`)).toBe(token);
    expect(presentedCheckoutToken(`Bearer ${token}`)).toBeNull();
  });
});

describe("webhook simulation flag", () => {
  it("uses the event flag for a real settlement and the fallback otherwise", () => {
    expect(webhookSimulation({ simulation: false, txid: "abc" }, true)).toBe(false);
    expect(webhookSimulation({ settlement: { simulation: false } }, true)).toBe(false);
    expect(webhookSimulation({ invoiceId: "1" }, true)).toBe(true);
    expect(webhookSimulation({ invoiceId: "1" }, false)).toBe(false);
  });
});
