import { Psbt } from "bitcoinjs-lib";
import {
  buildTachiTxDeposit,
  buildTachiTxTransfer,
  createVault,
  encodeTachiTx,
  signTachiTx,
  signVtxoPsbtAsUser,
} from "@tachibtc/taurus-vault-core";
import { connectSeed, deriveUserKey, generateMnemonic, getWalletNetwork } from "@tachibtc/taurus-wallet-aggregator/browser";

/** Matches the unsigned package from the API. Public fields only. */
export type PreparedTransfer = {
  network: "signet" | "regtest";
  merchantXOnlyKey: string;
  destinationXOnly: string;
  amountSats: string;
  feeSats: string;
  nonce: string;
  input: {
    txid: string;
    vout: number;
    valueSats: string;
    vtxoId: string;
    scriptPubKey: string;
  };
  inputs?: Array<{
    txid: string;
    vout: number;
    valueSats: string;
    vtxoId: string;
    scriptPubKey: string;
  }>;
  outputs: Array<{ address: string; valueSats: string }>;
  psbtBase64: string;
  nodePubkeys: string[];
  threshold: number;
  csvBlocks: number;
  inputVtxoId: string;
  changeSats: string | null;
};

export type DeviceKey = {
  mnemonic: string;
  xOnlyKey: string;
};

/**
 * New vault key, generated in this process with the Tachi SDK.
 * The mnemonic stays with the caller. Nothing here talks to the server.
 */
export function createDeviceKey(): DeviceKey {
  const mnemonic = generateMnemonic();
  const network = getWalletNetwork("signet");
  const descriptor = deriveUserKey(mnemonic, network);
  const { keystore } = connectSeed(mnemonic, network);
  try {
    const pub = Buffer.from(keystore.signerFor(false, 0).publicKey);
    const xOnlyKey = pub.subarray(1).toString("hex");
    if (descriptor.publicKey.toLowerCase() !== pub.toString("hex").toLowerCase()) {
      throw new Error("The Tachi SDK derived two different keys from the same words.");
    }
    return { mnemonic, xOnlyKey };
  } finally {
    keystore.lock();
  }
}

export function xOnlyFromMnemonic(mnemonic: string): string {
  const network = getWalletNetwork("signet");
  const { keystore } = connectSeed(mnemonic.trim(), network);
  try {
    return Buffer.from(keystore.signerFor(false, 0).publicKey).subarray(1).toString("hex");
  } finally {
    keystore.lock();
  }
}

/**
 * Signs a server-prepared transfer with the merchant's words.
 * Returns the Tachi transaction hex. The words are not returned.
 */
export async function signPreparedTransfer(mnemonic: string, prepared: PreparedTransfer): Promise<string> {
  const network = getWalletNetwork(prepared.network);
  const { keystore } = connectSeed(mnemonic.trim(), network);
  try {
    const signer = keystore.signerFor(false, 0);
    const xOnlyKey = Buffer.from(signer.publicKey).subarray(1).toString("hex");
    if (xOnlyKey !== prepared.merchantXOnlyKey.toLowerCase()) {
      throw new Error("These words are for a different key.");
    }
    const vault = await createVault({
      network: prepared.network,
      userPubkey: xOnlyKey,
      nodePubkeys: prepared.nodePubkeys,
      threshold: prepared.threshold,
      csvBlocks: prepared.csvBlocks,
    });
    const psbt = Psbt.fromBase64(prepared.psbtBase64);
    const feeSats = BigInt(prepared.feeSats);
    await signVtxoPsbtAsUser(psbt, signer, vault, { maxFeeSats: feeSats * 2n });
    const draft = buildTachiTxTransfer({
      vault,
      inputs: (prepared.inputs && prepared.inputs.length > 0 ? prepared.inputs : [prepared.input]).map((entry) => ({
        txid: entry.txid,
        vout: entry.vout,
        valueSats: BigInt(entry.valueSats),
        scriptPubKey: entry.scriptPubKey,
        vtxoId: Buffer.from(entry.vtxoId, "hex"),
      })),
      outputs: prepared.outputs.map((output) => ({ address: output.address, valueSats: BigInt(output.valueSats) })),
      feeSats,
      nonce: BigInt(prepared.nonce),
      psbt,
    });
    const signed = await signTachiTx(draft, signer);
    if (signed.signature.length !== 64) throw new Error("The Tachi SDK did not attach a signature.");
    return Buffer.from(encodeTachiTx(signed)).toString("hex");
  } finally {
    keystore.lock();
  }
}

/** Matches the unsigned registration package from the API. Public fields only. */
export type PreparedDepositRegistration = {
  network: "signet" | "regtest";
  merchantXOnlyKey: string;
  amountSats: string;
  feeSats: string;
  nonce: string;
  vaultAddress: string;
};

/**
 * Signs a pay-to-vault deposit registration (TxDeposit) with the
 * merchant's SatsLoom vault words, on this device. The envelope is
 * amount + nonce + fee signed by the vault key — that signature is
 * the proof the daemon checks; there is no message/BIP-322 step and
 * no seed phrase is ever sent. Returns the signed transaction hex.
 */
export async function signDepositRegistration(
  mnemonic: string,
  prepared: PreparedDepositRegistration,
): Promise<string> {
  const network = getWalletNetwork(prepared.network);
  const { keystore } = connectSeed(mnemonic.trim(), network);
  try {
    const signer = keystore.signerFor(false, 0);
    const xOnlyKey = Buffer.from(signer.publicKey).subarray(1).toString("hex");
    if (xOnlyKey !== prepared.merchantXOnlyKey.toLowerCase()) {
      throw new Error("These words are for a different key.");
    }
    const draft = buildTachiTxDeposit({
      userXOnly: Buffer.from(xOnlyKey, "hex"),
      amountSats: BigInt(prepared.amountSats),
      nonce: BigInt(prepared.nonce),
      feeSats: BigInt(prepared.feeSats),
    });
    const signed = await signTachiTx(draft, signer);
    if (signed.signature.length !== 64) throw new Error("The Tachi SDK did not attach a signature.");
    return Buffer.from(encodeTachiTx(signed)).toString("hex");
  } finally {
    keystore.lock();
  }
}
