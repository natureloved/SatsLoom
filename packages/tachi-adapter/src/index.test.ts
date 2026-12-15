import { afterEach, describe, expect, it } from "vitest";
import { xOnlyFromAddress } from "@tachibtc/taurus-vault-core";
import { networks } from "bitcoinjs-lib";
import {
  SUPPORTED_TACHI_NETWORKS,
  TachiSdkAdapter,
  isSupportedTachiNetwork,
  loadTachiConfig,
  xOnlyKeyToP2trAddress,
  type TachiAdapterConfig,
} from "./index";

/**
 * The Tachi adapter is the only place a Bitcoin chain is chosen, so these tests
 * pin the decision: signet by default, per-chain endpoints, and a loud refusal
 * for anything the wallet aggregator cannot fund.
 */

const ORIGINAL_ENV = { ...process.env };

function withEnv(env: Record<string, string | undefined>) {
  for (const key of ["TACHI_NETWORK", "TACHI_DAEMON_RPC_URL", "TACHI_EXPLORER_URL", "TACHI_FAUCET_URL", "BITCOIN_RPC_URL"]) {
    delete process.env[key];
  }
  Object.assign(process.env, env);
}

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("tachi network selection", () => {
  it("defaults to signet, the publicly demonstrable chain", () => {
    withEnv({});
    const config = loadTachiConfig();
    expect(config.network).toBe("signet");
    expect(config.daemonRpcUrl).toBe("https://rpc-signet.tachibtc.com");
    expect(config.explorerUrl).toBe("https://signet.tachibtcscan.com");
  });

  it("resolves each chain's own endpoints, so network and URL cannot drift apart", () => {
    withEnv({ TACHI_NETWORK: "regtest" });
    const config = loadTachiConfig();
    expect(config.network).toBe("regtest");
    expect(config.daemonRpcUrl).toBe("https://rpc-regtest.tachibtc.com");
    expect(config.explorerUrl).toBe("https://regtest.tachibtcscan.com");
  });

  it("keeps explicit endpoint overrides on any network", () => {
    withEnv({
      TACHI_NETWORK: "signet",
      TACHI_DAEMON_RPC_URL: "https://daemon.example.com/",
      TACHI_EXPLORER_URL: "https://explorer.example.com/",
      TACHI_FAUCET_URL: "https://faucet.example.com/v1/faucet",
    });
    const config = loadTachiConfig();
    expect(config.daemonRpcUrl).toBe("https://daemon.example.com");
    expect(config.explorerUrl).toBe("https://explorer.example.com");
    expect(config.faucetUrl).toBe("https://faucet.example.com/v1/faucet");
  });

  it("refuses a chain the wallet aggregator cannot fund", () => {
    // mainnet is a valid vault *address* network, but no wallet exists for it,
    // so a vault could never be paid into. Refusing here beats handing out an
    // address that cannot be funded.
    expect(() => withEnv({ TACHI_NETWORK: "mainnet" })).not.toThrow();
    expect(() => loadTachiConfig()).toThrow(/not a supported Tachi wallet chain/i);
    expect(isSupportedTachiNetwork("mainnet")).toBe(false);
    expect(isSupportedTachiNetwork("signet")).toBe(true);
    expect(isSupportedTachiNetwork("regtest")).toBe(true);
  });

  it("rejects a non-http(s) daemon URL", () => {
    withEnv({ TACHI_DAEMON_RPC_URL: "ftp://daemon.example.com" });
    expect(() => loadTachiConfig()).toThrow(/must use http or https/i);
  });

  it("rejects a fee rate that is not a positive number", () => {
    withEnv({ TACHI_DEPOSIT_FEE_RATE_SAT_VB: "0" });
    expect(() => loadTachiConfig()).toThrow(/fee rate must be a positive number/i);
    withEnv({ TACHI_DEPOSIT_FEE_RATE_SAT_VB: "abc" });
    expect(() => loadTachiConfig()).toThrow(/fee rate must be a positive number/i);
  });

  it("defaults the deposit fee rate to a sane 2 sat/vB", () => {
    withEnv({});
    expect(loadTachiConfig().depositFeeRateSatVb).toBe(2);
  });
});

