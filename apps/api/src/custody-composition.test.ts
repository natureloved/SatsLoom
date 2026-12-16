import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import * as ecc from "@bitcoinerlab/secp256k1";
import { buildTachiTxDeposit, encodeTachiTx, signTachiTx, vtxoIdFromDeposit } from "@tachibtc/taurus-vault-core";
import { connectSeed, getWalletNetwork } from "@tachibtc/taurus-wallet-aggregator/browser";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { app } from "./server.js";
import { addExtraCredit, resetCommerce, spentVtxoIds } from "./commerce.ts";
import {
  clearMerchantVault,
  connectMerchantPublicKey,
  ensureMerchantVault,
  setTachiMerchantVaultAdapterFactory,
} from "./tachi-merchant-vault.ts";
import {
  CUSTOMER_VAULT_ADDRESS,
  clearCustomerVault,
  restoreCustomerVault,
  setTachiCustomerVaultAdapterFactory,
} from "./tachi-customer-vault.ts";
import { clearTachiPayInstantPayments, getTachiPayInstantPayment } from "./tachi-pay-instant.ts";
import { clearTachiPayVaultPayments, getTachiPayVaultPayment } from "./tachi-pay-vault.ts";
import {
  setDepositRegistrationPreparer,
  setDepositRegistrationSubmitter,
  setDepositScanner,
  setOwnerVtxoLister,
  setVaultAddressDeriver,
  vtxoIdFromSignedDepositHex,
} from "./deposit-registration.ts";
import { buildUnsignedTransfer, setFeeEstimator, setTransferPreparer, setTransferSubmitter } from "./payout-prepare.ts";
import { createDeviceKey, signDepositRegistration, signPreparedTransfer } from "../../web/src/lib/merchant-signer.ts";
import type { TachiAdapter } from "@satsloom/tachi-adapter";

let dir: string;
const DERIVED_ADDRESS = "tb1pownkeyvaultaddress000000000000000000000000000000000000000";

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
  dir = mkdtempSync(join(tmpdir(), "satsloom-custody2-"));
  process.env.SATSLOOM_TACHI_FUND_ENABLED = "true";
  process.env.SATSLOOM_TACHI_MERCHANT_VAULT_FILE = join(dir, "merchant.json");
  process.env.SATSLOOM_TACHI_CUSTOMER_VAULT_FILE = join(dir, "customer.json");
  process.env.SATSLOOM_TACHI_INSTANT_PAYMENTS_DIR = join(dir, "instant");
  process.env.SATSLOOM_TACHI_PAY_VAULT_PAYMENTS_DIR = join(dir, "vault-payments");
  process.env.SATSLOOM_TACHI_PAY_VAULT_POLL_MS = "10";
  process.env.SATSLOOM_TACHI_PAY_VAULT_DEADLINE_MS = "5000";
  clearMerchantVault();
  clearCustomerVault();
  clearTachiPayInstantPayments();
  clearTachiPayVaultPayments();
  resetCommerce();
  setFeeEstimator(async () => 1n);
});

afterEach(() => {
  setTachiMerchantVaultAdapterFactory(null);
  setTachiCustomerVaultAdapterFactory(null);
  setVaultAddressDeriver(null);
  setDepositScanner(null);
  setOwnerVtxoLister(null);
  setDepositRegistrationPreparer(null);
  setDepositRegistrationSubmitter(null);
  setTransferPreparer(null);
  setTransferSubmitter(null);
  setFeeEstimator(null);
  clearMerchantVault();
  clearCustomerVault();
  clearTachiPayInstantPayments();
  clearTachiPayVaultPayments();
  resetCommerce();
  delete process.env.SATSLOOM_TACHI_FUND_ENABLED;
  rmSync(dir, { recursive: true, force: true });
});

async function waitFor<T>(read: () => T | null | undefined, done: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 200; i += 1) {
    const value = read();
    if (value && done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("timed out waiting");
}

async function createInvoice(amountSats: string): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/invoices", payload: { amountSats, memo: "custody composition" } });
  expect(res.statusCode).toBe(200);
  return res.json().data.id as string;
}

