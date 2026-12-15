import { describe, expect, it, vi } from "vitest";
import {
  buildDepositRecipients,
  detectWallets,
  isMobileBrowser,
  isSignetAddress,
  pickMerchantXverseKey,
  pickPaymentAddress,
  signetTxUrl,
  switchXverseToTachiSignet,
  tachiSignetAddNetworkParams,
  walletErrorMessage,
  xverseAppBrowserUrl,
  xverseConnectRoute,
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

describe("xverseAppBrowserUrl", () => {
  it("encodes the full entry URL, hash route included", () => {
    expect(xverseAppBrowserUrl("https://satsloom.vercel.app/#start")).toBe(
      "https://connect.xverse.app/browser?url=https%3A%2F%2Fsatsloom.vercel.app%2F%23start",
    );
  });

  it("never carries the checkout bearer token into the deep link", () => {
    const token = "AbC_123-xyzTokenValue0123456789abcd";
    const checkout = `https://satsloom.vercel.app/#checkout/123e4567-e89b-12d3-a456-426614174000/${token}`;
    const deep = xverseAppBrowserUrl(checkout);
    expect(deep.startsWith("https://connect.xverse.app/browser?url=")).toBe(true);
    expect(deep).not.toContain(token);
    expect(decodeURIComponent(deep.slice(deep.indexOf("url=") + 4))).toBe(
      "https://satsloom.vercel.app/#checkout/123e4567-e89b-12d3-a456-426614174000",
    );
    expect(deep).not.toContain("#");
    expect(deep).not.toContain("&");
  });

  it("carries only the single-use handoff code when one is provided", () => {
    const token = "AbC_123-xyzTokenValue0123456789abcd";
    const code = "handoffCodeValue0123456789abcdefghij";
    const checkout = `https://satsloom.vercel.app/#checkout/123e4567-e89b-12d3-a456-426614174000/${token}`;
    const deep = xverseAppBrowserUrl(checkout, code);
    expect(deep).not.toContain(token);
    expect(decodeURIComponent(deep.slice(deep.indexOf("url=") + 4))).toBe(
      `https://satsloom.vercel.app/#checkout/123e4567-e89b-12d3-a456-426614174000/handoff/${code}`,
    );
  });

  it("drops token-like query parameters", () => {
    const deep = xverseAppBrowserUrl("https://satsloom.vercel.app/?token=secretvalue&a=1#start");
    expect(deep).not.toContain("secretvalue");
    expect(decodeURIComponent(deep.slice(deep.indexOf("url=") + 4))).toContain("a=1");
  });

  it("encodes query strings without splitting parameters", () => {
    const deep = xverseAppBrowserUrl("https://satsloom.vercel.app/?a=1&b=2#start");
    expect(decodeURIComponent(deep.slice(deep.indexOf("url=") + 4))).toBe(
      "https://satsloom.vercel.app/?a=1&b=2#start",
    );
  });

  it("refuses non-http(s) and invalid page addresses", () => {
    expect(() => xverseAppBrowserUrl("javascript:alert(1)")).toThrow(/only http/);
    expect(() => xverseAppBrowserUrl("not a url")).toThrow(/not a valid URL/);
  });
});

describe("isMobileBrowser", () => {
  const IPHONE =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
  const ANDROID =
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36";
  const ANDROID_TABLET =
    "Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
  const IPAD =
    "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
  const IPADOS_DESKTOP_UA =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
  const WINDOWS =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
  const MAC =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
  const LINUX =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

  it("matches phones and tablets with touch", () => {
    expect(isMobileBrowser({ userAgent: IPHONE, maxTouchPoints: 5, coarsePointer: true })).toBe(true);
    expect(isMobileBrowser({ userAgent: ANDROID, maxTouchPoints: 5, coarsePointer: true })).toBe(true);
    expect(isMobileBrowser({ userAgent: ANDROID_TABLET, maxTouchPoints: 5, coarsePointer: true })).toBe(true);
    expect(isMobileBrowser({ userAgent: IPAD, maxTouchPoints: 5, coarsePointer: true })).toBe(true);
  });

  it("matches iPadOS desktop UA only with multi-touch", () => {
    expect(isMobileBrowser({ userAgent: IPADOS_DESKTOP_UA, maxTouchPoints: 5, coarsePointer: true })).toBe(true);
    expect(isMobileBrowser({ userAgent: IPADOS_DESKTOP_UA, maxTouchPoints: 0, coarsePointer: false })).toBe(false);
  });

  it("never matches desktop browsers, touchscreen laptops included", () => {
    expect(isMobileBrowser({ userAgent: WINDOWS, maxTouchPoints: 10, coarsePointer: false })).toBe(false);
    expect(isMobileBrowser({ userAgent: MAC, maxTouchPoints: 0, coarsePointer: false })).toBe(false);
    expect(isMobileBrowser({ userAgent: LINUX, maxTouchPoints: 0, coarsePointer: false })).toBe(false);
    expect(isMobileBrowser({ userAgent: "", maxTouchPoints: 5, coarsePointer: true })).toBe(false);
    expect(isMobileBrowser({})).toBe(false);
  });

  it("trusts a mobile UA when touch signals are unknown, not when they deny touch", () => {
    expect(isMobileBrowser({ userAgent: IPHONE })).toBe(true);
    expect(isMobileBrowser({ userAgent: IPHONE, maxTouchPoints: 0, coarsePointer: false })).toBe(false);
  });
});

describe("xverseConnectRoute", () => {
  it("prefers the injected provider on every device", () => {
    expect(xverseConnectRoute({ providerPresent: true, mobile: true })).toBe("provider");
    expect(xverseConnectRoute({ providerPresent: true, mobile: false })).toBe("provider");
  });

  it("hands a phone without a provider to the app and desktop to install guidance", () => {
    expect(xverseConnectRoute({ providerPresent: false, mobile: true })).toBe("app");
    expect(xverseConnectRoute({ providerPresent: false, mobile: false })).toBe("install");
  });
});
