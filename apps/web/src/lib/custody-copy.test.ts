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
