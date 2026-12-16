import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import * as ecc from "@bitcoinerlab/secp256k1";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { app } from "./server.js";
import { addExtraCredit, resetCommerce } from "./commerce.ts";
import {
  clearMerchantVault,
  connectMerchantPublicKey,
  getMerchantVault,
  restoreMerchantVault,
  setTachiMerchantVaultAdapterFactory,
  tachiMerchantVaultFile,
  MERCHANT_HOLDS_KEYS_LABEL,
} from "./tachi-merchant-vault.ts";
import {
  CUSTOMER_VAULT_ADDRESS,
  clearCustomerVault,
  restoreCustomerVault,
  setTachiCustomerVaultAdapterFactory,
} from "./tachi-customer-vault.ts";
import { clearTachiPayInstantPayments, getTachiPayInstantPayment, startTachiPayInstantPayment } from "./tachi-pay-instant.ts";
import { buildUnsignedTransfer, setFeeEstimator, setTransferPreparer, setTransferSubmitter } from "./payout-prepare.ts";
import { createDeviceKey, signPreparedTransfer } from "../../web/src/lib/merchant-signer.ts";
import { startTachiPayVaultPayment } from "./tachi-pay-vault.ts";
import type { TachiAdapter } from "@satsloom/tachi-adapter";

const ORIGINAL_ENV = { ...process.env };
let dir: string;

function nodeKeys(count = 5): string[] {
  const keys: string[] = [];
  for (let i = 0; i < count; i += 1) {
    let secret: Buffer;
    do {
      secret = randomBytes(32);
    } while (!ecc.isPrivate(secret));
    keys.push(Buffer.from(ecc.pointFromScalar(secret, true)!).toString("hex"));
  }
  return keys;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "satsloom-custody-"));
  process.env.SATSLOOM_TACHI_MERCHANT_VAULT_FILE = join(dir, "merchant.json");
  process.env.SATSLOOM_TACHI_CUSTOMER_VAULT_FILE = join(dir, "customer.json");
  process.env.SATSLOOM_TACHI_INSTANT_PAYMENTS_DIR = join(dir, "instant");
  clearMerchantVault();
  clearCustomerVault();
  clearTachiPayInstantPayments();
  resetCommerce();
  setTransferPreparer(null);
  setTransferSubmitter(null);
  setFeeEstimator(async () => 1n);
});

afterEach(() => {
  setTachiMerchantVaultAdapterFactory(null);
  setTachiCustomerVaultAdapterFactory(null);
  setTransferPreparer(null);
  setTransferSubmitter(null);
  setFeeEstimator(null);
  clearMerchantVault();
  clearCustomerVault();
  clearTachiPayInstantPayments();
  resetCommerce();
  process.env = { ...ORIGINAL_ENV };
  rmSync(dir, { recursive: true, force: true });
});

