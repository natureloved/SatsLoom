import { payments, networks } from "bitcoinjs-lib";
import {
  DEFAULT_CSV_BLOCKS,
  buildVtxoPsbt,
  broadcastVtxoToTachiMempool,
  createVault,
  decodeTachiTxOnDaemon,
  getAccountNonce,
  getAddressVtxos,
  getFeeEstimate,
  getVtxo,
  waitForTachiTxCommit,
} from "@tachibtc/taurus-vault-core";
import { loadTachiConfig, xOnlyKeyToP2trAddress, type TachiNetwork } from "@satsloom/tachi-adapter";
import type { TachiCredit } from "@satsloom/domain";
import { NO_CREDIT_NOTE, selectCredits } from "./merchant-payout.ts";

/**
 * Unsigned Tachi transfer the merchant signs in the browser.
 * Public data only: the server never receives the mnemonic.
 */
export type PreparedTransfer = {
  network: "signet" | "regtest";
  merchantXOnlyKey: string;
  destinationXOnly: string;
  amountSats: string;
  feeSats: string;
  nonce: string;
  /** First input, kept for older records/clients. */
  input: {
    txid: string;
    vout: number;
    valueSats: string;
    vtxoId: string;
    scriptPubKey: string;
  };
  /** Every input the transfer spends (coin selection may combine VTXOs). */
  inputs?: Array<{
    txid: string;
    vout: number;
    valueSats: string;
    vtxoId: string;
    scriptPubKey: string;
  }>;
  inputVtxoIds?: string[];
  outputs: Array<{ address: string; valueSats: string }>;
  psbtBase64: string;
  /** Compressed node keys, in the order the vault leaf was built. */
  nodePubkeys: string[];
  threshold: number;
  csvBlocks: number;
  inputVtxoId: string;
  changeSats: string | null;
};

const DUST_SATS = 1000n;

export type TransferPreparer = (input: {
  amountSats: bigint;
  destinationXOnly: string;
  merchantXOnlyKey: string;
  credits: TachiCredit[];
  /** Fee estimate fetched before coin selection; locked into the transfer. */
  feeSats?: bigint;
}) => Promise<PreparedTransfer>;

export type TransferSubmitResult = {
  transferHash: string;
  explorerUrl: string;
  feeSats: string;
  change?: { vtxoId: string; fundingTxid: string; fundingVout: number; amountSats: string };
};

export type TransferSubmitter = (signedTxHex: string, prepared: PreparedTransfer) => Promise<TransferSubmitResult>;

let preparer: TransferPreparer | null = null;
let submitter: TransferSubmitter | null = null;
let feeEstimator: (() => Promise<bigint>) | null = null;

export function setTransferPreparer(next: TransferPreparer | null): void {
  preparer = next;
}

/** Test seam for the daemon fee estimate, mirroring setTransferPreparer. */
export function setFeeEstimator(next: (() => Promise<bigint>) | null): void {
  feeEstimator = next;
}

/**
 * The daemon's current transfer fee, capped. Routes fetch this BEFORE
 * coin selection + reservation so the dust check runs at the real fee,
 * then lock the same fee into the prepared transfer.
 */
export async function estimateClientTransferFeeSats(): Promise<bigint> {
  if (feeEstimator) return feeEstimator();
  const config = loadTachiConfig();
  const estimate = await getFeeEstimate({ baseUrl: config.daemonRpcUrl, timeoutMs: config.timeoutMs });
  const feeSats = BigInt(Math.max(estimate.recommendedFeeSats, estimate.minFeeSats));
  const maxFeeSats = BigInt(process.env.TACHI_MAX_FEE_SATS ?? "1000");
  if (feeSats <= 0n || feeSats > maxFeeSats) {
    throw new Error(`Daemon fee ${feeSats} sats is outside the allowed range (max ${maxFeeSats}).`);
  }
  return feeSats;
}

export function setTransferSubmitter(next: TransferSubmitter | null): void {
  submitter = next;
}

