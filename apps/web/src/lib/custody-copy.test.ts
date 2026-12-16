import { describe, expect, it } from "vitest";
import { dashboardVaultCopy, VAULT_WORDS_WARNING } from "./custody-copy";

describe("custody copy", () => {
  it("never claims the key is yours on the demo vault", () => {
    const copy = dashboardVaultCopy("server");
    expect(copy).toMatch(/demo vault/);
    expect(copy).toMatch(/SatsLoom holds/);
    expect(copy).not.toMatch(/key is yours/);
  });

  it("says the key is yours only for merchant-held custody", () => {
    expect(dashboardVaultCopy("merchant")).toMatch(/vault key is yours/);
    expect(dashboardVaultCopy(undefined)).not.toMatch(/key is yours/);
    expect(dashboardVaultCopy("")).not.toMatch(/key is yours/);
  });

  it("warns off seed pasting and points wallet-registered keys at switching", () => {
    expect(VAULT_WORDS_WARNING).toMatch(/Never paste a wallet seed phrase/);
    expect(VAULT_WORDS_WARNING).toMatch(/cannot withdraw from SatsLoom/);
    expect(dashboardVaultCopy("server")).not.toMatch(/wallet/);
  });
});

import {
  DEMO_VAULT_CAPABILITIES,
  OWN_KEY_CAPABILITIES,
  PAY_INSTANT_DEMO_NOTE,
  PAY_INSTANT_MERCHANT_NOTE,
  WALLET_KEY_LIMIT,
  payInstantCheckoutNote,
} from "./custody-copy";

describe("custody composition + pay-instant honesty copy", () => {
  it("own-key copy names registration and device signing", () => {
    expect(OWN_KEY_CAPABILITIES).toMatch(/register it by signing/);
    expect(OWN_KEY_CAPABILITIES).toMatch(/sign on your device/);
  });

  it("demo copy never claims the merchant's money or key", () => {
    expect(DEMO_VAULT_CAPABILITIES).toMatch(/SatsLoom holds/);
    expect(DEMO_VAULT_CAPABILITIES).not.toMatch(/you hold the key|key is yours/i);
  });

  it("wallet-key limit forbids seed pasting and names the switch", () => {
    expect(WALLET_KEY_LIMIT).toMatch(/Never paste a wallet seed phrase/);
    expect(WALLET_KEY_LIMIT).toMatch(/instant/);
  });

  it("pay-instant copy always names the demo pool, not the customer wallet", () => {
    for (const copy of [PAY_INSTANT_DEMO_NOTE, PAY_INSTANT_MERCHANT_NOTE, payInstantCheckoutNote(true), payInstantCheckoutNote(false)]) {
      expect(copy).toMatch(/demo pool/i);
      expect(copy).toMatch(/not (your|the customer's) wallet/);
    }
    expect(PAY_INSTANT_MERCHANT_NOTE).toMatch(/finite/);
    expect(PAY_INSTANT_MERCHANT_NOTE).toMatch(/capped per store/);
  });
});