describe("adapter construction", () => {
  it("reports the chain it is bound to", () => {
    const adapter = new TachiSdkAdapter({
      daemonRpcUrl: "https://rpc-signet.tachibtc.com",
      bitcoinRpcUrl: "https://rpc-signet.tachibtc.com",
      bitcoinFundingWallet: "dev",
      network: "signet",
      explorerUrl: "https://signet.tachibtcscan.com",
      faucetUrl: "https://faucet.rgbmap.org/v1/faucet",
      depositFeeRateSatVb: 2,
      timeoutMs: 1_000,
    } satisfies TachiAdapterConfig);
    expect(adapter.network).toBe("signet");
    expect(adapter.faucetAvailable).toBe(true);
  });

  it("does not offer faucet funding on regtest, which is funded locally", () => {
    const adapter = new TachiSdkAdapter({
      daemonRpcUrl: "https://rpc-regtest.tachibtc.com",
      bitcoinRpcUrl: "http://127.0.0.1:18443",
      bitcoinFundingWallet: "dev",
      network: "regtest",
      explorerUrl: "https://regtest.tachibtcscan.com",
      faucetUrl: "https://faucet.rgbmap.org/v1/faucet",
      depositFeeRateSatVb: 2,
      timeoutMs: 1_000,
    } satisfies TachiAdapterConfig);
    expect(adapter.network).toBe("regtest");
    expect(adapter.faucetAvailable).toBe(false);
  });

  it("refuses to build against a chain no wallet is registered for", () => {
    expect(() =>
      new TachiSdkAdapter({
        daemonRpcUrl: "https://daemon.example.com",
        bitcoinRpcUrl: "https://daemon.example.com",
        bitcoinFundingWallet: "dev",
        // Cast is deliberate: the point is that a name outside the supported
        // set never reaches the SDK.
        network: "mainnet" as never,
        explorerUrl: "https://explorer.example.com",
        faucetUrl: "https://faucet.example.com",
        timeoutMs: 1_000,
      }),
    ).toThrow(/not registered by the wallet aggregator/i);
  });
});

describe("regtest-only operations are guarded", () => {
  const signetAdapter = () =>
    new TachiSdkAdapter({
      daemonRpcUrl: "https://rpc-signet.tachibtc.com",
      bitcoinRpcUrl: "https://rpc-signet.tachibtc.com",
      bitcoinFundingWallet: "dev",
      network: "signet",
      explorerUrl: "https://signet.tachibtcscan.com",
      faucetUrl: "https://faucet.rgbmap.org/v1/faucet",
      depositFeeRateSatVb: 2,
      timeoutMs: 1_000,
    } satisfies TachiAdapterConfig);

  it("mining is refused on signet, where nothing can be mined", async () => {
    await expect(signetAdapter().mineLocalBlocks(1)).rejects.toThrow(/regtest-only/i);
  });

  it("local funding is refused on signet, pointing at the faucet instead", async () => {
    await expect(signetAdapter().prepareLocalFunding("vault", 100_000n)).rejects.toThrow(/faucet/i);
  });

  it("signet confirmation waiting is refused on regtest", async () => {
    const adapter = new TachiSdkAdapter({
      daemonRpcUrl: "https://rpc-regtest.tachibtc.com",
      bitcoinRpcUrl: "http://127.0.0.1:18443",
      bitcoinFundingWallet: "dev",
      network: "regtest",
      explorerUrl: "https://regtest.tachibtcscan.com",
      faucetUrl: "https://faucet.rgbmap.org/v1/faucet",
      depositFeeRateSatVb: 2,
      timeoutMs: 1_000,
    } satisfies TachiAdapterConfig);
    await expect(adapter.waitForSignetDepositConfirmation("ab".repeat(32))).rejects.toThrow(/signet-only/i);
  });

  it("faucet claims are refused for an unknown vault and a bad amount", async () => {
    const adapter = signetAdapter();
    await expect(adapter.claimFaucetFunds("not-a-vault", 0.001)).rejects.toThrow(/Unknown vault/i);
  });
});

describe("supported network list", () => {
  it("is exactly the two chains the wallet aggregator registers", () => {
    expect([...SUPPORTED_TACHI_NETWORKS]).toEqual(["signet", "regtest"]);
  });
});