describe("merchant-held key", () => {
  it("stores the public key and never the mnemonic", async () => {
    const device = createDeviceKey();
    const connected = connectMerchantPublicKey(device.xOnlyKey);
    expect(connected.custody).toBe("merchant");
    expect(connected.custodyLabel).toBe(MERCHANT_HOLDS_KEYS_LABEL);
    expect(connected.xOnlyKey).toBe(device.xOnlyKey);
    expect(connected.vaultAddress).toBeNull();
    expect(connected.keyAddress.startsWith("tb1p")).toBe(true);
    const file = readFileSync(tachiMerchantVaultFile(), "utf8");
    expect(file).not.toContain(device.mnemonic);
    expect(file).toContain(device.xOnlyKey);
    expect(JSON.parse(file).mnemonic).toBeNull();

    setTachiMerchantVaultAdapterFactory(() => {
      throw new Error("restore must not create a vault for a merchant-held key");
    });
    clearMerchantVault();
    const restored = await restoreMerchantVault();
    expect(restored?.xOnlyKey).toBe(device.xOnlyKey);
    expect(restored?.custody).toBe("merchant");
    expect(getMerchantVault()?.custodyLabel).toBe("You hold your keys");
  });

  it("pays an instant transfer to the merchant-supplied key", async () => {
    const device = createDeviceKey();
    connectMerchantPublicKey(device.xOnlyKey);
    const fundingTxid = "e".repeat(64);
    const fundingVtxo = "b".repeat(64);
    let paidKey = "";
    setTachiCustomerVaultAdapterFactory(() => ({
      createVault: async () => ({ id: CUSTOMER_VAULT_ADDRESS, address: CUSTOMER_VAULT_ADDRESS }),
      getExplorerUrl: (hash: string) => `https://signet.tachibtcscan.com/tx/${hash}`,
      transferToMerchantVault: async (args: { merchantXOnlyHex: string }) => {
        paidKey = args.merchantXOnlyHex;
        return {
          transferHash: "c".repeat(64),
          merchantVtxoId: "d".repeat(64),
          changeVtxoId: null,
          changeVout: null,
          epoch: 7,
          feeSats: 1n,
          inputVtxoId: fundingVtxo,
        };
      },
    }) as unknown as TachiAdapter);
    const now = new Date().toISOString();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "customer.json"), JSON.stringify({
      version: 1,
      vault: {
        vaultAddress: CUSTOMER_VAULT_ADDRESS,
        fundingAddress: null,
        network: "signet",
        explorerUrl: "https://signet.tachibtcscan.com",
        createdAt: now,
        updatedAt: now,
      },
      mnemonic: "customer words stay on the customer vault",
      vaultId: CUSTOMER_VAULT_ADDRESS,
      funding: { txid: fundingTxid, vout: 0, vtxoId: fundingVtxo, amountSats: "50000" },
      topUp: null,
    }));
    await restoreCustomerVault();
    const payment = startTachiPayInstantPayment("inv-merchant-key", 5000n, null);
    for (let i = 0; i < 50 && getTachiPayInstantPayment(payment.id)?.status === "paying"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(getTachiPayInstantPayment(payment.id)?.status).toBe("paid");
    expect(paidKey).toBe(device.xOnlyKey);
    expect(getTachiPayInstantPayment(payment.id)?.merchantXOnlyKey).toBe(device.xOnlyKey);
  });

  it("refuses own-key pay-to-vault without a derived deposit address", () => {
    const device = createDeviceKey();
    connectMerchantPublicKey(device.xOnlyKey);
    expect(() => startTachiPayVaultPayment("inv-vault", 1000n, null)).toThrow(/deposit address/i);
  });
});

describe("client-signed payout", () => {
  it("prepares a transfer, signs it with the device key, and records the submit", async () => {
    const device = createDeviceKey();
    connectMerchantPublicKey(device.xOnlyKey);
    const destination = createDeviceKey();
    const nodes = nodeKeys();
    const funding = {
      txid: randomBytes(32).toString("hex"),
      vout: 0,
      valueSats: 5000n,
      vtxoId: randomBytes(32).toString("hex"),
    };
    addExtraCredit({ vtxoId: funding.vtxoId, fundingTxid: funding.txid, fundingVout: funding.vout, amountSats: funding.valueSats.toString() });
    setTransferPreparer(async () => buildUnsignedTransfer({
      merchantXOnlyKey: device.xOnlyKey,
      destinationXOnly: destination.xOnlyKey,
      amountSats: 1000n,
      feeSats: 1n,
      nonce: 4n,
      funding,
      nodePubkeys: nodes,
      threshold: 5,
    }));
    let signedHex = "";
    setTransferSubmitter(async (hex, prepared) => {
      signedHex = hex;
      expect(prepared.merchantXOnlyKey).toBe(device.xOnlyKey);
      expect(prepared.destinationXOnly).toBe(destination.xOnlyKey);
      expect(prepared.amountSats).toBe("1000");
      return {
        transferHash: "a".repeat(64),
        explorerUrl: "https://signet.tachibtcscan.com/tx/" + "a".repeat(64),
        feeSats: prepared.feeSats,
      };
    });

    const prepared = await app.inject({
      method: "POST",
      url: "/api/merchant/payouts",
      payload: { amountSats: "1000", destination: destination.xOnlyKey },
    });
    expect(prepared.statusCode).toBe(200);
    expect(prepared.json().data.status).toBe("awaiting-signature");
    expect(prepared.json().executed).toBe(false);
    expect(prepared.json().data.prepared.psbtBase64).toBeTruthy();
    expect(JSON.stringify(prepared.json())).not.toContain(device.mnemonic);

    const hex = await signPreparedTransfer(device.mnemonic, prepared.json().data.prepared);
    expect(hex.length).toBeGreaterThan(100);
    const submitted = await app.inject({
      method: "POST",
      url: `/api/merchant/payouts/${prepared.json().data.id}/submit`,
      payload: { signedTxHex: hex },
    });
    expect(submitted.statusCode).toBe(200);
    expect(submitted.json().data.status).toBe("sent");
    expect(submitted.json().executed).toBe(true);
    expect(submitted.json().data.transferHash).toBe("a".repeat(64));
    expect(signedHex).toBe(hex);
    expect(readFileSync(tachiMerchantVaultFile(), "utf8")).not.toContain(device.mnemonic);
  });
});
