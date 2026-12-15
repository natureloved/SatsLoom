import { describe, expect, it } from "vitest";
import { checkoutQrPayload, closedCheckoutCopy, isPayableCheckout } from "./checkout-qr";
import { parseCheckoutHash } from "./api";

const ID = "123e4567-e89b-12d3-a456-426614174000";
const TOKEN = "checkoutTokenValue0123456789abcdefgh";

describe("checkout QR payload", () => {
  it("carries the checkout token so a scan reaches a payable checkout", () => {
    const payload = checkoutQrPayload({
      origin: "https://satsloom.vercel.app",
      invoiceId: ID,
      token: TOKEN,
      amountSats: "5000",
    });
    expect(payload).toBe(`https://satsloom.vercel.app/#checkout/${ID}/${TOKEN}`);
    // The scanned URL parses back to the same invoice + token the
    // checkout page presents to the API for pay actions.
    const parsed = parseCheckoutHash(new URL(payload).hash);
    expect(parsed).toEqual({ invoiceId: ID, token: TOKEN, handoffCode: null });
  });

  it("keeps the bitcoin address payload once a pay-to-vault address exists", () => {
    expect(
      checkoutQrPayload({
        origin: "https://satsloom.vercel.app",
        invoiceId: ID,
        token: TOKEN,
        address: "tb1pexample",
        amountSats: "5000",
      }),
    ).toBe("bitcoin:tb1pexample?amount=0.00005000");
  });
});

describe("payable checkout state", () => {
  const now = Date.parse("2026-12-15T19:00:00Z");
  const future = "2026-12-15T19:15:00Z";
  const past = "2026-12-15T18:45:00Z";

  it("offers payment only while waiting and unexpired", () => {
    expect(isPayableCheckout("New", future, now)).toBe(true);
    expect(isPayableCheckout("Processing", future, now)).toBe(true);
  });

  it("offers no payment for expired, settled, refunded or invalid checkouts", () => {
    expect(isPayableCheckout("Expired", past, now)).toBe(false);
    expect(isPayableCheckout("Settled", future, now)).toBe(false);
    expect(isPayableCheckout("Refunded", future, now)).toBe(false);
    expect(isPayableCheckout("Invalid", future, now)).toBe(false);
    // Clock passed expiry on an open page, status not yet flipped.
    expect(isPayableCheckout("New", past, now)).toBe(false);
    expect(isPayableCheckout(undefined, future, now)).toBe(false);
  });

  it("names the closed state plainly", () => {
    expect(closedCheckoutCopy("Expired").heading).toBe("Expired");
    expect(closedCheckoutCopy("Expired").body).toMatch(/can no longer be paid/);
    expect(closedCheckoutCopy("Invalid").heading).toBe("Could not complete");
  });
});