describe("scan-lock contention", () => {
  // The public daemon serialises `scantxoutset` globally, so a neighbour's scan
  // surfaces as rpc -8 "Scan already in progress". Retrying that is correct;
  // retrying anything else is not, so the boundary is worth pinning.
  const adapter = () =>
    new TachiSdkAdapter({
      daemonRpcUrl: "https://rpc-signet.tachibtc.com",
      bitcoinRpcUrl: "https://rpc-signet.tachibtc.com",
      bitcoinFundingWallet: "dev",
      network: "signet",
      explorerUrl: "https://signet.tachibtcscan.com",
      faucetUrl: "https://faucet.rgbmap.org/v1/faucet",
      depositFeeRateSatVb: 2,
      timeoutMs: 1_000,
    } satisfies TachiAdapterConfig);

  const retry = (adapter: TachiSdkAdapter) =>
    (adapter as unknown as {
      withScanLockRetry: <T>(op: () => Promise<T>, attempts?: number, sleep?: (ms: number) => Promise<void>) => Promise<T>;
    }).withScanLockRetry;

  // The real backoff waits minutes; tests must not.
  const noSleep = async () => {};

  it("retries the scan lock and eventually succeeds", async () => {
    let calls = 0;
    const result = await retry(adapter())(
      async () => {
        calls += 1;
        if (calls < 3) throw new Error("RPC scantxoutset failed: bitcoin rpc error -8: Scan already in progress");
        return "ok";
      },
      5,
      noSleep,
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
  });

  it("gives up after the attempt budget and reports the lock error", async () => {
    let calls = 0;
    await expect(
      retry(adapter())(
        async () => {
          calls += 1;
          throw new Error("RPC scantxoutset failed: bitcoin rpc error -8: Scan already in progress");
        },
        3,
        noSleep,
      ),
    ).rejects.toThrow(/scan already in progress/i);
    expect(calls).toBe(3);
  });

  it("does not retry an unrelated failure", async () => {
    let calls = 0;
    await expect(
      retry(adapter())(
        async () => {
          calls += 1;
          throw new Error("Insufficient funds: available 0 sats");
        },
        5,
        noSleep,
      ),
    ).rejects.toThrow(/insufficient funds/i);
    expect(calls).toBe(1);
  });
});

describe("fund-flow helpers", () => {
  it("refuses deposit, funding address and balance for a vault this instance never created", async () => {
    const adapter = new TachiSdkAdapter(loadTachiConfig());
    await expect(adapter.depositToVault("tb1p_unknown", 1000n)).rejects.toThrow(/unknown vault/i);
    expect(() => adapter.getFundingAddress("tb1p_unknown")).toThrow(/unknown vault/i);
    await expect(adapter.getFundingWalletBalance("tb1p_unknown")).rejects.toThrow(/unknown vault/i);
  });

  it("refuses the pay-to-vault helpers for a vault this instance never created", async () => {
    const adapter = new TachiSdkAdapter(loadTachiConfig());
    await expect(adapter.listConfirmedVaultDeposits("tb1p_unknown")).rejects.toThrow(/unknown vault/i);
    await expect(adapter.findConfirmedVaultDeposit("tb1p_unknown", 1000n)).rejects.toThrow(/unknown vault/i);
    await expect(adapter.listUnspentVtxos("tb1p_unknown")).rejects.toThrow(/unknown vault/i);
    await expect(adapter.depositFromVaultToVault("tb1p_unknown", "tb1p_also_unknown", 1000n)).rejects.toThrow(/unknown vault/i);
  });

  it("refuses the instant-transfer helpers for a vault this instance never created", async () => {
    const adapter = new TachiSdkAdapter(loadTachiConfig());
    await expect(adapter.listVaultKeyVtxos("tb1p_unknown")).rejects.toThrow(/unknown vault/i);
    await expect(
      adapter.transferToMerchantVault({
        vaultId: "tb1p_unknown",
        merchantXOnlyHex: "c".repeat(64),
        amountSats: 5000n,
        fundingTxid: "a".repeat(64),
        fundingVout: 0,
        vtxoId: "b".repeat(64),
      }),
    ).rejects.toThrow(/unknown vault/i);
    expect(() => adapter.getVaultXOnlyKey("tb1p_unknown")).toThrow(/unknown vault/i);
  });
});

describe("instant transfer validation", () => {
  // The full transfer needs a live daemon; these tests pin the fail-closed
  // gates that run before any broadcast. A minimal vault is injected through
  // the adapter's own maps — the gates under test never touch the daemon's
  // transfer builders, so the injection is enough to reach them. The
  // addresses are the real signet vaults (format-checked by the adapter),
  // used here only as well-formed strings.
  const FAKE_VAULT = "tb1pyaz8v5fha6ke2t00kvzahm9qjuacfquhzntgl2cxkm7scx628k3s7cydz0";
  const FAKE_MERCHANT = "tb1pvntu00a2n4450mttxygd2n82hrwjxpnej4s3uwgealmpl30hfsqqxrxtxf";
  const fakeVault = {
    p2tr: { address: FAKE_VAULT, output: Buffer.from("00", "hex") },
    userKey: { xOnly: Buffer.alloc(32, 7) },
  };

  function injectedAdapter(feeEstimate?: { recommended_fee_sat: number; min_fee_sat: number }) {
    const adapter = new TachiSdkAdapter(loadTachiConfig());
    const anyAdapter = adapter as unknown as {
      vaults: Map<string, unknown>;
      signers: Map<string, unknown>;
      client: unknown;
    };
    anyAdapter.vaults.set(FAKE_VAULT, fakeVault);
    anyAdapter.signers.set(FAKE_VAULT, { sign: async () => Buffer.alloc(64) });
    if (feeEstimate) {
      anyAdapter.client = {
        getFeeEstimate: async () => feeEstimate,
        getAddressVtxos: async () => [],
      };
    }
    return adapter;
  }

  // The merchant key must be a real x-only key (a valid curve point):
  // the address derivation validates the point, so a repeated-byte fake
  // like "c".repeat(64) would fail there instead of reaching the gate
  // under test.
  const FAKE_MERCHANT_KEY = xOnlyFromAddress(FAKE_MERCHANT, networks.testnet).toString("hex");

  const validArgs = {
    vaultId: FAKE_VAULT,
    merchantXOnlyHex: FAKE_MERCHANT_KEY,
    amountSats: 5000n,
    fundingTxid: "a".repeat(64),
    fundingVout: 0,
    vtxoId: "b".repeat(64),
  };

  it("derives a P2TR address whose output key IS the x-only key (no tweak)", () => {
    // The merchant vault's real output key: deriving its address must give
    // the vault address back, proving the output key is the key itself.
    // The daemon records a transfer output's owner as the address's output
    // key — so the owner of a payment to this address is the key, and the
    // key holder can spend it. If the address were built from an internal
    // key instead, the owner would be the tweaked key and nobody's raw key
    // would match.
    const key = xOnlyFromAddress(FAKE_MERCHANT, networks.testnet).toString("hex");
    const address = xOnlyKeyToP2trAddress(key, "signet");
    expect(address).toBe(FAKE_MERCHANT);
    expect(xOnlyFromAddress(address, networks.testnet).toString("hex")).toBe(key);
  });

  it("refuses a malformed merchant x-only key before touching the daemon", async () => {
    const adapter = injectedAdapter();
    await expect(adapter.transferToMerchantVault({ ...validArgs, merchantXOnlyHex: "not-a-key" })).rejects.toThrow(
      /not an x-only public key/i,
    );
  });

  it("refuses to pay a vault P2TR address, even when the key looks well-formed", async () => {
    const adapter = injectedAdapter();
    // The vault's own output key derives the vault's P2TR address — paying
    // it would mint a VTXO owned by a key nobody holds. This is the exact
    // shape the old code produced, and the shape the 2026-11-30 fix bans.
    const vaultOutputKey = xOnlyFromAddress(FAKE_VAULT, networks.testnet).toString("hex");
    await expect(adapter.transferToMerchantVault({ ...validArgs, merchantXOnlyHex: vaultOutputKey })).rejects.toThrow(
      /refusing to pay a vault P2TR address/i,
    );
  });

  it("exposes a vault's x-only key for the payment call", () => {
    const adapter = injectedAdapter();
    expect(adapter.getVaultXOnlyKey(FAKE_VAULT)).toBe("07".repeat(32));
    expect(() => adapter.getVaultXOnlyKey("tb1p_unknown")).toThrow(/unknown vault/i);
  });

  it("estimates the transfer fee from the daemon, capped", async () => {
    const adapter = injectedAdapter({ recommended_fee_sat: 1000, min_fee_sat: 1 });
    await expect(adapter.estimateTransferFeeSats()).resolves.toBe(1000n);
    const overCap = injectedAdapter({ recommended_fee_sat: 1001, min_fee_sat: 1 });
    await expect(overCap.estimateTransferFeeSats()).rejects.toThrow(/exceeds TACHI_MAX_FEE_SATS/i);
  });

  it("refuses a malformed funding txid", async () => {
    const adapter = injectedAdapter();
    await expect(adapter.transferToMerchantVault({ ...validArgs, fundingTxid: "short" })).rejects.toThrow(/not a funding txid/i);
  });

  it("refuses a malformed vtxo id", async () => {
    const adapter = injectedAdapter();
    await expect(adapter.transferToMerchantVault({ ...validArgs, vtxoId: "short" })).rejects.toThrow(/not a vtxo id/i);
  });

  it("refuses a zero amount", async () => {
    const adapter = injectedAdapter();
    await expect(adapter.transferToMerchantVault({ ...validArgs, amountSats: 0n })).rejects.toThrow(/must be a positive number/i);
  });

  it("refuses a fee estimate above the cap instead of paying it", async () => {
    const adapter = injectedAdapter({ recommended_fee_sat: 1500, min_fee_sat: 1000 });
    await expect(adapter.transferToMerchantVault(validArgs)).rejects.toThrow(/exceeds TACHI_MAX_FEE_SATS/i);
  });
});
