import { describe, expect, it, vi } from "vitest";
import {
  buildDepositRecipients,
  detectWallets,
  isSignetAddress,
  pickMerchantXverseKey,
  pickPaymentAddress,
  signetTxUrl,
  switchXverseToTachiSignet,
  tachiSignetAddNetworkParams,
  walletErrorMessage,
} from "./wallet";

const VAULT = "tb1pvntu00a2n4450mttxygd2n82hrwjxpnej4s3uwgealmpl30hfsqqxrxtxf";
const P2WPKH = "tb1qtxgzt8ss0dgud8558v0tq08qdgk8xmfwczxrfe";
const MAINNET = "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq";

describe("detectWallets", () => {
  it("finds Xverse when injected", () => {
    expect(
      detectWallets({ XverseProviders: { BitcoinProvider: {} } }),
    ).toEqual({ xverse: true });
  });

  it("ignores a UniSat-only browser: Xverse is the only wallet offered", () => {
    expect(detectWallets({ unisat: {} })).toEqual({ xverse: false });
  });

  it("finds nothing when nothing is injected", () => {
    expect(detectWallets({})).toEqual({ xverse: false });
    expect(detectWallets(undefined)).toEqual({ xverse: false });
  });
});

describe("isSignetAddress", () => {
  it("accepts signet P2TR and P2WPKH addresses", () => {
    expect(isSignetAddress(VAULT)).toBe(true);
    expect(isSignetAddress(P2WPKH)).toBe(true);
  });

  it("rejects mainnet and garbage", () => {
    expect(isSignetAddress(MAINNET)).toBe(false);
    expect(isSignetAddress("not an address")).toBe(false);
    expect(isSignetAddress("")).toBe(false);
  });
});

describe("buildDepositRecipients", () => {
  it("builds the exact deposit to the merchant vault", () => {
    expect(buildDepositRecipients(VAULT, 10_000)).toEqual([
      { address: VAULT, amount: 10_000 },
    ]);
  });

  it("refuses a non-signet recipient and a bad amount", () => {
    expect(() => buildDepositRecipients(MAINNET, 10_000)).toThrow("not a signet address");
    expect(() => buildDepositRecipients(VAULT, 0)).toThrow("positive amount");
    expect(() => buildDepositRecipients(VAULT, 1.5)).toThrow("positive amount");
    expect(() => buildDepositRecipients(VAULT, Number.NaN)).toThrow("positive amount");
  });
});

describe("pickPaymentAddress", () => {
  it("prefers the payment-purpose signet address", () => {
    expect(
      pickPaymentAddress([
        { address: "tb1qordinalsxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", purpose: "ordinals" },
        { address: P2WPKH, purpose: "payment" },
      ]),
    ).toBe(P2WPKH);
  });

  it("returns null when the wallet is on mainnet", () => {
    expect(
      pickPaymentAddress([{ address: MAINNET, purpose: "payment" }]),
    ).toBeNull();
  });

  it("returns null for an empty account list", () => {
    expect(pickPaymentAddress([])).toBeNull();
  });
});

describe("walletErrorMessage", () => {
  it("turns a rejection into a plain nothing-was-sent message", () => {
    expect(walletErrorMessage(new Error("User rejected the request"))).toBe(
      "Wallet request was rejected in the wallet. Nothing was sent.",
    );
  });

  it("passes real errors through", () => {
    expect(walletErrorMessage(new Error("boom"))).toBe("boom");
  });

  it("names Xverse only when no wallet is found", () => {
    expect(walletErrorMessage(new Error("provider not found"))).toBe(
      "No wallet was found. Install Xverse and try again.",
    );
  });
});

describe("signetTxUrl", () => {
  it("links a sent deposit to mempool.space signet", () => {
    expect(signetTxUrl("a".repeat(64))).toBe(
      `https://mempool.space/signet/tx/${"a".repeat(64)}`,
    );
  });
});

describe("Tachi signet network switch", () => {
  it("builds wallet_addNetwork params for the Tachi signet RPC", () => {
    expect(tachiSignetAddNetworkParams()).toEqual({
      chain: "bitcoin",
      type: "Signet",
      name: "Tachi signet",
      rpcUrl: "https://rpc-signet.tachibtc.com",
      blockExplorerUrl: "https://signet.tachibtcscan.com",
      switch: true,
    });
  });

  it("requests the switch and resolves when the wallet accepts", async () => {
    const request = vi.fn(async () => ({ status: "success" }));
    await switchXverseToTachiSignet(request);
    expect(request).toHaveBeenCalledWith("wallet_addNetwork", tachiSignetAddNetworkParams());
  });

  it("throws a loud wrong-chain warning when the wallet refuses", async () => {
    const refused = vi.fn(async () => ({ status: "error", error: { message: "unsupported" } }));
    await expect(switchXverseToTachiSignet(refused)).rejects.toThrow(/could not switch to Tachi signet/);
    const threw = vi.fn(async () => {
      throw new Error("method not found");
    });
    await expect(switchXverseToTachiSignet(threw)).rejects.toThrow(/would not credit/);
  });
});

describe("pickMerchantXverseKey", () => {
  const XONLY = "d581fae4f23d571e02285ddcd3f6b8bbc340afbc195d9b3cecc7f3ba6aa9ff13";

  it("takes the x-only key from the signet Taproot (ordinals) account", () => {
    expect(
      pickMerchantXverseKey([
        { address: P2WPKH, publicKey: `02${"a".repeat(64)}`, purpose: "payment", addressType: "p2wpkh" },
        { address: VAULT, publicKey: XONLY, purpose: "ordinals", addressType: "p2tr" },
      ]),
    ).toEqual({ xOnlyKey: XONLY, address: VAULT });
  });

  it("strips the prefix from a compressed public key", () => {
    expect(
      pickMerchantXverseKey([
        { address: VAULT, publicKey: `03${XONLY.toUpperCase()}`, purpose: "ordinals", addressType: "p2tr" },
      ]),
    ).toEqual({ xOnlyKey: XONLY, address: VAULT });
  });

  it("refuses payment-only, mainnet, and malformed accounts", () => {
    expect(
      pickMerchantXverseKey([
        { address: P2WPKH, publicKey: XONLY, purpose: "payment", addressType: "p2wpkh" },
      ]),
    ).toBeNull();
    expect(
      pickMerchantXverseKey([
        { address: MAINNET, publicKey: XONLY, purpose: "ordinals", addressType: "p2tr" },
      ]),
    ).toBeNull();
    expect(
      pickMerchantXverseKey([
        { address: VAULT, publicKey: "not-a-key", purpose: "ordinals", addressType: "p2tr" },
      ]),
    ).toBeNull();
    expect(pickMerchantXverseKey([])).toBeNull();
  });
});
