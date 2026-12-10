import { describe, expect, it } from "vitest";
import { webhookSignature, webhookSignaturesMatch } from "./webhook-sign.ts";

describe("webhook signatures", () => {
  it("matches the raw body and rejects a different body or secret", () => {
    const body = JSON.stringify({ event: "invoice.settled", data: { amountSats: "2100" } });
    const header = webhookSignature("top-secret", body);
    expect(header.startsWith("sha256=")).toBe(true);
    expect(webhookSignaturesMatch("top-secret", body, header)).toBe(true);
    expect(webhookSignaturesMatch("top-secret", body + " ", header)).toBe(false);
    expect(webhookSignaturesMatch("other", body, header)).toBe(false);
    expect(webhookSignaturesMatch("top-secret", body, undefined)).toBe(false);
  });
});
