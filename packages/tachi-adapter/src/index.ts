import { TachiClient, type ValidatorInfo } from "@tachibtc/tachi-sdk-ts";
import {
  createVault as createTaurusVault,
  depositToVault as depositTaurusVault,
  buildTachiTxDeposit,
  buildTachiTxTransfer,
  buildVtxoPsbt,
  broadcastTachiTx,
  decodeTachiTxOnDaemon,
  encodeTachiTx,
  getVtxo,
  getAccountNonce,
  signTachiTx,
  signVtxoPsbtAsUser,
  buildUnilateralExitPsbt,
  finalizeUnilateralExitPsbt,
  signUnilateralExitPsbtAsUser,
  vtxoIdFromDeposit,
  waitForTachiTxCommit,
  waitForVtxoCommit,
  verifyVtxoPsbt,
  verifyUnilateralExitPsbt,
  verifyVaultP2tr,
  type Vault,
} from "@tachibtc/taurus-vault-core";
import {
  BitcoinCoreRpcClient,
  Keystore,
  SAFE_DUST_THRESHOLD_SATS,
  WalletAggregator,
  getNetwork,
  listNetworks,
} from "@tachibtc/taurus-wallet-aggregator";
import { networks, payments } from "bitcoinjs-lib";
import type { DaemonStatus, Validator, VaultSummary, VerificationResult } from "@satsloom/shared";
import { daemonRejectionFromError, tachiTransferHashFromBytes } from "./transfer-commit.ts";

export { daemonRejectionFromError, tachiTransferHashFromBytes } from "./transfer-commit.ts";
export type { DaemonRejection } from "./transfer-commit.ts";

/**
 * Chains the wallet aggregator actually registers. The vault SDK's own
 * `VaultNetworkName` is wider than this (it also names mainnet/testnet for
 * address encoding), but a vault can only be *funded* through a wallet, and a
 * wallet only exists on these two chains. Refusing anything else here is the
 * honest boundary: asking for mainnet would produce an address that no
 * supported wallet could ever pay into.
 */
export const SUPPORTED_TACHI_NETWORKS = ["signet", "regtest"] as const;
export type TachiNetwork = (typeof SUPPORTED_TACHI_NETWORKS)[number];

function isLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function isSupportedTachiNetwork(value: string): value is TachiNetwork {
  return (SUPPORTED_TACHI_NETWORKS as readonly string[]).includes(value);
}

/** Per-chain defaults, so the network choice and the endpoints cannot drift apart. */
const NETWORK_DEFAULTS: Record<TachiNetwork, { daemonRpcUrl: string; explorerUrl: string; faucetUrl: string }> = {
  signet: {
    daemonRpcUrl: "https://rpc-signet.tachibtc.com",
    explorerUrl: "https://signet.tachibtcscan.com",
    // Public, no-auth Bitcoin signet faucet. Tachi runs on the same chain, so a
    // wallet funded here can pay a Tachi vault's P2TR output. The Tachi-hosted
    // faucet (https://faucet.tachibtc.com) also exists but requires GitHub/X
    // sign-in, so it cannot be driven from a script.
    faucetUrl: "https://faucet.rgbmap.org/v1/faucet",
  },
  regtest: {
    daemonRpcUrl: "https://rpc-regtest.tachibtc.com",
    explorerUrl: "https://regtest.tachibtcscan.com",
    faucetUrl: "https://faucet.rgbmap.org/v1/faucet",
  },
};

export type TachiAdapterConfig = {
  daemonRpcUrl: string;
  bitcoinRpcUrl: string;
  bitcoinRpcUsername?: string;
  bitcoinRpcPassword?: string;
  bitcoinFundingWallet: string;
  network: TachiNetwork;
  explorerUrl: string;
  faucetUrl: string;
  /** Fee rate the adapter asks the SDK to build a vault deposit at. */
  depositFeeRateSatVb: number;
  timeoutMs: number;
};

function requireHttpUrl(value: string, label: string): string {
  const parsed = new URL(value);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use http or https`);
  }
  return parsed.toString().replace(/\/$/, "");
}

/** A fee rate must be a positive number; a typo here silently misprices a deposit. */
function parseFeeRate(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Fee rate must be a positive number, got "${value}"`);
  }
  return parsed;
}

export function loadTachiConfig(): TachiAdapterConfig {
  const networkRaw = process.env.TACHI_NETWORK?.trim();  if (networkRaw && !isSupportedTachiNetwork(networkRaw)) {
    throw new Error(
      `TACHI_NETWORK="${networkRaw}" is not a supported Tachi wallet chain. ` +
        `Supported: ${SUPPORTED_TACHI_NETWORKS.join(", ")} (the wallet aggregator registers only these).`,
    );
  }
  // Signet is the default: it is the publicly demonstrable chain, and the SDK's
  // own DEFAULT_WALLET_NETWORK is already SIGNET. The guard above already
  // rejected an unsupported value; re-checking here keeps the narrowing
  // explicit instead of relying on control-flow analysis.
  const network: TachiNetwork = networkRaw && isSupportedTachiNetwork(networkRaw) ? networkRaw : "signet";
  const defaults = NETWORK_DEFAULTS[network];

  const daemonRpcUrl = requireHttpUrl(process.env.TACHI_DAEMON_RPC_URL ?? defaults.daemonRpcUrl, "TACHI_DAEMON_RPC_URL");
  const bitcoinRpcUrl = requireHttpUrl(process.env.BITCOIN_RPC_URL ?? daemonRpcUrl, "BITCOIN_RPC_URL");
  return {
    daemonRpcUrl,
    bitcoinRpcUrl,
    bitcoinRpcUsername: process.env.BITCOIN_RPC_USERNAME,
    bitcoinRpcPassword: process.env.BITCOIN_RPC_PASSWORD,
    bitcoinFundingWallet: process.env.BITCOIN_FUNDING_WALLET ?? "dev",
    network,
    explorerUrl: requireHttpUrl(process.env.TACHI_EXPLORER_URL ?? defaults.explorerUrl, "TACHI_EXPLORER_URL"),
    faucetUrl: requireHttpUrl(process.env.TACHI_FAUCET_URL ?? defaults.faucetUrl, "TACHI_FAUCET_URL"),
    depositFeeRateSatVb: parseFeeRate(process.env.TACHI_DEPOSIT_FEE_RATE_SAT_VB, 2),
    timeoutMs: Number(process.env.TACHI_RPC_TIMEOUT_MS ?? 30_000),
  };
}

/**
 * P2TR address whose Taproot output key IS the given x-only key, verbatim.
 * This is the address form the Tachi team's 2026-11-30 feedback prescribes:
 * `payments.p2tr({ pubkey: xOnly })` — in bitcoinjs-lib the `pubkey` option
 * is the output key, used as-is, while `internalPubkey` would be tweaked
 * (BIP-341) and produce an output key nobody's raw key matches. A transfer
 * output paid to this address mints a VTXO owned by the x-only key itself,
 * so the key holder can spend it with their own signature — no quorum, no
 * CSV exit. The old code paid vault P2TR addresses instead (internal key =
 * the NUMS point, tweaked), whose output keys nobody holds; those VTXOs are
 * stranded and unrecoverable. Signet and testnet share the `tb` bech32
 * prefix; regtest uses `bcrt`.
 */
