import { createHash } from "node:crypto";
import {
  broadcastVtxoToTachiMempool,
  createVault,
  decodeTachiTxOnDaemon,
  getAccountNonce,
  getFeeEstimate,
  getVtxo,
  waitForVtxoCommit,
} from "@tachibtc/taurus-vault-core";
import { TachiSdkAdapter, loadTachiConfig } from "@satsloom/tachi-adapter";

/**
 * Merchant-signed pay-to-vault deposit registration (should-fix tranche 2,
 * item 4). Protocol verdict, from the SDK in this repo:
 *
 * Registering an L1 deposit is a `TxDeposit` envelope —
 * `buildTachiTxDeposit({ userXOnly, amountSats, nonce, feeSats })` plus
 * `signTachiTx(draft, signer)` (see `registerDeposit` in the adapter).
 * The envelope carries no L1 outpoint and no BIP-322/message proof: the
 * BIP-340 signature by the vault user key over amount+nonce+fee IS the
 * proof the daemon checks. So it composes exactly like the client-signed
 * payout transfer: this server prepares the unsigned fields from public
 * data, the merchant signs in the browser with their SatsLoom vault
 * words (never sent here, and never a wallet-app seed phrase), and this
 * server decode-verifies and broadcasts the signed hex.
 *
 * The deposit address is likewise public: `createVault` derives the
 * script-path P2TR from the x-only key plus the live validator quorum
 * (the same derivation `prepareLive` in payout-prepare.ts already uses
 * for the payout PSBT). Watching that address for the confirmed deposit
 * needs no key either (`listConfirmedDepositsAtAddress`).
 *
 * What this does NOT solve, stated plainly:
 * - A key registered from a wallet app has no SatsLoom vault words, so
 *   its owner cannot sign here. Never paste a wallet seed phrase: such
 *   a key stays instant-receive-only until the merchant switches to a
 *   SatsLoom vault key or the demo vault.
 * - Registration is keyed by amount (the envelope has no deposit
 *   outpoint), so the same-amount attribution guard in
 *   tachi-pay-vault.ts applies unchanged.
 * - The merchant must come back and sign after the deposit confirms;
 *   the invoice is not Paid until they do. Checkout copy says so.
 */

export type DerivedVaultAddress = {
  vaultAddress: string;
  nodePubkeys: string[];
  threshold: number;
  csvBlocks: number;
};

/** Unsigned registration the merchant signs in the browser. Public fields only. */
export type PreparedDepositRegistration = {
  network: "signet" | "regtest";
  merchantXOnlyKey: string;
  amountSats: string;
  feeSats: string;
  nonce: string;
  vaultAddress: string;
};

export type DepositRegistrationResult = {
  broadcastHash: string;
  explorerUrl: string;
  vtxoId: string;
  feeSats: string;
};

type Deriver = (xOnlyKey: string) => Promise<DerivedVaultAddress>;
type Preparer = (input: {
  merchantXOnlyKey: string;
  amountSats: bigint;
  vaultAddress: string;
}) => Promise<PreparedDepositRegistration>;
type Submitter = (
  signedTxHex: string,
  prepared: PreparedDepositRegistration,
) => Promise<DepositRegistrationResult>;
type DepositScanner = (
  address: string,
) => Promise<Array<{ txid: string; vout: number; amountSats: bigint }>>;
type OwnerVtxoLister = (xOnlyKey: string) => Promise<Array<{ id: string; amountSats: bigint }>>;

let deriver: Deriver | null = null;
let preparer: Preparer | null = null;
let submitter: Submitter | null = null;
let scanner: DepositScanner | null = null;
let ownerVtxoLister: OwnerVtxoLister | null = null;

/** Test seams, mirroring payout-prepare.ts. */
export function setVaultAddressDeriver(next: Deriver | null): void { deriver = next; }
export function setDepositRegistrationPreparer(next: Preparer | null): void { preparer = next; }
export function setDepositRegistrationSubmitter(next: Submitter | null): void { submitter = next; }
export function setDepositScanner(next: DepositScanner | null): void { scanner = next; }
export function setOwnerVtxoLister(next: OwnerVtxoLister | null): void { ownerVtxoLister = next; }