function p2tr(xOnlyHex: string, network: TachiNetwork): string {
  return xOnlyKeyToP2trAddress(xOnlyHex, network);
}

/**
 * Builds an unsigned transfer from public inputs. No daemon and no private key.
 * The same node keys, threshold, and CSV rebuild the vault in the browser.
 */
export async function buildUnsignedTransfer(input: {
  network?: TachiNetwork;
  merchantXOnlyKey: string;
  destinationXOnly: string;
  amountSats: bigint;
  feeSats: bigint;
  nonce: bigint;
  funding: { txid: string; vout: number; valueSats: bigint; vtxoId: string };
  /** Additional inputs combined with `funding` to cover amount + fee. */
  extraFunding?: Array<{ txid: string; vout: number; valueSats: bigint; vtxoId: string }>;
  nodePubkeys: string[];
  threshold: number;
  csvBlocks?: number;
}): Promise<PreparedTransfer> {
  const network = input.network ?? "signet";
  const merchantXOnlyKey = input.merchantXOnlyKey.toLowerCase();
  const destinationXOnly = input.destinationXOnly.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(merchantXOnlyKey) || !/^[0-9a-f]{64}$/.test(destinationXOnly)) {
    throw new Error("Both keys must be 64-character x-only public keys.");
  }
  if (input.amountSats <= 0n) throw new Error("Enter an amount in sats.");
  if (input.feeSats <= 0n) throw new Error("The fee must be a positive number of sats.");
  const fundingInputs = [input.funding, ...(input.extraFunding ?? [])];
  const inputSats = fundingInputs.reduce((sum, entry) => sum + entry.valueSats, 0n);
  const changeSats = inputSats - input.amountSats - input.feeSats;
  if (changeSats < 0n) throw new Error(NO_CREDIT_NOTE);
  if (changeSats > 0n && changeSats < DUST_SATS) {
    throw new Error(`That would leave ${changeSats} sats of change, under the ${DUST_SATS}-sat dust limit. Choose another amount.`);
  }
  const csvBlocks = input.csvBlocks ?? DEFAULT_CSV_BLOCKS;
  const vault = await createVault({
    network,
    userPubkey: merchantXOnlyKey,
    nodePubkeys: input.nodePubkeys,
    threshold: input.threshold,
    csvBlocks,
  });
  const bitcoinNetwork = network === "regtest" ? networks.regtest : networks.testnet;
  const outputs: Array<{ address: string; valueSats: bigint }> = [
    { address: p2tr(destinationXOnly, network), valueSats: input.amountSats },
  ];
  if (changeSats > 0n) {
    const changeAddress = payments.p2tr({ pubkey: Buffer.from(merchantXOnlyKey, "hex"), network: bitcoinNetwork }).address;
    if (!changeAddress) throw new Error("Could not derive the change address.");
    outputs.push({ address: changeAddress, valueSats: changeSats });
  }
  const scriptPubKey = Buffer.from(vault.p2tr.output).toString("hex");
  const psbtInputs = fundingInputs.map((entry) => ({
    txid: entry.txid,
    vout: entry.vout,
    valueSats: entry.valueSats,
    scriptPubKey,
    vtxoId: Buffer.from(entry.vtxoId, "hex"),
  }));
  const built = buildVtxoPsbt({ vault, inputs: psbtInputs, outputs, feeSats: input.feeSats });
  const nodePubkeys = vault.p2tr.cooperativeLeaf.nodeKeysCompressed.map((key) => Buffer.from(key).toString("hex"));
  return {
    network,
    merchantXOnlyKey,
    destinationXOnly,
    amountSats: input.amountSats.toString(),
    feeSats: input.feeSats.toString(),
    nonce: input.nonce.toString(),
    input: {
      txid: input.funding.txid,
      vout: input.funding.vout,
      valueSats: input.funding.valueSats.toString(),
      vtxoId: input.funding.vtxoId,
      scriptPubKey,
    },
    inputs: fundingInputs.map((entry) => ({
      txid: entry.txid,
      vout: entry.vout,
      valueSats: entry.valueSats.toString(),
      vtxoId: entry.vtxoId,
      scriptPubKey,
    })),
    inputVtxoIds: fundingInputs.map((entry) => entry.vtxoId),
    outputs: outputs.map((output) => ({ address: output.address, valueSats: output.valueSats.toString() })),
    psbtBase64: built.psbt.toBase64(),
    nodePubkeys,
    threshold: vault.p2tr.cooperativeLeaf.threshold,
    csvBlocks: vault.p2tr.exitLeaf.csvBlocks,
    inputVtxoId: input.funding.vtxoId,
    changeSats: changeSats > 0n ? changeSats.toString() : null,
  };
}