export function xOnlyKeyToP2trAddress(xOnlyHex: string, network: TachiNetwork): string {
  if (!/^[0-9a-f]{64}$/i.test(xOnlyHex)) {
    throw new Error(`Not an x-only public key (64 hex chars): ${xOnlyHex.slice(0, 16)}…`);
  }
  const bitcoinNetwork = network === "regtest" ? networks.regtest : networks.testnet;
  try {
    const { address } = payments.p2tr({ pubkey: Buffer.from(xOnlyHex, "hex"), network: bitcoinNetwork });
    if (!address) throw new Error("no address derived");
    return address;
  } catch (error) {
    throw new Error(
      `Could not derive a P2TR address for x-only key ${xOnlyHex.slice(0, 16)}…: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Everything needed to finish a transfer that was accepted for broadcast.
 * JSON-safe on purpose: the caller persists it, so a timeout or a restart
 * can look the same transfer up again instead of guessing or re-sending.
 */
export type TransferBroadcast = {
  transferHash: string;
  recipientXOnlyHex: string;
  senderXOnlyHex: string;
  amountSats: string;
  changeSats: string;
  feeSats: string;
  inputVtxoIds: string[];
  priorRecipientIds: string[];
  priorSenderIds: string[];
  /** When the signed bytes were handed to broadcast. Absent on old records. */
  broadcastAt?: string;
  /** Account nonce in the signed envelope, as a decimal string. */
  accountNonce?: string;
};

/** The daemon gave a definitive "no": the inputs were not spent. */
export class TransferRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransferRejectedError";
  }
}

export interface TachiAdapter {
  getStatus(): Promise<DaemonStatus>;
  getValidators(): Promise<Validator[]>;
  createVault(input: { mnemonic: string }): Promise<VaultSummary>;
  verifyVault(vault: VaultSummary): Promise<VerificationResult>;
  depositToVault(vaultId: string, amountSats: bigint, options?: { allowRedeposit?: boolean }): Promise<{ txid: string; amountSats: bigint }>;
  /**
   * P2WPKH receive address of the vault's funding wallet. Fund this address,
   * never the vault P2TR: a deposit must be *spent from* a wallet the owner
   * controls, and faucet coins sitting on the vault address have no
   * registration path.
   */
  getFundingAddress(vaultId: string): string;
  /**
   * The vault's user key as 64 hex chars (the x-only public key). The
   * instant-payment flow pays this key, never the vault's P2TR address:
   * a VTXO owned by the key is spendable by its holder, while a VTXO paid
   * to the vault address is owned by the address's Taproot output key,
   * which nobody holds. Throws for a vault this instance never created.
   */
  getVaultXOnlyKey(vaultId: string): string;
  /**
   * Unspent VTXOs owned by an x-only key. Does not need a local vault or a
   * private key — the daemon indexes them by the public key.
   */
  listOwnerVtxos(xOnlyHex: string): Promise<Array<{ id: string; amountSats: bigint }>>;
  /** Next account nonce for an x-only key, read from the daemon. */
  getAccountNonce(xOnlyHex: string): Promise<bigint>;
  /** Confirmed balance of the vault's funding wallet, in sats. */
  getFundingWalletBalance(vaultId: string): Promise<bigint>;
  findConfirmedVaultDeposit(vaultId: string, minimumSats: bigint): Promise<{ txid: string; amountSats: bigint } | null>;
  /**
   * Every confirmed unspent output at the vault's P2TR address. The pay-to-vault
   * flow needs the full list: a merchant vault takes many deposits, so a single
   * "first match" cannot tell a new payment from one already settled.
   */
  listConfirmedVaultDeposits(vaultId: string): Promise<Array<{ txid: string; vout: number; amountSats: bigint }>>;
  /**
   * Same scan by address, for a merchant-held key: the vault address is
   * derived from the public key and the live quorum, and this process
   * holds no signer for it, so there is no local vault to look up.
   * Watching an address needs no private key.
   */
  listConfirmedDepositsAtAddress(address: string): Promise<Array<{ txid: string; vout: number; amountSats: bigint }>>;
  /**
   * Unspent VTXOs owned by the vault's key. The pay-to-vault flow reads this
   * before registering a deposit, so a registration that returns an already
   * existing VTXO can be told apart from the fresh one this deposit mints.
   */
  listUnspentVtxos(vaultId: string): Promise<Array<{ id: string; amountSats: bigint }>>;
  /**
   * Unspent VTXOs sitting at the vault's P2TR address. These are the VTXOs
   * a transfer minted as its outputs when the old code paid vault P2TR
   * addresses — the merchant's received payment, and the sender's change —
   * owned by the vault address's Taproot output key, which nobody holds.
   * They are unspendable by any key (the daemon answers code 6, "pubkey
   * does not own vtxo") and unrecoverable by quorum or CSV exit; they are
   * stranded. Since the 2026-11-30 x-only-key fix, transfers pay x-only
   * keys instead, so new payment/change VTXOs appear in the user-key
   * listing (`listUnspentVtxos`), not here. This listing is for observing
   * what a transfer settled at a vault address, never for selecting a
   * spendable input — that is `listUnspentVtxos`. A vault-key VTXO passed
   * to a transfer as the input is refused outright.
   */
  listVaultKeyVtxos(vaultId: string): Promise<Array<{ id: string; amountSats: bigint }>>;
  /**
   * Pays `amountSats` from one vault to the merchant's x-only key with an
   * owner-signed Tachi transfer (TxTransfer) — no quorum cosign, no L1
   * transaction, no block confirmation on the payment leg. The transfer
   * commits on the Tachi ledger in seconds. The payment output goes to the
   * merchant's x-only public key (`merchantXOnlyHex`, 64 hex chars — the
   * merchant vault's userKey.xOnly), and the change output goes back to the
   * sender vault's own x-only key, so both new VTXOs are owned by keys
   * their holders can spend: the merchant can re-spend their payment with
   * their own signature, and the sender can re-spend the change. This is
   * the model the Tachi team confirmed on 2026-11-30. The old code paid
   * the merchant vault's P2TR address instead, minting VTXOs owned by the
   * vault address's Taproot output key — a key nobody holds — which are
   * stranded and unrecoverable; that path is refused here.
   *
   * The input is ONE deposit-minted VTXO owned by the vault's user key
   * (`vtxoId`, minted by the L1 deposit at `fundingTxid`/`fundingVout`),
   * or a transfer-minted VTXO owned by the vault's user key (e.g. a
   * previous payment's change, referenced by the transfer hash and output
   * index that minted it).
   *
   * The fee comes from the daemon's own estimate, capped at
   * TACHI_MAX_FEE_SATS (default 1,000 sats) — never a hard-coded number.
   * The envelope is decode-verified on the daemon before broadcast
   * (nonce / fee / inputs / outputs), broadcast, then awaited until the
   * daemon reports it committed. The merchant and change VTXO ids are read
   * back from the ledger afterwards (snapshot before, diff after), never
   * guessed from the envelope. The change output index is returned as
   * `changeVout`, so the caller can record the change VTXO as the next
   * payment's input (transfer hash + output index is its outpoint).
   */
  transferToMerchantVault(input: {
    vaultId: string;
    merchantXOnlyHex: string;
    amountSats: bigint;
    fundingTxid: string;
    fundingVout: number;
    vtxoId: string;
    /** Called once, before broadcast, with the hash of the signed bytes. Persist it. */
    onBroadcast?: (broadcast: TransferBroadcast) => void;
  }): Promise<{
    transferHash: string;
    merchantVtxoId: string;
    changeVtxoId: string | null;
    changeVout: number | null;
    epoch: number;
    feeSats: bigint;
    inputVtxoId: string;
  }>;
  /**
   * Wait for an already-broadcast transfer and attribute its new VTXOs.
   * Read-only: never signs or broadcasts, so it is safe to call repeatedly.
   */
  finishTransfer(broadcast: TransferBroadcast): Promise<{
    transferHash: string;
    recipientVtxoId: string;
    changeVtxoId: string | null;
    changeVout: number | null;
    epoch: number;
    feeSats: bigint;
    inputVtxoId: string;
    inputVtxoIds: string[];
  }>;
  /**
   * The generic form of `transferToMerchantVault`: pays `amountSats` from
   * one vault to any recipient's x-only key (`recipientXOnlyHex`), with the
   * change back to the sender vault's own x-only key. Same guarantees as
   * the merchant form. Used for the merchant's onward spend (the merchant
   * vault paying the customer key back) as well as for merchant payments.
   */
  /**
   * The daemon's current transfer fee estimate, capped at
   * TACHI_MAX_FEE_SATS. Callers fetch this BEFORE coin selection so the
   * dust check runs at the real fee, then lock it into the transfer via
   * the `feeSats` input below.
   */
  estimateTransferFeeSats(): Promise<bigint>;
  transferToXOnlyKey(input: {
    vaultId: string;
    recipientXOnlyHex: string;
    amountSats: bigint;
    /**
     * Fee locked in by the caller (from estimateTransferFeeSats, the same
     * fee coin selection used). When omitted the adapter estimates itself.
     */
    feeSats?: bigint;
    /** Legacy single-input form. */
    fundingTxid?: string;
    fundingVout?: number;
    vtxoId?: string;
    /**
     * Multi-input form: combine several VTXOs owned by the vault user key
     * to cover amount + fee (coin selection is the caller's job; every
     * input is verified on the ledger here). Change returns to the sender
     * x-only key. Takes precedence over the legacy triple.
     */
    inputs?: Array<{ fundingTxid: string; fundingVout: number; vtxoId: string }>;
  }): Promise<{
    transferHash: string;
    recipientVtxoId: string;
    changeVtxoId: string | null;
    changeVout: number | null;
    epoch: number;
    feeSats: bigint;
    inputVtxoId: string;
    inputVtxoIds: string[];
  }>;
  /**
   * Pays `amountSats` from one vault's funding wallet into another vault's P2TR.
   * This is the pay-to-vault primitive: the source is any P2WPKH wallet (a
   * customer's), the destination is the merchant's vault, and no quorum cosign
   * is involved — a deposit is a plain L1 transaction the source wallet signs
   * alone. The destination is a receiving vault, so the one-deposit guard is
   * bypassed (it would otherwise refuse every deposit after the first); the
   * caller tracks which deposit txids have already been settled.
   */
  depositFromVaultToVault(sourceVaultId: string, targetVaultId: string, amountSats: bigint): Promise<{ txid: string; amountSats: bigint }>;
  registerDeposit(vaultId: string, amountSats: bigint): Promise<{ broadcastHash: string; vtxoId: string; vtxo: unknown; feeSats: bigint }>;
  buildAndSignUserTransfer(vaultId: string, vtxoId: string, fundingTxid: string): Promise<{ signed: boolean; feeSats: bigint }>;
  buildAndSignUnilateralExit(vaultId: string, fundingTxid: string): Promise<{ signed: boolean; finalized: boolean; feeSats: bigint; csvBlocks: number }>;
  /** Regtest only: sends from a local bitcoind wallet and mines a block. */
  prepareLocalFunding(vaultId: string, minimumSats: bigint): Promise<{ funded: boolean; txid?: string }>;
  mineLocalBlocks(count: number): Promise<void>;
  /**
   * Signet funding: claims test coins from the public faucet into the vault's
   * P2WPKH wallet. Returns the faucet txid, or null when the faucet declines.
   */
  claimFaucetFunds(vaultId: string, amountBtc: number): Promise<{ txid: string; sats: bigint } | null>;
  /** True when the adapter's network can be funded from a public faucet. */
  readonly faucetAvailable: boolean;
  /** Chain this adapter is bound to. */
  readonly network: TachiNetwork;
  /** Waits for a public-chain deposit to reach `minConfirmations`. */
  waitForSignetDepositConfirmation(txid: string, minConfirmations?: number): Promise<void>;
  getExplorerUrl(txid: string): string;
}

export class TachiSdkAdapter implements TachiAdapter {
  private readonly client: TachiClient;
  private readonly vaults = new Map<string, Vault>();
  private readonly depositContexts = new Map<string, { wallet: any; rpc: BitcoinCoreRpcClient }>();
  private readonly signers = new Map<string, any>();
  private readonly config: TachiAdapterConfig;

  constructor(config = loadTachiConfig()) {
    this.config = config;
    // A chain the wallet aggregator has not registered cannot fund a vault, so
    // fail here rather than at the first deposit.
    const registered = listNetworks();
    if (!registered.includes(config.network)) {
      throw new Error(
        `Tachi network "${config.network}" is not registered by the wallet aggregator (registered: ${registered.join(", ")}). ` +
          `Supported: ${SUPPORTED_TACHI_NETWORKS.join(", ")}.`,
      );
    }
    this.client = new TachiClient({ baseUrl: config.daemonRpcUrl, timeoutMs: config.timeoutMs });
  }

  async getStatus(): Promise<DaemonStatus> {
    try {
      const [health, status] = await Promise.all([this.client.getHealth(), this.client.getStatus()]);
      const raw = status as Record<string, any>;
      return {
        reachable: health.status.toLowerCase() === "ok" || health.status.toLowerCase() === "healthy",
        network: raw.result?.node_info?.network ?? raw.node_info?.network ?? this.config.network,
        version: raw.result?.node_info?.version ?? raw.node_info?.version,
        mode: "live",
      };
    } catch {
      return { reachable: false, network: this.config.network, mode: "degraded" };
    }
  }

  async getValidators(): Promise<Validator[]> {
    try {
      const response = await this.client.getValidators();
      return response.validators.map((validator: ValidatorInfo) => ({
        id: validator.pub_key_hex || validator.peer_id,
        endpoint: validator.rpc_addr || validator.host,
        online: true,
      }));
    } catch {
      return [];
    }
  }

  async createVault(input: { mnemonic: string }): Promise<VaultSummary> {
    const rpc = new BitcoinCoreRpcClient({
      url: this.config.bitcoinRpcUrl,
      username: this.config.bitcoinRpcUsername,
      password: this.config.bitcoinRpcPassword,
    });
    const aggregator = WalletAggregator.fromMnemonic(input.mnemonic, { network: this.config.network, rpc });
    // TAURUS deposits require a SegWit wallet so the funding transaction is non-malleable.
    // Vault Core 0.3.3 resolves its own 0.4.3 wallet type; the runtime API is
    // compatible with the root 0.4.4 package, so keep this boundary explicit.
    const userWallet: any = aggregator.addAccount({ addressType: "p2wpkh" });
    const keystore = Keystore.fromMnemonic(input.mnemonic, "", getNetwork(this.config.network), "p2wpkh", 0);
    const userSigner = keystore.signerFor(false, 0);
    // Derive the quorum from the live daemon rather than a hard-coded set. The
    // `validators` fetch is chain-bound: the daemon must advertise a chain id
    // carrying this network as a token, or the fetch fails, so a vault can never
    // be derived from a foreign-network quorum. Passing `nodePubkeys` as well
    // would bypass that guard (and the SDK rejects both together anyway).
    const validatorResponse = await this.client.getValidators();
    const nodePubkeyCount = validatorResponse.validators.filter((validator) => validator.pub_key_hex).length;
    if (nodePubkeyCount === 0) throw new Error("Daemon returned an empty validator set");
    const vault = await createTaurusVault({
      network: this.config.network,
      userWallet,
      threshold: Math.min(5, nodePubkeyCount),
      validators: {
        endpoint: `${this.config.daemonRpcUrl}/tachi_validators`,
        expectedChainId: this.config.network,
        nodeInfoBaseUrl: this.config.daemonRpcUrl,
        timeoutMs: this.config.timeoutMs,
        allowInsecureHttp: this.config.bitcoinRpcUrl.startsWith("http://") && isLoopback(this.config.daemonRpcUrl),
      },
    });
    const id = vault.p2tr.address;
    this.vaults.set(id, vault);
    this.depositContexts.set(id, { wallet: userWallet, rpc });
    this.signers.set(id, userSigner);
    return {
      id,
      address: vault.p2tr.address,
      cooperativeLeaf: {
        scriptHex: vault.p2tr.cooperativeLeaf.script.toString("hex"),
        leafHashHex: vault.p2tr.cooperativeLeafHash.toString("hex"),
        validatorCount: vault.nodeKeys.length,
      },
      exitLeaf: {
        scriptHex: vault.p2tr.exitLeaf.script.toString("hex"),
        leafHashHex: vault.p2tr.exitLeafHash.toString("hex"),
      },
      csvDelay: vault.p2tr.exitLeaf.csvBlocks,
    };
  }

  /**
   * The amount that actually lands for a requested deposit from this wallet.
   * A faucet pays a fixed amount, so the requested deposit can easily exceed
   * what the wallet holds. Depositing the whole spendable balance is the useful
   * interpretation here: the caller asked for "as much as we have", and failing
   * with a confusing "insufficient funds" against a wallet that plainly has
   * funds helps nobody.
   *
   * The fee has to come out of that balance, not on top of it. Worse, the SDK's
   * coin selection will not build a change output below its 1000-sat dust floor
   * — it only accepts a change-less spend when the inputs happen to cover amount
   * + the smaller no-change fee exactly. So the amount that actually lands has
   * to leave room for the fee *and* a spendable change output, or the selection
   * fails even though the balance looks sufficient.
   */
  private effectiveDepositAmount(wallet: { balance?: { confirmed?: bigint } }, amountSats: bigint): bigint {
    const spendable = wallet.balance?.confirmed ?? 0n;
    const estimatedFeeSats = BigInt(Math.ceil((10.5 + 68 + 31 + 31) * this.config.depositFeeRateSatVb));
    return amountSats > spendable ? spendable - estimatedFeeSats - SAFE_DUST_THRESHOLD_SATS : amountSats;
  }

  async depositToVault(vaultId: string, amountSats: bigint, options?: { allowRedeposit?: boolean }) {
    const vault = this.vaults.get(vaultId);
    const context = this.depositContexts.get(vaultId);
    if (!vault || !context) throw new Error("Unknown vault; create it before depositing");
    // The public signet daemon holds a global `scantxoutset` lock, so any other
    // user's in-flight scan makes this fail with "Scan already in progress"
    // (rpc -8). The wallet's own sync retries that a few times, which is not
    // enough on a shared public endpoint — retry here too, with backoff, so a
    // neighbour's scan does not fail our deposit.
    await this.withScanLockRetry(() => context.wallet.sync());

    const effectiveAmount = this.effectiveDepositAmount(context.wallet, amountSats);

    // The SDK's own one-deposit-per-vault guard runs a `scantxoutset` too,
    // and it has no retry of its own — the same neighbour's scan that the
    // wallet sync above survives kills the deposit outright (twice on this
    // run: 18:26 and 18:31 UTC). Retry the whole SDK call on the lock error
    // only: the guard precedes any broadcast, so a retried call cannot
    // double-deposit, and every other error is rethrown unchanged.
    const result = await this.withScanLockRetry(() =>
      depositTaurusVault({
        vault,
        userWallet: context.wallet,
        rpc: context.rpc,
        amountSats: effectiveAmount,
        feeRateSatVb: this.config.depositFeeRateSatVb,
        maxFeeRateSatVb: 10,
        // The SDK guards one deposit per vault; a caller that has already funded
        // a vault and wants a second deposit must opt in explicitly. The fund
        // flow creates a fresh vault per run and never sets this.
        ...(options?.allowRedeposit ? { allowRedeposit: true } : {}),
      }),
    );
    return { txid: result.txid, amountSats: result.amountSats };
  }

  /**
   * Pays from one vault's funding wallet into another vault's P2TR. The SDK's
   * `depositToVault` takes the destination vault and the funding wallet as
   * separate arguments and never checks that the wallet owns the vault — a
   * deposit is a plain L1 transaction from any P2WPKH wallet to a vault
   * address — so this is a supported call shape, not a bypass. The destination
   * is a receiving vault, so the one-deposit guard is bypassed: a merchant
   * vault takes many deposits over its life, and the caller (the pay-to-vault
   * flow) tracks which deposit txids have already been settled.
   */
  async depositFromVaultToVault(sourceVaultId: string, targetVaultId: string, amountSats: bigint) {
    const target = this.vaults.get(targetVaultId);
    const source = this.depositContexts.get(sourceVaultId);
    if (!target) throw new Error("Unknown vault (target); create it before paying into it");
    if (!source) throw new Error("Unknown vault (source); create it before paying from it");
    await this.withScanLockRetry(() => source.wallet.sync());
    const effectiveAmount = this.effectiveDepositAmount(source.wallet, amountSats);
    const result = await this.withScanLockRetry(() =>
      depositTaurusVault({
        vault: target,
        userWallet: source.wallet,
        rpc: source.rpc,
        amountSats: effectiveAmount,
        feeRateSatVb: this.config.depositFeeRateSatVb,
        maxFeeRateSatVb: 10,
        allowRedeposit: true,
      }),
    );
    return { txid: result.txid, amountSats: result.amountSats };
  }

  getFundingAddress(vaultId: string): string {
    const context = this.depositContexts.get(vaultId);
    if (!context) throw new Error("Unknown vault; create it before reading the funding address");
    return context.wallet.receiveAddress;
  }

  getVaultXOnlyKey(vaultId: string): string {
    const vault = this.vaults.get(vaultId);
    if (!vault) throw new Error("Unknown vault; create it before reading the vault key");
    return vault.userKey.xOnly.toString("hex");
  }

  async getFundingWalletBalance(vaultId: string): Promise<bigint> {
    const context = this.depositContexts.get(vaultId);
    if (!context) throw new Error("Unknown vault; create it before reading the funding wallet balance");
    await this.withScanLockRetry(() => context.wallet.sync());
    return BigInt(context.wallet.balance?.confirmed ?? 0n);
  }

  /**
   * Runs `operation`, retrying only the "scan already in progress" failure the
   * public daemon raises while another caller's `scantxoutset` holds the global
   * lock. Every other error is rethrown unchanged: a wrong signature or an
   * empty wallet must not be retried into looking like a lock problem.
   *
   * The budget is deliberately generous. The public signet daemon is shared, and
   * a live run showed the lock being held more or less continuously by other
   * callers — 8 attempts with a 30s ceiling (~4 minutes of waiting) cleared it,
   * and a tighter budget failed a deposit that was otherwise ready to go.
   */
  private async withScanLockRetry<T>(
    operation: () => Promise<T>,
    attempts = 20,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/scan already in progress/i.test(message)) throw error;
        lastError = error;
        // 2s, 4s, 8s … capped at 30s; a full scan of signet takes about a minute.
        await sleep(Math.min(2_000 * 2 ** attempt, 30_000));
      }
    }
    throw lastError;
  }

  /**
   * Scans the vault's P2TR address for confirmed unspent outputs. Shared by
   * `findConfirmedVaultDeposit` (one deposit, first match) and the pay-to-vault
   * flow (every deposit, so a new payment can be told from one already
   * settled). The scan goes through the daemon's Bitcoin RPC with the same
   * scan-lock retry as the wallet sync; the Tachi-proxied RPC is the fallback.
   */
  private async scanVaultUnspents(vaultId: string): Promise<Array<{ txid: string; vout: number; amount: number; confirmations?: number }>> {
    const vault = this.vaults.get(vaultId);
    if (!vault) throw new Error("Unknown vault; create it before querying deposits");
    return this.scanAddressUnspents(vault.p2tr.address);
  }

  private async scanAddressUnspents(address: string): Promise<Array<{ txid: string; vout: number; amount: number; confirmations?: number }>> {
    try {
      return await this.withScanLockRetry(async () => {
        const root = new BitcoinCoreRpcClient({
          url: this.config.bitcoinRpcUrl,
          username: this.config.bitcoinRpcUsername,
          password: this.config.bitcoinRpcPassword,
        });
        const scan = await root.call<{
          success: boolean;
          unspents: Array<{ txid: string; vout: number; amount: number; confirmations?: number }>;
        }>("scantxoutset", ["start", [{ desc: `addr(${address})` }]]);
        return scan.unspents ?? [];
      });
    } catch (localError) {
      // Fallback to Tachi daemon's proxied Bitcoin RPC
      try {
        const scan = await this.client.bitcoinRPC<{
          success: boolean;
          unspents: Array<{ txid: string; vout: number; amount: number; confirmations?: number }>;
        }>({
          method: "scantxoutset",
          params: ["start", [{ desc: `addr(${address})` }]],
        });
        if (scan.error) {
          throw new Error(scan.error.message || JSON.stringify(scan.error));
        }
        return scan.result?.unspents ?? [];
      } catch (proxyError) {
        throw new Error(
          `Bitcoin RPC scan failed both locally (${localError instanceof Error ? localError.message : String(localError)}) and via Tachi proxy (${proxyError instanceof Error ? proxyError.message : String(proxyError)})`,
          { cause: localError },
        );
      }
    }
  }

  async listConfirmedDepositsAtAddress(address: string) {
    if (!/^(tb1p|bcrt1p)[a-z0-9]{20,90}$/i.test(address.trim())) throw new Error("Not a signet/regtest vault address (tb1p…/bcrt1p…)");
    const unspents = await this.scanAddressUnspents(address.trim());
    return unspents.map((utxo) => ({ txid: utxo.txid, vout: utxo.vout, amountSats: BigInt(Math.round(utxo.amount * 100_000_000)) }));
  }

  async listConfirmedVaultDeposits(vaultId: string) {
    const unspents = await this.scanVaultUnspents(vaultId);
    // The vout rides along: a transfer's PSBT input needs the exact L1
    // outpoint that minted the VTXO it spends, and the scan is the only
    // place that outpoint is known without a second RPC round-trip.
    return unspents.map((utxo) => ({ txid: utxo.txid, vout: utxo.vout, amountSats: BigInt(Math.round(utxo.amount * 100_000_000)) }));
  }

  async listUnspentVtxos(vaultId: string) {
    const vault = this.vaults.get(vaultId);
    if (!vault) throw new Error("Unknown vault; create it before querying VTXOs");
    return this.listOwnerVtxos(vault.userKey.xOnly.toString("hex"));
  }

  async listOwnerVtxos(xOnlyHex: string) {
    if (!/^[0-9a-f]{64}$/i.test(xOnlyHex)) throw new Error("Not an x-only public key (64 hex chars)");
    const existing = await this.client.getAddressVtxos(xOnlyHex.toLowerCase(), true);
    return this.parseUnspentVtxos(existing.vtxos);
  }

  async getAccountNonce(xOnlyHex: string) {
    if (!/^[0-9a-f]{64}$/i.test(xOnlyHex)) throw new Error("Not an x-only public key (64 hex chars)");
    return getAccountNonce(Buffer.from(xOnlyHex, "hex"), {
      baseUrl: this.config.daemonRpcUrl,
      requestTimeoutMs: this.config.timeoutMs,
    });
  }

  /**
   * Shared shape for the two VTXO listings: the daemon's JSON carries the
   * value as `amount`; the SDK's typed record calls it `amountSats`. Read
   * either, so a daemon that renames the field does not silently zero every
   * VTXO. An entry with no readable amount is skipped rather than failing
   * the whole listing for one malformed row.
   */
  private parseUnspentVtxos(vtxos: Array<unknown>): Array<{ id: string; amountSats: bigint }> {
    const parsed: Array<{ id: string; amountSats: bigint }> = [];
    for (const item of vtxos) {
      const raw = item as unknown as Record<string, unknown>;
      if (raw.spent) continue;
      const amount = raw.amount ?? raw.amountSats;
      const sats = typeof amount === "bigint" ? amount : Math.round(Number(amount));
      if (!Number.isFinite(Number(sats))) continue;
      parsed.push({ id: String(raw.id), amountSats: BigInt(sats) });
    }
    return parsed;
  }

  async listVaultKeyVtxos(vaultId: string) {
    const vault = this.vaults.get(vaultId);
    if (!vault) throw new Error("Unknown vault; create it before querying VTXOs");
    const existing = await this.client.getAddressVtxos(vault.p2tr.address, true);
    return this.parseUnspentVtxos(existing.vtxos);
  }

  async transferToMerchantVault(input: {
    vaultId: string;
    merchantXOnlyHex: string;
    amountSats: bigint;
    fundingTxid: string;
    fundingVout: number;
    vtxoId: string;
    onBroadcast?: (broadcast: TransferBroadcast) => void;
  }): Promise<{
    transferHash: string;
    merchantVtxoId: string;
    changeVtxoId: string | null;
    changeVout: number | null;
    epoch: number;
    feeSats: bigint;
    inputVtxoId: string;
  }> {
    const result = await this.transferToXOnlyKey({
      vaultId: input.vaultId,
      recipientXOnlyHex: input.merchantXOnlyHex,
      amountSats: input.amountSats,
      fundingTxid: input.fundingTxid,
      fundingVout: input.fundingVout,
      vtxoId: input.vtxoId,
      onBroadcast: input.onBroadcast,
    });
    return {
      transferHash: result.transferHash,
      merchantVtxoId: result.recipientVtxoId,
      changeVtxoId: result.changeVtxoId,
      changeVout: result.changeVout,
      epoch: result.epoch,
      feeSats: result.feeSats,
      inputVtxoId: result.inputVtxoId,
    };
  }

  async estimateTransferFeeSats(): Promise<bigint> {
    const estimate = await this.client.getFeeEstimate();
    const feeSats = BigInt(Math.max(estimate.recommended_fee_sat, estimate.min_fee_sat));
    const maxFeeSats = BigInt(process.env.TACHI_MAX_FEE_SATS ?? "1000");
    if (feeSats <= 0n) throw new Error(`Daemon fee estimate is not positive (${feeSats} sats); refusing to build a transfer`);
    if (feeSats > maxFeeSats) {
      throw new Error(`Daemon recommended fee ${feeSats} sats exceeds TACHI_MAX_FEE_SATS=${maxFeeSats}`);
    }
    return feeSats;
  }

  async transferToXOnlyKey(input: {
    vaultId: string;
    recipientXOnlyHex: string;
    amountSats: bigint;
    feeSats?: bigint;
    fundingTxid?: string;
    fundingVout?: number;
    vtxoId?: string;
    inputs?: Array<{ fundingTxid: string; fundingVout: number; vtxoId: string }>;
    onBroadcast?: (broadcast: TransferBroadcast) => void;
  }): Promise<{
    transferHash: string;
    recipientVtxoId: string;
    changeVtxoId: string | null;
    changeVout: number | null;
    epoch: number;
    feeSats: bigint;
    inputVtxoId: string;
    inputVtxoIds: string[];
  }> {
    const { vaultId, recipientXOnlyHex, amountSats } = input;
    const spendInputs = input.inputs && input.inputs.length > 0
      ? input.inputs
      : input.fundingTxid && input.vtxoId && input.fundingVout != null
        ? [{ fundingTxid: input.fundingTxid, fundingVout: input.fundingVout, vtxoId: input.vtxoId }]
        : [];
    if (spendInputs.length === 0) throw new Error("Transfer needs at least one input VTXO");
    if (new Set(spendInputs.map((entry) => entry.vtxoId.toLowerCase())).size !== spendInputs.length) {
      throw new Error("Transfer inputs contain a duplicate VTXO");
    }
    const vault = this.vaults.get(vaultId);
    const signer = this.signers.get(vaultId);
    if (!vault || !signer) throw new Error("Unknown vault; create it before transferring");
    if (amountSats <= 0n) throw new Error("Transfer amount must be a positive number of satoshis");
    if (!/^[0-9a-f]{64}$/i.test(recipientXOnlyHex)) {
      throw new Error(`Recipient key ${recipientXOnlyHex.slice(0, 16)}… is not an x-only public key (64 hex chars)`);
    }
    // The payment output pays the recipient's x-only key, never a vault
    // P2TR address: the address derived from the key has the key itself as
    // its Taproot output key, so the minted VTXO is owned by the key and
    // spendable by its holder. A vault P2TR address would mint a VTXO
    // owned by the address's output key — a key nobody holds — which is
    // stranded and unrecoverable. Refuse that shape outright.
    const senderXOnlyHex = vault.userKey.xOnly.toString("hex");
    const recipientAddress = xOnlyKeyToP2trAddress(recipientXOnlyHex, this.config.network);
    if (recipientAddress === vault.p2tr.address) {
      throw new Error(
        `Refusing to pay a vault P2TR address (${recipientAddress}): a transfer output paid to a vault address mints a VTXO ` +
          `owned by the address's Taproot output key, which nobody holds. Pay the recipient's x-only public key instead.`,
      );
    }
    const senderChangeAddress = xOnlyKeyToP2trAddress(senderXOnlyHex, this.config.network);
    for (const entry of spendInputs) {
      if (!/^[0-9a-f]{64}$/i.test(entry.fundingTxid)) throw new Error(`Not a funding txid: ${entry.fundingTxid}`);
      if (!Number.isInteger(entry.fundingVout) || entry.fundingVout < 0) throw new Error(`Funding vout must be a non-negative integer, got ${entry.fundingVout}`);
      if (!/^[0-9a-f]{64}$/i.test(entry.vtxoId)) throw new Error(`Not a VTXO id: ${entry.vtxoId}`);
    }

    // The fee comes from the daemon's own estimate, capped — never a
    // hard-coded number. The experiment paid 1,000 sats because it was
    // hand-typed; the product asks the daemon and refuses when the daemon
    // wants more than the cap allows. A caller that already fetched the
    // estimate for coin selection locks that same fee in here, so the
    // dust arithmetic selection used is the arithmetic enforced below.
    const maxFeeSats = BigInt(process.env.TACHI_MAX_FEE_SATS ?? "1000");
    const feeSats = input.feeSats ?? (await this.estimateTransferFeeSats());
    if (feeSats <= 0n) throw new Error(`Daemon fee estimate is not positive (${feeSats} sats); refusing to build a transfer`);
    if (feeSats > maxFeeSats) {
      throw new Error(`Daemon recommended fee ${feeSats} sats exceeds TACHI_MAX_FEE_SATS=${maxFeeSats}`);
    }

    // Every input must be a VTXO owned by the vault's user key: verify on
    // the ledger rather than trusting the caller's record. A vault-address
    // VTXO is refused here — spending it with the user key is exactly the
    // daemon's code-6 rejection, and trying would burn a nonce.
    const listed = await this.client.getAddressVtxos(senderXOnlyHex, true);
    const verifiedInputs: Array<{ fundingTxid: string; fundingVout: number; vtxoId: string; amountSats: bigint }> = [];
    for (const entry of spendInputs) {
      const inputVtxo = await getVtxo(entry.vtxoId, { baseUrl: this.config.daemonRpcUrl, timeoutMs: this.config.timeoutMs });
      if (inputVtxo.spent) throw new Error(`VTXO ${entry.vtxoId.slice(0, 8)}… is already spent`);
      if (String(inputVtxo.owner).toLowerCase() !== senderXOnlyHex.toLowerCase()) {
        throw new Error(
          `VTXO ${entry.vtxoId.slice(0, 8)}… is not owned by this vault's user key, so it cannot be spent here. ` +
            `Top the vault up with a fresh deposit for a spendable VTXO.`,
        );
      }
      // A VTXO locked for the vault cannot be transferred either (the daemon
      // answers code 13). getVtxo carries no lock flag, so read it from the
      // user-key listing, which does.
      const listedInput = listed.vtxos.find((v) => v.id.toLowerCase() === entry.vtxoId.toLowerCase());
      if (listedInput?.locked) throw new Error(`VTXO ${entry.vtxoId.slice(0, 8)}… is locked for the vault and cannot be transferred`);
      verifiedInputs.push({ ...entry, amountSats: BigInt(inputVtxo.amountSats) });
    }
    const inputAmountSats = verifiedInputs.reduce((sum, entry) => sum + entry.amountSats, 0n);
    if (inputAmountSats < amountSats + feeSats) {
      const shortfall = amountSats + feeSats - inputAmountSats;
      throw new Error(
        `Not enough spendable balance: this needs ${amountSats + feeSats} sats including the ${feeSats}-sat network fee, ` +
          `and the selected balance holds ${inputAmountSats} sats — ${shortfall} sats short. ` +
          `Receive another payment or top the vault up, then try again.`,
      );
    }
    const changeSats = inputAmountSats - amountSats - feeSats;
    if (changeSats > 0n && changeSats < SAFE_DUST_THRESHOLD_SATS) {
      throw new Error(
        `That amount would leave ${changeSats} sats of change, below the ${SAFE_DUST_THRESHOLD_SATS}-sat minimum. ` +
          `Choose a slightly different amount.`,
      );
    }

    // Snapshot the VTXOs already sitting at both vault addresses, so the two
    // Snapshot the VTXOs already owned by the recipient key and the sender
    // key, so the two new VTXOs this transfer mints can be attributed
    // afterwards instead of guessed: the recipient's payment and the
    // sender's change.
    const priorRecipientIds = new Set(
      (await this.client.getAddressVtxos(recipientXOnlyHex, true)).vtxos
        .filter((v) => !v.spent)
        .map((v) => v.id),
    );
    const priorSenderIds = new Set(
      (await this.client.getAddressVtxos(senderXOnlyHex, true)).vtxos
        .filter((v) => !v.spent)
        .map((v) => v.id),
    );

    const psbtInputs = verifiedInputs.map((entry) => ({
      txid: entry.fundingTxid,
      vout: entry.fundingVout,
      valueSats: entry.amountSats,
      scriptPubKey: Buffer.from(vault.p2tr.output).toString("hex"),
      vtxoId: Buffer.from(entry.vtxoId, "hex"),
    }));
    const psbtOutputs: Array<{ address: string; valueSats: bigint }> = [
      { address: recipientAddress, valueSats: amountSats },
    ];
    if (changeSats > 0n) psbtOutputs.push({ address: senderChangeAddress, valueSats: changeSats });

    const built = buildVtxoPsbt({ vault, inputs: psbtInputs, outputs: psbtOutputs, feeSats });
    const verifyOpts = { maxFeeSats: feeSats * 2n };
    verifyVtxoPsbt(built.psbt, vault, verifyOpts);
    await signVtxoPsbtAsUser(built.psbt, signer, vault, verifyOpts);
    verifyVtxoPsbt(built.psbt, vault, verifyOpts);

    // The account nonce is what makes the transfer replay-protected. Reading
    // it wrong is not a recoverable detail, so a failed read stops the build.
    const nonce = await getAccountNonce(vault.userKey.xOnly, {
      baseUrl: this.config.daemonRpcUrl,
      requestTimeoutMs: this.config.timeoutMs,
    });

    const draft = buildTachiTxTransfer({
      vault,
      inputs: psbtInputs,
      outputs: psbtOutputs,
      feeSats,
      nonce,
      psbt: built.psbt,
    });
    const signed = await signTachiTx(draft, signer);

    // Ask the daemon to read the envelope back before it is worth anything
    // (the vendor-recommended pre-broadcast check, /tachi_txDecode).
    // /tachi_txValidate is deliberately NOT used: current daemons reject
    // transactions they themselves committed.
    const decoded = await decodeTachiTxOnDaemon(signed, {
      baseUrl: this.config.daemonRpcUrl,
      requestTimeoutMs: this.config.timeoutMs,
    });
    if (decoded.nonce !== nonce) throw new Error(`Daemon read nonce ${decoded.nonce}, expected ${nonce}; the envelope did not survive encoding intact`);
    if (decoded.feeSats !== feeSats) throw new Error(`Daemon read a fee of ${decoded.feeSats} sats, expected ${feeSats}`);
    if (decoded.vin.length !== psbtInputs.length) throw new Error(`Daemon read ${decoded.vin.length} input(s), expected ${psbtInputs.length}`);
    if (decoded.vout.length !== psbtOutputs.length) throw new Error(`Daemon read ${decoded.vout.length} output(s), expected ${psbtOutputs.length}`);
    const decodedInputSats = decoded.vin.reduce((sum, entry) => sum + entry.valueSats, 0n);
    if (decodedInputSats < amountSats + feeSats) {
      throw new Error("The decoded inputs do not cover the amount plus fee");
    }

    // Hash the signed bytes before broadcast so a dropped connection still
    // leaves a hash that can be reconciled without sending again.
    const transferHash = tachiTransferHashFromBytes(encodeTachiTx(signed));
    const accepted: TransferBroadcast = {
      transferHash,
      recipientXOnlyHex,
      senderXOnlyHex,
      amountSats: amountSats.toString(),
      changeSats: changeSats.toString(),
      feeSats: feeSats.toString(),
      inputVtxoIds: verifiedInputs.map((entry) => entry.vtxoId),
      priorRecipientIds: [...priorRecipientIds],
      priorSenderIds: [...priorSenderIds],
      broadcastAt: new Date().toISOString(),
      accountNonce: nonce.toString(),
    };
    input.onBroadcast?.(accepted);
    try {
      await broadcastTachiTx(signed, {
        url: `${this.config.daemonRpcUrl}/tachi_txBroadcastSync`,
        timeoutMs: this.config.timeoutMs,
        treatDuplicateAsAccepted: true,
      });
    } catch (error) {
      const rejection = daemonRejectionFromError(error);
      if (rejection) {
        throw new TransferRejectedError(
          `Transfer ${transferHash} was rejected (code ${rejection.code}: ${rejection.log}).`,
        );
      }
      throw error;
    }
    return this.finishTransfer(accepted);
  }

  async finishTransfer(broadcast: TransferBroadcast) {
    const { transferHash, recipientXOnlyHex, senderXOnlyHex } = broadcast;
    const amountSats = BigInt(broadcast.amountSats);
    const changeSats = BigInt(broadcast.changeSats);
    const feeSats = BigInt(broadcast.feeSats);
    const priorRecipientIds = new Set(broadcast.priorRecipientIds);
    const priorSenderIds = new Set(broadcast.priorSenderIds);
    let committed;
    try {
      committed = await waitForTachiTxCommit(transferHash, {
        baseUrl: this.config.daemonRpcUrl,
        requestTimeoutMs: this.config.timeoutMs,
        overallTimeoutMs: 90_000,
        pollIntervalMs: 1_000,
      });
    } catch (error) {
      // SDK 0.3.5 throws on both a daemon rejection and a timeout. Only a
      // rejection is final; a timeout stays pending for the same hash.
      const rejection = daemonRejectionFromError(error);
      if (rejection) {
        throw new TransferRejectedError(
          `Transfer ${transferHash} was rejected (code ${rejection.code}: ${rejection.log}).`,
        );
      }
      throw error;
    }
    if (committed.code !== 0) {
      throw new TransferRejectedError(
        `Transfer ${transferHash} was rejected (state ${committed.state}, code ${committed.code}: ${committed.log}).`,
      );
    }
    if (!committed.committed) {
      throw new Error(
        `Transfer ${transferHash} did not commit yet (state ${committed.state}, code ${committed.code}: ${committed.log}). ` +
          `Check the ledger before retrying — the nonce may already be spent.`,
      );
    }

    // Attribute the two new VTXOs from the ledger (poll briefly: the
    // daemon's address index can lag the commit by a few seconds). A
    // transfer that committed but cannot be attributed is reported as a
    // failure, not a success with a guessed VTXO id.
    const findNewVtxo = async (address: string, prior: Set<string>, amount: bigint): Promise<string> => {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const current = await this.client.getAddressVtxos(address, true);
        // The client's VTXO records carry the value as `amount`; read the
        // SDK's `amountSats` spelling too, so a renamed field does not
        // silently miss the new VTXO.
        const match = current.vtxos.find((v) => {
          if (v.spent || prior.has(v.id)) return false;
          const raw = v as unknown as Record<string, unknown>;
          const value = raw.amount ?? raw.amountSats;
          const sats = typeof value === "bigint" ? value : Math.round(Number(value));
          return Number.isFinite(Number(sats)) && BigInt(sats) === amount;
        });
        if (match) return match.id;
        if (Date.now() >= deadline) {
          throw new Error(
            `Transfer ${transferHash} committed (epoch ${committed.epoch}) but no new ${amount}-sat VTXO appeared at ${address} within 30s; ` +
              `the payment settled on-ledger but its VTXO id could not be attributed. Verify on the Tachi Explorer before retrying.`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
    };
    const recipientVtxoId = await findNewVtxo(recipientXOnlyHex, priorRecipientIds, amountSats);
    const changeVtxoId = changeSats > 0n ? await findNewVtxo(senderXOnlyHex, priorSenderIds, changeSats) : null;
    // The outputs were built [recipient, change], so the change is output
    // index 1 when it exists. The caller records the change VTXO as the
    // next payment's input with (transfer hash, 1) as its outpoint — the
    // same reference the VTXO id itself is derived from.
    const changeVout = changeSats > 0n ? 1 : null;

    return {
      transferHash,
      recipientVtxoId,
      changeVtxoId,
      changeVout,
      epoch: committed.epoch,
      feeSats,
      inputVtxoId: broadcast.inputVtxoIds[0],
      inputVtxoIds: broadcast.inputVtxoIds,
    };
  }

  async findConfirmedVaultDeposit(vaultId: string, minimumSats: bigint) {
    const deposits = await this.listConfirmedVaultDeposits(vaultId);
    const match = deposits.find((utxo) => utxo.amountSats >= minimumSats);
    return match ? { txid: match.txid, amountSats: match.amountSats } : null;
  }

  async registerDeposit(vaultId: string, amountSats: bigint) {
    const vault = this.vaults.get(vaultId);
    const signer = this.signers.get(vaultId);
    if (!vault || !signer) throw new Error("Unknown vault; create it before registering a deposit");
    const existing = await this.client.getAddressVtxos(vault.userKey.xOnly.toString("hex"), true);
    const matching = existing.vtxos.find((item) => !item.spent && BigInt(item.amount) === amountSats);
    if (matching) {
      return {
        broadcastHash: "",
        vtxoId: matching.id,
        vtxo: await getVtxo(matching.id, { baseUrl: this.config.daemonRpcUrl, timeoutMs: this.config.timeoutMs }),
        feeSats: 0n,
      };
    }
    const nonce = await getAccountNonce(vault.userKey.xOnly, {
      baseUrl: this.config.daemonRpcUrl,
      requestTimeoutMs: this.config.timeoutMs,
    });
    const estimate = await this.client.getFeeEstimate();
    const feeSats = BigInt(Math.max(estimate.recommended_fee_sat, estimate.min_fee_sat));
    const maxFeeSats = BigInt(process.env.TACHI_MAX_FEE_SATS ?? "1000");
    if (feeSats > maxFeeSats) {
      throw new Error(`Daemon recommended fee ${feeSats} sats exceeds TACHI_MAX_FEE_SATS=${maxFeeSats}`);
    }
    const draft = buildTachiTxDeposit({
      userXOnly: vault.userKey.xOnly,
      amountSats,
      nonce,
      feeSats,
    });
    const signed = await signTachiTx(draft, signer);
    const broadcast = await broadcastTachiTx(signed, {
      url: `${this.config.daemonRpcUrl}/tachi_txBroadcastSync`,
      timeoutMs: this.config.timeoutMs,
      treatDuplicateAsAccepted: true,
    });
    const vtxoId = vtxoIdFromDeposit(signed);
    await waitForVtxoCommit(vtxoId, {
      baseUrl: this.config.daemonRpcUrl,
      requestTimeoutMs: this.config.timeoutMs,
      overallTimeoutMs: 90_000,
      pollIntervalMs: 1_000,
    });
    const vtxo = await getVtxo(vtxoId, {
      baseUrl: this.config.daemonRpcUrl,
      timeoutMs: this.config.timeoutMs,
    });
    return { broadcastHash: broadcast.tendermintTxHash, vtxoId: vtxoId.toString("hex"), vtxo, feeSats };
  }

  async buildAndSignUserTransfer(vaultId: string, vtxoId: string, fundingTxid: string) {
    const vault = this.vaults.get(vaultId);
    const signer = this.signers.get(vaultId);
    if (!vault || !signer) throw new Error("Unknown vault; create it before building a transfer");
    const vtxo = await getVtxo(vtxoId, { baseUrl: this.config.daemonRpcUrl, timeoutMs: this.config.timeoutMs });
    if (vtxo.spent) throw new Error("VTXO is already spent");
    const root = new BitcoinCoreRpcClient({
      url: this.config.bitcoinRpcUrl,
      username: this.config.bitcoinRpcUsername,
      password: this.config.bitcoinRpcPassword,
    });
    const raw = await root.call<any>("getrawtransaction", [fundingTxid, true]);
    const scriptHex = vault.p2tr.output.toString("hex");
    const output = raw.vout.find((item: any) => item.scriptPubKey?.hex === scriptHex);
    if (!output) throw new Error("Vault funding output was not found in the deposit transaction");
    const fundingValueSats = BigInt(Math.round(Number(output.value) * 100_000_000));
    if (fundingValueSats < vtxo.amountSats) {
      throw new Error(`Funding output ${fundingValueSats} sats is below VTXO amount ${vtxo.amountSats} sats`);
    }
    const feeSats = BigInt(process.env.TACHI_TRANSFER_FEE_SATS ?? "500");
    const maxFeeSats = BigInt(process.env.TACHI_MAX_FEE_SATS ?? "1000");
    if (feeSats <= 0n || feeSats > maxFeeSats || feeSats >= fundingValueSats) {
      throw new Error(`Invalid transfer fee ${feeSats}; max is ${maxFeeSats} and it must be below the VTXO amount`);
    }
    const built = buildVtxoPsbt({
      vault,
      inputs: [{
        txid: fundingTxid,
        vout: output.n,
        valueSats: fundingValueSats,
        scriptPubKey: scriptHex,
        vtxoId: Buffer.from(vtxoId, "hex"),
      }],
      outputs: [{ address: vault.p2tr.address, valueSats: fundingValueSats - feeSats }],
      feeSats,
    });
    const options = { maxFeeSats, maxFeeRateSatVb: 10 };
    verifyVtxoPsbt(built.psbt, vault, options);
    await signVtxoPsbtAsUser(built.psbt, signer, vault, options);
    verifyVtxoPsbt(built.psbt, vault, options);
    const signed = built.psbt.data.inputs.every((input) =>
      (input.tapScriptSig ?? []).some((sig) => Buffer.from(sig.leafHash).equals(vault.p2tr.cooperativeLeafHash))
    );
    if (!signed) throw new Error("User signer did not attach a cooperative-leaf tapScriptSig");
    return { signed: true, feeSats };
  }

  async buildAndSignUnilateralExit(vaultId: string, fundingTxid: string) {
    const vault = this.vaults.get(vaultId);
    const signer = this.signers.get(vaultId);
    const context = this.depositContexts.get(vaultId);
    if (!vault || !signer || !context) throw new Error("Unknown vault; create it before preparing an exit");
    const root = new BitcoinCoreRpcClient({
      url: this.config.bitcoinRpcUrl,
      username: this.config.bitcoinRpcUsername,
      password: this.config.bitcoinRpcPassword,
    });
    const raw = await root.call<any>("getrawtransaction", [fundingTxid, true]);
    const scriptHex = vault.p2tr.output.toString("hex");
    const output = raw.vout.find((item: any) => item.scriptPubKey?.hex === scriptHex);
    if (!output) throw new Error("Vault funding output was not found in the deposit transaction");
    const fundingValueSats = BigInt(Math.round(Number(output.value) * 100_000_000));
    const feeSats = BigInt(process.env.TACHI_EXIT_FEE_SATS ?? "300");
    const maxFeeSats = BigInt(process.env.TACHI_MAX_FEE_SATS ?? "1000");
    if (feeSats <= 0n || feeSats > maxFeeSats || feeSats >= fundingValueSats) {
      throw new Error(`Invalid unilateral-exit fee ${feeSats}; max is ${maxFeeSats}`);
    }
    const built = buildUnilateralExitPsbt({
      vault,
      funding: {
        txid: fundingTxid,
        vout: output.n,
        valueSats: fundingValueSats,
        scriptPubKey: scriptHex,
      },
      outputs: [{
        address: context.wallet.receiveAddress,
        valueSats: fundingValueSats - feeSats,
      }],
      feeSats,
    });
    const options = {
      maxFeeSats,
      maxFeeRateSatVb: 10,
      expectedUserKey: vault.userKey.xOnly,
      minCsvBlocks: vault.p2tr.exitLeaf.csvBlocks,
    };
    verifyUnilateralExitPsbt(built.psbt, vault, options);
    await signUnilateralExitPsbtAsUser(built.psbt, signer, vault, options);
    verifyUnilateralExitPsbt(built.psbt, vault, options);
    const signed = built.psbt.data.inputs.some((input) =>
      (input.tapScriptSig ?? []).some((sig) => Buffer.from(sig.leafHash).equals(vault.p2tr.exitLeafHash))
    );
    if (!signed) throw new Error("User signer did not attach the unilateral-exit tapScriptSig");
    const rawTxHex = finalizeUnilateralExitPsbt(built.psbt, vault, options);
    if (!/^[0-9a-f]+$/i.test(rawTxHex)) throw new Error("Finalized unilateral exit is not valid transaction hex");
    return { signed: true, finalized: true, feeSats, csvBlocks: vault.p2tr.exitLeaf.csvBlocks };
  }

  async prepareLocalFunding(vaultId: string, minimumSats: bigint) {
    if (this.config.network !== "regtest") {
      throw new Error(
        `prepareLocalFunding needs a local bitcoind wallet and is regtest-only; this adapter runs on ${this.config.network}. ` +
          `Fund the wallet from the faucet (https://faucet.tachibtc.com) instead.`,
      );
    }
    const context = this.depositContexts.get(vaultId);
    if (!context) throw new Error("Unknown vault; create it before funding");
    await context.wallet.sync();
    if (context.wallet.balance.confirmed >= minimumSats) return { funded: false };
    const fundingRpc = await this.ensureFundingWallet();
    const address = context.wallet.receiveAddress;
    const txid = await fundingRpc.call<string>("sendtoaddress", [address, Number(minimumSats) / 100_000_000]);
    await this.mineLocalBlocks(1);
    await context.wallet.sync();
    return { funded: true, txid };
  }

  async mineLocalBlocks(count: number) {
    if (this.config.network !== "regtest") {
      throw new Error(
        `mineLocalBlocks is regtest-only; signet blocks are produced by the public network (~10 min cadence). ` +
          `This adapter runs on ${this.config.network}.`,
      );
    }
    if (!Number.isInteger(count) || count <= 0) throw new Error("Block count must be a positive integer");
    const fundingRpc = await this.ensureFundingWallet();
    const address = await fundingRpc.call<string>("getnewaddress");
    await fundingRpc.call("generatetoaddress", [count, address]);
  }

  /**
   * Public faucet funding, for signet. The faucet is rate-limited to one payout
   * per address per day, so a wallet that has already claimed returns the
   * existing balance rather than a new txid.
   *
   * The faucet is claimed into the wallet's P2WPKH receive address, never
   * straight into the vault: a deposit must be *spent from* a wallet into the
   * vault's P2TR output, because `registerVault` (TxVaultOpen) needs the funding
   * outpoint of a transaction the vault owner controls. Faucet coins sitting on
   * the vault address itself have no registration path.
   */
  async claimFaucetFunds(vaultId: string, amountBtc: number): Promise<{ txid: string; sats: bigint } | null> {
    const context = this.depositContexts.get(vaultId);
    if (!context) throw new Error("Unknown vault; create it before claiming faucet funds");
    if (!Number.isFinite(amountBtc) || amountBtc <= 0) {
      throw new Error("Faucet amount must be a positive BTC amount");
    }
    const address = context.wallet.receiveAddress;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await fetch(this.config.faucetUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address, amountBtc }),
        signal: controller.signal,
      });
      const body = (await response.json().catch(() => null)) as
        | { txid?: string; sats?: number; error?: string }
        | null;
      if (!response.ok || !body?.txid) {
        // A rate-limited or declined claim is not a failure of the system; the
        // caller decides whether an already-funded wallet is enough.
        return null;
      }
      return { txid: body.txid, sats: BigInt(body.sats ?? Math.round(amountBtc * 100_000_000)) };
    } finally {
      clearTimeout(timer);
    }
  }

  get faucetAvailable(): boolean {
    // Regtest has its own faucet semantics and is normally funded locally; the
    // public no-auth faucet is a Bitcoin signet facility.
    return this.config.network === "signet";
  }

  get network(): TachiNetwork {
    return this.config.network;
  }

  /**
   * Blocks until a public-chain deposit is confirmed. On signet there is no
   * `generatetoaddress`, so the only honest option is to poll a Bitcoin indexer.
   *
   * The Tachi explorer is deliberately NOT used here: it indexes the Tachi
   * *ledger* (epochs, vaults, vtxos) at `/api/v1/tachi/...` and carries no
   * Bitcoin block/tx confirmation state. Bitcoin-layer confirmation comes from
   * mempool.space's signet API, which is the same chain the vault is funded on.
   */
  async waitForSignetDepositConfirmation(txid: string, minConfirmations = 1): Promise<void> {
    if (this.config.network !== "signet") {
      throw new Error(`waitForSignetDepositConfirmation is signet-only; this adapter runs on ${this.config.network}`);
    }
    if (!/^[0-9a-f]{64}$/i.test(txid)) throw new Error(`Not a txid: ${txid}`);
    // Signet blocks average ~10 minutes and occasionally much longer, so the
    // generic RPC timeout is far too short here. A caller that wants a different
    // ceiling can raise TACHI_RPC_TIMEOUT_MS; the floor below keeps the common
    // case from failing while a block is merely slow.
    const deadline = Date.now() + Math.max(this.config.timeoutMs, 30 * 60_000);
    let lastStatus = "unknown";
    for (;;) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      try {
        const response = await fetch(`https://mempool.space/signet/api/tx/${txid}/status`, {
          signal: controller.signal,
        });
        if (response.ok) {
          const body = (await response.json().catch(() => null)) as { confirmed?: boolean } | null;
          lastStatus = body?.confirmed ? "confirmed" : "in mempool";
          if (body?.confirmed) return;
        } else {
          lastStatus = `HTTP ${response.status}`;
        }
      } catch {
        lastStatus = "indexer unreachable";
      } finally {
        clearTimeout(timer);
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Deposit ${txid} was not confirmed within ${this.config.timeoutMs}ms (last status: ${lastStatus}). ` +
            `Signet blocks average ~10 minutes; rerun once it has a confirmation.`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 15_000));
    }
  }

  private createFundingWalletRpc() {
    const base = new URL(this.config.bitcoinRpcUrl);
    base.pathname = `${base.pathname.replace(/\/$/, "")}/wallet/${encodeURIComponent(this.config.bitcoinFundingWallet)}`;
    return new BitcoinCoreRpcClient({
      url: base.toString(),
      username: this.config.bitcoinRpcUsername,
      password: this.config.bitcoinRpcPassword,
    });
  }

  private async ensureFundingWallet(): Promise<BitcoinCoreRpcClient> {
    const root = new BitcoinCoreRpcClient({
      url: this.config.bitcoinRpcUrl,
      username: this.config.bitcoinRpcUsername,
      password: this.config.bitcoinRpcPassword,
    });
    try {
      const wallets = await root.call<string[]>("listwallets");
      if (!wallets.includes(this.config.bitcoinFundingWallet)) {
        try {
          await root.call("loadwallet", [this.config.bitcoinFundingWallet]);
        } catch (error) {
          throw new Error(`Bitcoin Core is reachable but wallet '${this.config.bitcoinFundingWallet}' is not loaded. Run bitcoin-cli loadwallet ${this.config.bitcoinFundingWallet}.`, { cause: error });
        }
      }
      return this.createFundingWalletRpc();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("ECONNREFUSED") || message.includes("fetch failed") || message.includes("RPC_TRANSPORT_ERROR")) {
        throw new Error(`Bitcoin Core RPC is unavailable at ${this.config.bitcoinRpcUrl}. Start bitcoind with -regtest -server -txindex=1 -rpcport=18443, then rerun the spike.`, { cause: error });
      }
      throw error;
    }
  }

  async verifyVault(vault: VaultSummary): Promise<VerificationResult> {
    const nativeVault = this.vaults.get(vault.id);
    if (!nativeVault) return { valid: false, details: "Vault was not created by this adapter instance" };
    try {
      verifyVaultP2tr(nativeVault.p2tr);
      return { valid: true, details: "verifyVaultP2tr passed" };
    } catch (error) {
      return { valid: false, details: error instanceof Error ? error.message : "Vault verification failed" };
    }
  }

  getExplorerUrl(txid: string): string {
    return `${this.config.explorerUrl}/tx/${encodeURIComponent(txid)}`;
  }
}