describe("merchant-signed deposit registration protocol", () => {
  it("derives the same VTXO id from signed hex as the SDK derives from the envelope", async () => {
    const device = createDeviceKey();
    const prepared = {
      network: "signet" as const,
      merchantXOnlyKey: device.xOnlyKey,
      amountSats: "5000",
      feeSats: "1",
      nonce: "7",
      vaultAddress: DERIVED_ADDRESS,
    };
    const hex = await signDepositRegistration(device.mnemonic, prepared);
    // Independent SDK path: build + sign the same envelope here.
    const { keystore } = connectSeed(device.mnemonic, getWalletNetwork("signet"));
    try {
      const draft = buildTachiTxDeposit({
        userXOnly: Buffer.from(device.xOnlyKey, "hex"),
        amountSats: 5000n,
        nonce: 7n,
        feeSats: 1n,
      });
      const signed = await signTachiTx(draft, keystore.signerFor(false, 0));
      expect(vtxoIdFromSignedDepositHex(Buffer.from(encodeTachiTx(signed)).toString("hex")))
        .toBe(vtxoIdFromDeposit(signed).toString("hex"));
      // The browser signer produces a valid signed envelope for the
      // same fields (signature bytes differ: Schnorr aux randomness).
      expect(hex.length).toBe(Buffer.from(encodeTachiTx(signed)).toString("hex").length);
      expect(vtxoIdFromSignedDepositHex(hex)).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      keystore.lock();
    }
    await expect(signDepositRegistration(createDeviceKey().mnemonic, prepared))
      .rejects.toThrow(/different key/);
  });
});