const derivationCache = new Map<string, { at: number; value: DerivedVaultAddress }>();
const DERIVATION_CACHE_MS = 10 * 60_000;

async function deriveLive(xOnlyKey: string): Promise<DerivedVaultAddress> {
  const config = loadTachiConfig();
  const adapter = new TachiSdkAdapter();
  const validators = await adapter.getValidators();
  const nodeCount = validators.filter((validator) => validator.id).length;
  if (nodeCount === 0) throw new Error("Daemon returned an empty validator set; the vault address cannot be derived right now.");
  const vault = await createVault({
    network: config.network,
    userPubkey: xOnlyKey,
    // Same rule the demo vault creation uses: 5-of-N, capped at N.
    threshold: Math.min(5, nodeCount),
    validators: {
      endpoint: `${config.daemonRpcUrl}/tachi_validators`,
      expectedChainId: config.network,
      nodeInfoBaseUrl: config.daemonRpcUrl,
      timeoutMs: config.timeoutMs,
      allowInsecureHttp: config.daemonRpcUrl.startsWith("http://"),
    },
  });
  return {
    vaultAddress: vault.p2tr.address,
    nodePubkeys: vault.p2tr.cooperativeLeaf.nodeKeysCompressed.map((key) => Buffer.from(key).toString("hex")),
    threshold: vault.p2tr.cooperativeLeaf.threshold,
    csvBlocks: vault.p2tr.exitLeaf.csvBlocks,
  };
}

/**
 * The script-path vault (deposit) address for a merchant-held key,
 * derived from the public key and the live quorum. Cached briefly: the
 * validator set is the input that can move, and a payment records the
 * node keys it was derived with.
 */
export async function deriveMerchantVaultAddress(xOnlyKey: string): Promise<DerivedVaultAddress> {
  const key = xOnlyKey.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("Paste the 64-character x-only public key from your Tachi vault.");
  if (deriver) return deriver(key);
  const cached = derivationCache.get(key);
  if (cached && Date.now() - cached.at < DERIVATION_CACHE_MS) return cached.value;
  const value = await deriveLive(key);
  derivationCache.set(key, { at: Date.now(), value });
  return value;
}

async function prepareLive(input: {
  merchantXOnlyKey: string;
  amountSats: bigint;
  vaultAddress: string;
}): Promise<PreparedDepositRegistration> {
  const config = loadTachiConfig();
  const query = { baseUrl: config.daemonRpcUrl, timeoutMs: config.timeoutMs };
  const nonceQuery = { baseUrl: config.daemonRpcUrl, requestTimeoutMs: config.timeoutMs };
  const [nonce, estimate] = await Promise.all([
    getAccountNonce(Buffer.from(input.merchantXOnlyKey, "hex"), nonceQuery),
    getFeeEstimate(query),
  ]);
  const feeSats = BigInt(Math.max(estimate.recommendedFeeSats, estimate.minFeeSats));
  const maxFeeSats = BigInt(process.env.TACHI_MAX_FEE_SATS ?? "1000");
  if (feeSats <= 0n || feeSats > maxFeeSats) {
    throw new Error(`Daemon fee ${feeSats} sats is outside the allowed range (max ${maxFeeSats}).`);
  }
  return {
    network: config.network,
    merchantXOnlyKey: input.merchantXOnlyKey.toLowerCase(),
    amountSats: input.amountSats.toString(),
    feeSats: feeSats.toString(),
    nonce: nonce.toString(),
    vaultAddress: input.vaultAddress,
  };
}

export function prepareDepositRegistration(input: {
  merchantXOnlyKey: string;
  amountSats: bigint;
  vaultAddress: string;
}): Promise<PreparedDepositRegistration> {
  return (preparer ?? prepareLive)(input);
}

/**
 * VTXO id a signed TxDeposit mints, per the SDK's `vtxoIdFromDeposit`:
 * SHA256( SHA256(EncodeTx(tx)) || BE_uint32(outputIndex) ). The signed
 * hex the browser returns IS EncodeTx(tx), so the id is derivable here
 * without reconstructing the envelope object.
 */
