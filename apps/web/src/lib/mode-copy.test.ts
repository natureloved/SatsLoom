import { describe, expect, it } from "vitest";
import {
  LIVE_MODE_BANNER,
  TEST_MODE_BANNER,
  TEST_MODE_SETTING_HELP,
  TEST_PAYMENT_NOTE,
} from "./mode-copy";

describe("mode copy", () => {
  it("labels live mode as live Tachi signet settlement with test coins", () => {
    expect(LIVE_MODE_BANNER).toBe(
      "Tachi signet — live settlement, test coins.",
    );
  });

  it("labels test mode as practice that settles nothing, with the way out", () => {
    expect(TEST_MODE_BANNER).toContain("practice payments only");
    expect(TEST_MODE_BANNER).toContain("Nothing settles on Tachi signet");
    expect(TEST_MODE_BANNER).toContain("Turn it off in Settings");
    expect(TEST_PAYMENT_NOTE).toContain("practice only");
    expect(TEST_PAYMENT_NOTE).toContain("Nothing settles on Tachi signet");
  });

  it("explains both positions of the Settings toggle", () => {
    expect(TEST_MODE_SETTING_HELP).toContain("On: new invoices are practice");
    expect(TEST_MODE_SETTING_HELP).toContain("Off: payments settle live on Tachi signet");
  });

  it("never claims mainnet or coin value", () => {
    for (const copy of [LIVE_MODE_BANNER, TEST_MODE_BANNER, TEST_PAYMENT_NOTE, TEST_MODE_SETTING_HELP]) {
      expect(copy.toLowerCase()).not.toContain("mainnet");
      expect(copy.toLowerCase()).not.toContain("bitcoin moves");
    }
  });
});