describe("own-key pay-to-vault", () => {
  it("watches the derived address, pauses for the merchant signature, then settles", async () => {
    const device = createDeviceKey();
    connectMerchantPublicKey(device.xOnlyKey);
    setVaultAddressDeriver(async (xOnlyKey) => {
      expect(xOnlyKey).toBe(device.xOnlyKey);
      return { vaultAddress: DERIVED_ADDRESS, nodePubkeys: nodeKeys(), threshold: 5, csvBlocks: 1008 };
    });
    setDepositScanner(async (address) => {
      expect(address).toBe(DERIVED_ADDRESS);
      return [{ txid: "b".repeat(64), vout: 2, amountSats: 6000n }];
    });
    setOwnerVtxoLister(async () => []);
    setDepositRegistrationPreparer(async (input) => ({
      network: "signet",
      merchantXOnlyKey: input.merchantXOnlyKey,
      amountSats: input.amountSats.toString(),
      feeSats: "1",
      nonce: "3",
      vaultAddress: input.vaultAddress,
    }));
    let submittedHex = "";
    setDepositRegistrationSubmitter(async (hex, prepared) => {
      submittedHex = hex;
      expect(prepared.merchantXOnlyKey).toBe(device.xOnlyKey);
      expect(prepared.amountSats).toBe("6000");
      return {
        broadcastHash: "c".repeat(64),
        explorerUrl: `https://signet.tachibtcscan.com/tx/${"c".repeat(64)}`,
        vtxoId: vtxoIdFromSignedDepositHex(hex),
        feeSats: "1",
      };
    });

    const invoiceId = await createInvoice("6000");
    const view = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(view.json().data.merchantCustody).toBe("merchant");
    expect(view.json().data.payVault).toEqual({ available: true, merchantMustSignRegistration: true });

    const started = await app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-vault`, payload: {} });
    expect(started.statusCode).toBe(202);
    expect(started.json().data.vaultAddress).toBe(DERIVED_ADDRESS);
    expect(started.json().data.custody).toBe("merchant");
    const paymentId = started.json().data.id as string;

    const paused = await waitFor(
      () => getTachiPayVaultPayment(paymentId),
      (payment) => payment.stage === "awaiting-merchant-signature" || payment.status === "failed",
    );
    expect(paused.stage).toBe("awaiting-merchant-signature");
    expect(paused.deposit?.txid).toBe("b".repeat(64));
    expect(paused.depositVout).toBe(2);
    // Not paid until the merchant signs.
    const unpaid = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(unpaid.json().data.merchantStatus).not.toBe("Settled");

    const listed = await app.inject({ method: "GET", url: "/api/merchant/deposit-registrations" });
    expect(listed.json().data.registrations.map((row: any) => row.paymentId)).toEqual([paymentId]);

    const preparedRes = await app.inject({ method: "POST", url: `/api/merchant/deposit-registrations/${paymentId}/prepare`, payload: {} });
    expect(preparedRes.statusCode).toBe(200);
    expect(JSON.stringify(preparedRes.json())).not.toContain(device.mnemonic);
    const signedTxHex = await signDepositRegistration(device.mnemonic, preparedRes.json().data.prepared);
    const submitted = await app.inject({
      method: "POST",
      url: `/api/merchant/deposit-registrations/${paymentId}/submit`,
      payload: { signedTxHex, prepared: preparedRes.json().data.prepared },
    });
    expect(submitted.statusCode).toBe(200);
    expect(submittedHex).toBe(signedTxHex);
    expect(getTachiPayVaultPayment(paymentId)?.status).toBe("paid");
    const settled = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(settled.json().data.merchantStatus).toBe("Settled");
    expect(settled.json().data.settlement.routeId).toBe("tachi-pay-vault");

    // The settled deposit is a spendable credit: refund needs the
    // customer's key, then prepares a client-signed transfer.
    const noKey = await app.inject({ method: "POST", url: `/api/invoices/${invoiceId}/refund`, payload: {} });
    expect(noKey.statusCode).toBe(409);
    expect(noKey.json().error).toMatch(/x-only public key/);
    expect(noKey.json().executed).toBe(false);
  });
});

describe("own-key refund", () => {
  it("prepares, signs on device, and submits an instant-payment refund", async () => {
    const device = createDeviceKey();
    connectMerchantPublicKey(device.xOnlyKey);
    const customerXOnly = "a".repeat(64);
    setTachiCustomerVaultAdapterFactory(() => ({
      createVault: async () => ({ id: CUSTOMER_VAULT_ADDRESS, address: CUSTOMER_VAULT_ADDRESS }),
      getExplorerUrl: (hash: string) => `https://signet.tachibtcscan.com/tx/${hash}`,
      getVaultXOnlyKey: () => customerXOnly,
      transferToMerchantVault: async () => ({
        transferHash: "c".repeat(64),
        merchantVtxoId: "d".repeat(64),
        changeVtxoId: null,
        changeVout: null,
        epoch: 9,
        feeSats: 1n,
        inputVtxoId: "b".repeat(64),
      }),
    }) as unknown as TachiAdapter);
    const now = new Date().toISOString();
    writeFileSync(join(dir, "customer.json"), JSON.stringify({
      version: 1,
      vault: { vaultAddress: CUSTOMER_VAULT_ADDRESS, fundingAddress: null, network: "signet", explorerUrl: "https://signet.tachibtcscan.com", createdAt: now, updatedAt: now },
      mnemonic: "customer words stay put",
      vaultId: CUSTOMER_VAULT_ADDRESS,
      funding: { txid: "e".repeat(64), vout: 0, vtxoId: "b".repeat(64), amountSats: "50000" },
      topUp: null,
    }), { mode: 0o600 });
    await restoreCustomerVault();
    // Fee cover: the payment VTXO holds exactly the invoice amount.
    const feeCredit = { vtxoId: randomBytes(32).toString("hex"), fundingTxid: randomBytes(32).toString("hex"), fundingVout: 1, amountSats: "2000" };
    addExtraCredit(feeCredit);

    const invoiceId = await createInvoice("5000");
    const started = await app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-instant`, payload: {} });
    expect(started.statusCode).toBe(202);
    await waitFor(() => getTachiPayInstantPayment(started.json().data.id), (payment) => payment.status === "paid" || payment.status === "failed");
    expect(getTachiPayInstantPayment(started.json().data.id)?.status).toBe("paid");

    const nodes = nodeKeys();
    setTransferPreparer(async (input) => {
      expect(input.destinationXOnly).toBe(customerXOnly);
      expect(input.merchantXOnlyKey).toBe(device.xOnlyKey);
      const [first, ...rest] = input.credits;
      return buildUnsignedTransfer({
        merchantXOnlyKey: input.merchantXOnlyKey,
        destinationXOnly: input.destinationXOnly,
        amountSats: input.amountSats,
        feeSats: input.feeSats ?? 1n,
        nonce: 11n,
        funding: { txid: first.fundingTxid, vout: first.fundingVout, valueSats: BigInt(first.amountSats), vtxoId: first.vtxoId },
        extraFunding: rest.map((credit) => ({ txid: credit.fundingTxid, vout: credit.fundingVout, valueSats: BigInt(credit.amountSats), vtxoId: credit.vtxoId })),
        nodePubkeys: nodes,
        threshold: 5,
      });
    });
    setTransferSubmitter(async (hex, prepared) => {
      expect(hex.length).toBeGreaterThan(100);
      expect(prepared.destinationXOnly).toBe(customerXOnly);
      return { transferHash: "1".repeat(64), explorerUrl: `https://signet.tachibtcscan.com/tx/${"1".repeat(64)}`, feeSats: prepared.feeSats };
    });

    const preparedRes = await app.inject({ method: "POST", url: `/api/invoices/${invoiceId}/refund`, payload: {} });
    expect(preparedRes.statusCode).toBe(200);
    expect(preparedRes.json().executed).toBe(false);
    expect(preparedRes.json().data.status).toBe("awaiting-signature");
    expect(preparedRes.json().data.destinationXOnly).toBe(customerXOnly);
    expect(JSON.stringify(preparedRes.json())).not.toContain(device.mnemonic);
    const stillPaid = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(stillPaid.json().data.merchantStatus).toBe("Settled");

    const signedTxHex = await signPreparedTransfer(device.mnemonic, preparedRes.json().data.prepared);
    const submitted = await app.inject({
      method: "POST",
      url: `/api/invoices/${invoiceId}/refund/submit`,
      payload: { signedTxHex },
    });
    expect(submitted.statusCode).toBe(200);
    expect(submitted.json().executed).toBe(true);
    expect(submitted.json().data.status).toBe("refunded");
    expect(spentVtxoIds().has("d".repeat(64))).toBe(true);
    const after = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(after.json().data.merchantStatus).toBe("Refunded");

    const again = await app.inject({ method: "POST", url: `/api/invoices/${invoiceId}/refund`, payload: {} });
    expect(again.json().idempotent).toBe(true);
  });
});