async function prepareLive(input: {
  amountSats: bigint;
  destinationXOnly: string;
  merchantXOnlyKey: string;
  credits: TachiCredit[];
  feeSats?: bigint;
}): Promise<PreparedTransfer> {
  // Fee first, then selection at that fee — never the reverse.
  const feeSats = input.feeSats ?? (await estimateClientTransferFeeSats());
  const selected = selectCredits(input.credits, input.amountSats, feeSats);
  if (!selected) throw new Error(NO_CREDIT_NOTE);
  const config = loadTachiConfig();
  const query = { baseUrl: config.daemonRpcUrl, timeoutMs: config.timeoutMs };
  const nonceQuery = { baseUrl: config.daemonRpcUrl, requestTimeoutMs: config.timeoutMs };
  const listed = await getAddressVtxos(input.merchantXOnlyKey, { ...query, includeSpent: true });
  for (const credit of selected) {
    const vtxo = await getVtxo(credit.vtxoId, query);
    if (vtxo.spent) throw new Error(`VTXO ${credit.vtxoId.slice(0, 8)}… is already spent.`);
    if (vtxo.owner.toLowerCase() !== input.merchantXOnlyKey.toLowerCase()) {
      throw new Error("That payment is not owned by your key.");
    }
    const row = listed.vtxos.find((item) => item.id.toLowerCase() === credit.vtxoId.toLowerCase());
    if (row?.locked) throw new Error(`VTXO ${credit.vtxoId.slice(0, 8)}… is locked and cannot be transferred.`);
  }
  const nonce = await getAccountNonce(Buffer.from(input.merchantXOnlyKey, "hex"), nonceQuery);
  const vault = await createVault({
    network: config.network,
    userPubkey: input.merchantXOnlyKey,
    threshold: 5,
    validators: {
      endpoint: `${config.daemonRpcUrl}/tachi_validators`,
      expectedChainId: config.network,
      nodeInfoBaseUrl: config.daemonRpcUrl,
      timeoutMs: config.timeoutMs,
      allowInsecureHttp: config.daemonRpcUrl.startsWith("http://"),
    },
  });
  const nodePubkeys = vault.p2tr.cooperativeLeaf.nodeKeysCompressed.map((key) => Buffer.from(key).toString("hex"));
  return buildUnsignedTransfer({
    network: config.network,
    merchantXOnlyKey: input.merchantXOnlyKey,
    destinationXOnly: input.destinationXOnly,
    amountSats: input.amountSats,
    feeSats,
    nonce,
    funding: {
      txid: selected[0].fundingTxid,
      vout: selected[0].fundingVout,
      valueSats: BigInt(selected[0].amountSats),
      vtxoId: selected[0].vtxoId,
    },
    extraFunding: selected.slice(1).map((credit) => ({
      txid: credit.fundingTxid,
      vout: credit.fundingVout,
      valueSats: BigInt(credit.amountSats),
      vtxoId: credit.vtxoId,
    })),
    nodePubkeys,
    threshold: vault.p2tr.cooperativeLeaf.threshold,
    csvBlocks: vault.p2tr.exitLeaf.csvBlocks,
  });
}

