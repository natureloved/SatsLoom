import { describe, expect, it, vi } from "vitest";
import {
  buildDepositRecipients,
  connectUniSat,
  detectWallets,
  isSignetAddress,
  payWithUniSat,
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
  it("finds Xverse and UniSat when injected", () => {
    expect(
      detectWallets({ XverseProviders: { BitcoinProvider: {} }, unisat: {} }),
    ).toEqual({ xverse: true, unisat: true });
  });

  it("finds neither when nothing is injected", () => {
    expect(detectWallets({})).toEqual({ xverse: false, unisat: false });
    expect(detectWallets(undefined)).toEqual({ xverse: false, unisat: false });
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
});

describe("UniSat flow (mocked provider)", () => {
  const TXID = "a".repeat(64);

  it("connects and pays the exact deposit", async () => {
    const unisat = {
      requestAccounts: vi.fn(async () => [P2WPKH]),
      sendBitcoin: vi.fn(async () => TXID),
    };
    const wallet = await connectUniSat(unisat);
    expect(wallet).toEqual({ provider: "unisat", address: P2WPKH, network: "signet" });
    const txid = await payWithUniSat(unisat, { vaultAddress: VAULT, amountSats: 10_000 });
    expect(txid).toBe(TXID);
    expect(unisat.sendBitcoin).toHaveBeenCalledWith(VAULT, 10_000);
    expect(signetTxUrl(txid)).toBe(`https://mempool.space/signet/tx/${TXID}`);
  });

  it("refuses a mainnet wallet and a missing txid", async () => {
    const mainnet = {
      requestAccounts: vi.fn(async () => [MAINNET]),
      sendBitcoin: vi.fn(async () => TXID),
    };
    await expect(connectUniSat(mainnet)).rejects.toThrow(/Tachi signet/);
    const noTxid = {
      requestAccounts: vi.fn(async () => [P2WPKH]),
      sendBitcoin: vi.fn(async () => "not-a-txid"),
    };
    await expect(payWithUniSat(noTxid, { vaultAddress: VAULT, amountSats: 10_000 })).rejects.toThrow(
      "did not return a transaction id",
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