describe("pay-to-vault refund to a supplied customer key (demo custody)", () => {
  it("executes the ledger refund once the customer key is entered", async () => {
    const customerXOnly = "f".repeat(64);
    let refundRecipient = "";
    setTachiMerchantVaultAdapterFactory(() => ({
      network: "signet",
      getExplorerUrl: (txid: string) => `https://signet.tachibtcscan.com/tx/${txid}`,
      createVault: async () => ({ id: "tb1p_stub_merchant_vault", address: "tb1p_stub_merchant_vault", csvDelay: 1008 }),
      getFundingAddress: () => "tb1q_stub_merchant_funding",
      getVaultXOnlyKey: () => "9".repeat(64),
      estimateTransferFeeSats: async () => 1n,
      listUnspentVtxos: async () => [],
      listConfirmedVaultDeposits: async () => [{ txid: "b".repeat(64), vout: 1, amountSats: 10_000n }],
      registerDeposit: async () => ({ broadcastHash: "c".repeat(64), vtxoId: "d".repeat(64), vtxo: {}, feeSats: 1n }),
      transferToXOnlyKey: async (args: { recipientXOnlyHex: string; inputs?: Array<{ vtxoId: string }> }) => {
        refundRecipient = args.recipientXOnlyHex;
        expect(args.inputs?.map((entry) => entry.vtxoId)).toContain("d".repeat(64));
        return {
          transferHash: "1".repeat(64),
          recipientVtxoId: "2".repeat(64),
          changeVtxoId: "3".repeat(64),
          changeVout: 1,
          epoch: 12,
          feeSats: 1n,
          inputVtxoId: "d".repeat(64),
          inputVtxoIds: args.inputs?.map((entry) => entry.vtxoId) ?? [],
        };
      },
    }) as unknown as TachiAdapter);
    await ensureMerchantVault();
    addExtraCredit({ vtxoId: "7".repeat(64), fundingTxid: "8".repeat(64), fundingVout: 1, amountSats: "2000" });

    const invoiceId = await createInvoice("10000");
    const started = await app.inject({ method: "POST", url: `/api/tachi/invoices/${invoiceId}/pay-vault`, payload: {} });
    expect(started.statusCode).toBe(202);
    await waitFor(() => getTachiPayVaultPayment(started.json().data.id), (payment) => payment.status === "paid" || payment.status === "failed");
    expect(getTachiPayVaultPayment(started.json().data.id)?.status).toBe("paid");

    const refund = await app.inject({
      method: "POST",
      url: `/api/invoices/${invoiceId}/refund`,
      payload: { destinationXOnly: customerXOnly },
    });
    expect(refund.statusCode).toBe(200);
    expect(refund.json().executed).toBe(true);
    expect(refundRecipient).toBe(customerXOnly);
    const after = await app.inject({ method: "GET", url: `/api/invoices/${invoiceId}` });
    expect(after.json().data.merchantStatus).toBe("Refunded");
  });
});