export function vtxoIdFromSignedDepositHex(signedTxHex: string, outputIndex = 0): string {
  const txHash = createHash("sha256").update(Buffer.from(signedTxHex, "hex")).digest();
  const index = Buffer.alloc(4);
  index.writeUInt32BE(outputIndex);
  return createHash("sha256").update(Buffer.concat([txHash, index])).digest("hex");
}

async function submitLive(
  signedTxHex: string,
  prepared: PreparedDepositRegistration,
): Promise<DepositRegistrationResult> {
  if (!/^[0-9a-f]+$/i.test(signedTxHex) || signedTxHex.length < 64) {
    throw new Error("The signed registration was not valid hex.");
  }
  const config = loadTachiConfig();
  const query = { baseUrl: config.daemonRpcUrl, timeoutMs: config.timeoutMs };
  const decodedQuery = { baseUrl: config.daemonRpcUrl, requestTimeoutMs: config.timeoutMs };
  const txBytes = Buffer.from(signedTxHex, "hex");
  const decoded = await decodeTachiTxOnDaemon(txBytes, decodedQuery);
  if (decoded.nonce !== BigInt(prepared.nonce)) {
    throw new Error("The signed registration nonce does not match the one this server prepared. Prepare it again and sign the fresh one.");
  }
  if (decoded.feeSats !== BigInt(prepared.feeSats)) {
    throw new Error("The signed registration fee does not match the one this server prepared.");
  }
  const signer = typeof decoded.raw.pubkey === "string" ? decoded.raw.pubkey.toLowerCase() : "";
  if (signer && signer !== prepared.merchantXOnlyKey.toLowerCase()) {
    throw new Error("The signed registration was not signed by your key.");
  }
  const minted = decoded.vout.find(
    (output) => output.owner.toLowerCase() === prepared.merchantXOnlyKey.toLowerCase()
      && output.amountSats === BigInt(prepared.amountSats),
  );
  if (!minted) {
    throw new Error("The signed registration does not mint the invoice amount to your key.");
  }
  const vtxoId = vtxoIdFromSignedDepositHex(signedTxHex);
  const broadcast = await broadcastVtxoToTachiMempool(txBytes, {
    url: `${config.daemonRpcUrl}/tachi_txBroadcastSync`,
    timeoutMs: config.timeoutMs,
    treatDuplicateAsAccepted: true,
  });
  await waitForVtxoCommit(Buffer.from(vtxoId, "hex"), {
    ...decodedQuery,
    overallTimeoutMs: 90_000,
    pollIntervalMs: 1_000,
  });
  const vtxo = await getVtxo(vtxoId, query);
  if (String(vtxo.owner).toLowerCase() !== prepared.merchantXOnlyKey.toLowerCase()) {
    throw new Error("The registered VTXO is not owned by your key; the invoice was not marked paid.");
  }
  return {
    broadcastHash: broadcast.tendermintTxHash,
    explorerUrl: `${config.explorerUrl}/tx/${encodeURIComponent(broadcast.tendermintTxHash)}`,
    vtxoId,
    feeSats: prepared.feeSats,
  };
}

export function submitDepositRegistration(
  signedTxHex: string,
  prepared: PreparedDepositRegistration,
): Promise<DepositRegistrationResult> {
  return (submitter ?? submitLive)(signedTxHex, prepared);
}

/** Confirmed deposits at a derived vault address. Public data, no key. */
export function scanConfirmedDeposits(
  address: string,
): Promise<Array<{ txid: string; vout: number; amountSats: bigint }>> {
  if (scanner) return scanner(address);
  return new TachiSdkAdapter().listConfirmedDepositsAtAddress(address);
}

/** Unspent VTXOs owned by a merchant-held key. Public data, no key. */
export function listOwnerVtxos(xOnlyKey: string): Promise<Array<{ id: string; amountSats: bigint }>> {
  if (ownerVtxoLister) return ownerVtxoLister(xOnlyKey);
  return new TachiSdkAdapter().listOwnerVtxos(xOnlyKey);
}
