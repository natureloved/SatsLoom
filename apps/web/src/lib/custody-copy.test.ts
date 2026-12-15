import { describe, expect, it } from "vitest";
import { dashboardVaultCopy, VAULT_WORDS_WARNING, XVERSE_RECEIVE_ONLY_NOTE } from "./custody-copy";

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

  it("labels merchant Xverse receive-only and warns off seed pasting", () => {
    expect(XVERSE_RECEIVE_ONLY_NOTE).toMatch(/Receive-only/);
    expect(XVERSE_RECEIVE_ONLY_NOTE).toMatch(/withdrawals and refunds .* not supported/);
    expect(VAULT_WORDS_WARNING).toMatch(/Never paste a wallet seed phrase/);
  });
});