export function prepareClientTransfer(input: {
  amountSats: bigint;
  destinationXOnly: string;
  merchantXOnlyKey: string;
  credits: TachiCredit[];
  feeSats?: bigint;
}): Promise<PreparedTransfer> {
  const run = preparer ?? prepareLive;
  return run(input);
}

async function submitLive(signedTxHex: string, prepared: PreparedTransfer): Promise<TransferSubmitResult> {
  if (!/^[0-9a-f]+$/i.test(signedTxHex) || signedTxHex.length < 64) {
    throw new Error("The signed transaction was not valid hex.");
  }
  const config = loadTachiConfig();
  const query = { baseUrl: config.daemonRpcUrl, timeoutMs: config.timeoutMs };
  const decodedQuery = { baseUrl: config.daemonRpcUrl, requestTimeoutMs: config.timeoutMs };
  const txBytes = Buffer.from(signedTxHex, "hex");
  const decoded = await decodeTachiTxOnDaemon(txBytes, decodedQuery);
  if (decoded.nonce !== BigInt(prepared.nonce)) {
    throw new Error("The signed transaction nonce does not match the one this server prepared.");
  }
  if (decoded.feeSats !== BigInt(prepared.feeSats)) {
    throw new Error("The signed transaction fee does not match the one this server prepared.");
  }
  const paid = decoded.vout.find((output) => output.owner.toLowerCase() === prepared.destinationXOnly.toLowerCase() && output.amountSats === BigInt(prepared.amountSats));
  if (!paid) throw new Error("The signed transaction does not pay the destination you asked for.");
  const signer = typeof decoded.raw.pubkey === "string" ? decoded.raw.pubkey.toLowerCase() : "";
  if (signer && signer !== prepared.merchantXOnlyKey.toLowerCase()) {
    throw new Error("The signed transaction was not signed by your key.");
  }
  let priorIds = new Set<string>();
  if (prepared.changeSats) {
    const before = await getAddressVtxos(prepared.merchantXOnlyKey, { ...query, includeSpent: false });
    priorIds = new Set(before.vtxos.map((item) => item.id));
  }
  const broadcast = await broadcastVtxoToTachiMempool(txBytes, {
    url: `${config.daemonRpcUrl}/tachi_txBroadcastSync`,
    timeoutMs: config.timeoutMs,
    treatDuplicateAsAccepted: true,
  });
  const committed = await waitForTachiTxCommit(broadcast.tendermintTxHash, {
    ...decodedQuery,
    overallTimeoutMs: 90_000,
    pollIntervalMs: 1_000,
  });
  if (!committed.committed || committed.code !== 0) {
    throw new Error(`Transfer ${broadcast.tendermintTxHash} did not commit (code ${committed.code}: ${committed.log}).`);
  }
  let change: TransferSubmitResult["change"];
  if (prepared.changeSats) {
    const deadline = Date.now() + 30_000;
    let found: string | null = null;
    while (!found && Date.now() < deadline) {
      const current = await getAddressVtxos(prepared.merchantXOnlyKey, { ...query, includeSpent: false });
      const match = current.vtxos.find((item) => !priorIds.has(item.id) && item.amountSats === BigInt(prepared.changeSats!));
      if (match) found = match.id;
      else await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    if (found) {
      change = {
        vtxoId: found,
        fundingTxid: broadcast.tendermintTxHash,
        fundingVout: 1,
        amountSats: prepared.changeSats,
      };
    }
  }
  return {
    transferHash: broadcast.tendermintTxHash,
    explorerUrl: `${config.explorerUrl}/tx/${encodeURIComponent(broadcast.tendermintTxHash)}`,
    feeSats: prepared.feeSats,
    change,
  };
}

export function submitClientTransfer(signedTxHex: string, prepared: PreparedTransfer): Promise<TransferSubmitResult> {
  const run = submitter ?? submitLive;
  return run(signedTxHex, prepared);
}
