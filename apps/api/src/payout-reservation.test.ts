import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import * as ecc from "@bitcoinerlab/secp256k1";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { app } from "./server.js";
import {
  addExtraCredit,
  extraCredits,
  getMerchantPayout,
  listMerchantPayouts,
  loadCommerce,
  releaseVtxoReservation,
  reserveVtxo,
  reservedVtxoIds,
  resetCommerce,
  spentVtxoIds,
  sweepExpiredPayoutReservations,
  updateMerchantPayout,
} from "./commerce.ts";
import { clearMerchantVault, connectMerchantPublicKey } from "./tachi-merchant-vault.ts";
import { buildUnsignedTransfer, setFeeEstimator, setTransferPreparer, setTransferSubmitter } from "./payout-prepare.ts";
import { createDeviceKey } from "../../web/src/lib/merchant-signer.ts";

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

function seedCredit(amountSats = "5000") {
  const credit = {
    vtxoId: randomBytes(32).toString("hex"),
    fundingTxid: randomBytes(32).toString("hex"),
    fundingVout: 0,
    amountSats,
  };
  addExtraCredit(credit);
  return credit;
}

function stubPreparer(deviceXOnly: string, destinationXOnly: string, delayMs = 0) {
  const nodes = nodeKeys();
  setTransferPreparer(async (input) => {
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const credit = input.credits[0];
    if (!credit) throw new Error("No received instant payment is large enough.");
    return buildUnsignedTransfer({
      merchantXOnlyKey: deviceXOnly,
      destinationXOnly,
      amountSats: input.amountSats,
      feeSats: 1n,
      nonce: 4n,
      funding: {
        txid: credit.fundingTxid,
        vout: credit.fundingVout,
        valueSats: BigInt(credit.amountSats),
        vtxoId: credit.vtxoId,
      },
      nodePubkeys: nodes,
      threshold: 5,
    });
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "satsloom-reservation-"));
  process.env.SATSLOOM_TACHI_MERCHANT_VAULT_FILE = join(dir, "merchant.json");
  delete process.env.SATSLOOM_COMMERCE_FILE;
  clearMerchantVault();
  resetCommerce();
  setTransferPreparer(null);
  setTransferSubmitter(null);
  setFeeEstimator(async () => 1n);
});

afterEach(() => {
  setTransferPreparer(null);
  setTransferSubmitter(null);
  setFeeEstimator(null);
  clearMerchantVault();
  resetCommerce();
  process.env = { ...ORIGINAL_ENV };
  rmSync(dir, { recursive: true, force: true });
});

describe("withdrawal VTXO reservation", () => {
  it("cannot prepare two concurrent withdrawals against the same input", async () => {
    const device = createDeviceKey();
    connectMerchantPublicKey(device.xOnlyKey);
    const destination = createDeviceKey();
    const credit = seedCredit();
    stubPreparer(device.xOnlyKey, destination.xOnlyKey, 60);

    const [first, second] = await Promise.all([
      app.inject({ method: "POST", url: "/api/merchant/payouts", payload: { amountSats: "1000", destination: destination.xOnlyKey } }),
      app.inject({ method: "POST", url: "/api/merchant/payouts", payload: { amountSats: "1000", destination: destination.xOnlyKey } }),
    ]);

    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
    const awaiting = listMerchantPayouts().filter((payout) => payout.status === "awaiting-signature");
    expect(awaiting).toHaveLength(1);
    expect(awaiting[0].prepared?.inputVtxoId).toBe(credit.vtxoId);
    expect(awaiting[0].reservationExpiresAt).toBeTruthy();
    expect(reservedVtxoIds().has(credit.vtxoId)).toBe(true);
  });

  it("releases the reservation when preparation fails", async () => {
    const device = createDeviceKey();
    connectMerchantPublicKey(device.xOnlyKey);
    const destination = createDeviceKey();
    seedCredit();
    let calls = 0;
    const nodes = nodeKeys();
    setTransferPreparer(async (input) => {
      calls += 1;
      if (calls === 1) throw new Error("daemon unavailable");
      const credit = input.credits[0];
      return buildUnsignedTransfer({
        merchantXOnlyKey: device.xOnlyKey,
        destinationXOnly: destination.xOnlyKey,
        amountSats: input.amountSats,
        feeSats: 1n,
        nonce: 4n,
        funding: { txid: credit.fundingTxid, vout: credit.fundingVout, valueSats: BigInt(credit.amountSats), vtxoId: credit.vtxoId },
        nodePubkeys: nodes,
        threshold: 5,
      });
    });

    const failed = await app.inject({ method: "POST", url: "/api/merchant/payouts", payload: { amountSats: "1000", destination: destination.xOnlyKey } });
    expect(failed.statusCode).toBe(409);
    const retried = await app.inject({ method: "POST", url: "/api/merchant/payouts", payload: { amountSats: "1000", destination: destination.xOnlyKey } });
    expect(retried.statusCode).toBe(200);
    expect(retried.json().data.status).toBe("awaiting-signature");
  });

  it("releases the reservation on cancel and refuses a second cancel", async () => {
    const device = createDeviceKey();
    connectMerchantPublicKey(device.xOnlyKey);
    const destination = createDeviceKey();
    const credit = seedCredit();
    stubPreparer(device.xOnlyKey, destination.xOnlyKey);

    const prepared = await app.inject({ method: "POST", url: "/api/merchant/payouts", payload: { amountSats: "1000", destination: destination.xOnlyKey } });
    expect(prepared.statusCode).toBe(200);
    const id = prepared.json().data.id;

    const cancelled = await app.inject({ method: "POST", url: `/api/merchant/payouts/${id}/cancel`, payload: {} });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json().data.status).toBe("cancelled");
    expect(reservedVtxoIds().has(credit.vtxoId)).toBe(false);

    const again = await app.inject({ method: "POST", url: `/api/merchant/payouts/${id}/cancel`, payload: {} });
    expect(again.statusCode).toBe(409);

    const reprepared = await app.inject({ method: "POST", url: "/api/merchant/payouts", payload: { amountSats: "1000", destination: destination.xOnlyKey } });
    expect(reprepared.statusCode).toBe(200);
    expect(reprepared.json().data.status).toBe("awaiting-signature");
  });

  it("expires an unsigned withdrawal and frees its input", async () => {
    const device = createDeviceKey();
    connectMerchantPublicKey(device.xOnlyKey);
    const destination = createDeviceKey();
    const credit = seedCredit();
    stubPreparer(device.xOnlyKey, destination.xOnlyKey);

    const prepared = await app.inject({ method: "POST", url: "/api/merchant/payouts", payload: { amountSats: "1000", destination: destination.xOnlyKey } });
    const id = prepared.json().data.id;
    updateMerchantPayout(id, { reservationExpiresAt: new Date(Date.now() - 1000).toISOString() });

    expect(getMerchantPayout(id)?.status).toBe("expired");
    expect(reservedVtxoIds().has(credit.vtxoId)).toBe(false);

    const submitted = await app.inject({
      method: "POST",
      url: `/api/merchant/payouts/${id}/submit`,
      payload: { signedTxHex: "ab".repeat(64) },
    });
    expect(submitted.statusCode).toBe(409);

    const reprepared = await app.inject({ method: "POST", url: "/api/merchant/payouts", payload: { amountSats: "1000", destination: destination.xOnlyKey } });
    expect(reprepared.statusCode).toBe(200);
    expect(reprepared.json().data.status).toBe("awaiting-signature");
  });


  it("refuses cancel and expiry during submit, then records spent input and change once", async () => {
    const device = createDeviceKey();
    connectMerchantPublicKey(device.xOnlyKey);
    const destination = createDeviceKey();
    const credit = seedCredit();
    stubPreparer(device.xOnlyKey, destination.xOnlyKey);
    const prepared = await app.inject({ method: "POST", url: "/api/merchant/payouts", payload: { amountSats: "1000", destination: destination.xOnlyKey } });
    const id = prepared.json().data.id;
    const change = {
      vtxoId: randomBytes(32).toString("hex"),
      fundingTxid: randomBytes(32).toString("hex"),
      fundingVout: 1,
      amountSats: "3999",
    };
    let calls = 0;
    let releaseSubmit!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSubmit = resolve; });
    setTransferSubmitter(async () => {
      calls += 1;
      await gate;
      return { transferHash: "ab".repeat(32), explorerUrl: "https://example.invalid/tx", feeSats: "1", change };
    });

    const submitting = app.inject({
      method: "POST",
      url: `/api/merchant/payouts/${id}/submit`,
      payload: { signedTxHex: "ab".repeat(64) },
    });
    for (let i = 0; i < 100 && calls === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(calls).toBe(1);
    expect(getMerchantPayout(id)?.status).toBe("submitting");

    // Even if the original signature window lapses mid-broadcast, neither
    // cancel nor the expiry sweep may free or mutate the claimed payout.
    updateMerchantPayout(id, { reservationExpiresAt: new Date(Date.now() - 1000).toISOString() });
    const cancelled = await app.inject({ method: "POST", url: `/api/merchant/payouts/${id}/cancel`, payload: {} });
    expect(cancelled.statusCode).toBe(409);
    sweepExpiredPayoutReservations();
    expect(getMerchantPayout(id)?.status).toBe("submitting");
    expect(getMerchantPayout(id)?.prepared?.inputVtxoId).toBe(credit.vtxoId);
    expect(reservedVtxoIds().has(credit.vtxoId)).toBe(true);

    releaseSubmit();
    const submitted = await submitting;
    expect(submitted.statusCode).toBe(200);
    expect(submitted.json().data.status).toBe("sent");
    expect(spentVtxoIds().has(credit.vtxoId)).toBe(true);
    expect(reservedVtxoIds().has(credit.vtxoId)).toBe(false);
    expect(extraCredits().filter((item) => item.vtxoId === change.vtxoId)).toHaveLength(1);
  });

  it("concurrent double-submit broadcasts and records change only once", async () => {
    const device = createDeviceKey();
    connectMerchantPublicKey(device.xOnlyKey);
    const destination = createDeviceKey();
    seedCredit();
    stubPreparer(device.xOnlyKey, destination.xOnlyKey);
    const prepared = await app.inject({ method: "POST", url: "/api/merchant/payouts", payload: { amountSats: "1000", destination: destination.xOnlyKey } });
    const id = prepared.json().data.id;
    const change = {
      vtxoId: randomBytes(32).toString("hex"),
      fundingTxid: randomBytes(32).toString("hex"),
      fundingVout: 1,
      amountSats: "3999",
    };
    let calls = 0;
    setTransferSubmitter(async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { transferHash: "cd".repeat(32), explorerUrl: "https://example.invalid/tx", feeSats: "1", change };
    });

    const [first, second] = await Promise.all([
      app.inject({ method: "POST", url: `/api/merchant/payouts/${id}/submit`, payload: { signedTxHex: "ab".repeat(64) } }),
      app.inject({ method: "POST", url: `/api/merchant/payouts/${id}/submit`, payload: { signedTxHex: "ab".repeat(64) } }),
    ]);

    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
    expect(calls).toBe(1);
    expect(listMerchantPayouts().filter((payout) => payout.id === id && payout.status === "sent")).toHaveLength(1);
    expect(extraCredits().filter((item) => item.vtxoId === change.vtxoId)).toHaveLength(1);
    // The credit recorder itself is idempotent by VTXO id.
    addExtraCredit(change);
    expect(extraCredits().filter((item) => item.vtxoId === change.vtxoId)).toHaveLength(1);
  });

  it("keeps the input held after an ambiguous submit failure until retry succeeds", async () => {
    const device = createDeviceKey();
    connectMerchantPublicKey(device.xOnlyKey);
    const destination = createDeviceKey();
    const credit = seedCredit();
    stubPreparer(device.xOnlyKey, destination.xOnlyKey);
    const prepared = await app.inject({ method: "POST", url: "/api/merchant/payouts", payload: { amountSats: "1000", destination: destination.xOnlyKey } });
    const id = prepared.json().data.id;
    let calls = 0;
    setTransferSubmitter(async () => {
      calls += 1;
      if (calls === 1) throw new Error("daemon timeout");
      return { transferHash: "ef".repeat(32), explorerUrl: "https://example.invalid/tx", feeSats: "1" };
    });

    const failed = await app.inject({ method: "POST", url: `/api/merchant/payouts/${id}/submit`, payload: { signedTxHex: "ab".repeat(64) } });
    expect(failed.statusCode).toBe(409);
    expect(getMerchantPayout(id)?.status).toBe("awaiting-signature");
    expect(getMerchantPayout(id)?.submissionUncertain).toBe(true);
    expect(reservedVtxoIds().has(credit.vtxoId)).toBe(true);

    const cancelled = await app.inject({ method: "POST", url: `/api/merchant/payouts/${id}/cancel`, payload: {} });
    expect(cancelled.statusCode).toBe(409);
    expect(reservedVtxoIds().has(credit.vtxoId)).toBe(true);

    const retried = await app.inject({ method: "POST", url: `/api/merchant/payouts/${id}/submit`, payload: { signedTxHex: "ab".repeat(64) } });
    expect(retried.statusCode).toBe(200);
    expect(retried.json().data.status).toBe("sent");
    expect(spentVtxoIds().has(credit.vtxoId)).toBe(true);
  });

  it("reservation is exclusive, releasable, expiring, and survives a reload", () => {
    process.env.SATSLOOM_COMMERCE_FILE = join(dir, "commerce.json");
    const vtxoId = randomBytes(32).toString("hex");
    const t0 = Date.now();
    const token = reserveVtxo(vtxoId, "prepare", 60_000, t0);
    expect(token).toBeTruthy();
    expect(reserveVtxo(vtxoId, "prepare", 60_000, t0)).toBeNull();

    // Restart: wipe memory, reload from the persisted document.
    resetCommerce();
    loadCommerce();
    expect(reservedVtxoIds(t0 + 1000).has(vtxoId)).toBe(true);
    expect(reserveVtxo(vtxoId, "prepare", 60_000, t0 + 1000)).toBeNull();

    // Expiry frees it; a fresh reservation can then be released by token.
    expect(reservedVtxoIds(t0 + 61_000).has(vtxoId)).toBe(false);
    const second = reserveVtxo(vtxoId, "prepare", 60_000, t0 + 61_000);
    expect(second).toBeTruthy();
    expect(releaseVtxoReservation(second!)).toBe(true);
    expect(reservedVtxoIds(t0 + 62_000).has(vtxoId)).toBe(false);
  });

  it("reserves every input when a withdrawal combines VTXOs", async () => {
    const device = createDeviceKey();
    connectMerchantPublicKey(device.xOnlyKey);
    const destination = createDeviceKey();
    const first = seedCredit("600");
    const second = seedCredit("1500");
    const nodes = nodeKeys();
    setTransferPreparer(async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      const [head, ...rest] = input.credits;
      return buildUnsignedTransfer({
        merchantXOnlyKey: device.xOnlyKey,
        destinationXOnly: destination.xOnlyKey,
        amountSats: input.amountSats,
        feeSats: 1n,
        nonce: 4n,
        funding: { txid: head.fundingTxid, vout: head.fundingVout, valueSats: BigInt(head.amountSats), vtxoId: head.vtxoId },
        extraFunding: rest.map((credit) => ({
          txid: credit.fundingTxid,
          vout: credit.fundingVout,
          valueSats: BigInt(credit.amountSats),
          vtxoId: credit.vtxoId,
        })),
        nodePubkeys: nodes,
        threshold: 5,
      });
    });

    const [a, b] = await Promise.all([
      app.inject({ method: "POST", url: "/api/merchant/payouts", payload: { amountSats: "1000", destination: destination.xOnlyKey } }),
      app.inject({ method: "POST", url: "/api/merchant/payouts", payload: { amountSats: "1000", destination: destination.xOnlyKey } }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    const awaiting = listMerchantPayouts().filter((payout) => payout.status === "awaiting-signature");
    expect(awaiting).toHaveLength(1);
    expect(new Set(awaiting[0].prepared?.inputVtxoIds)).toEqual(new Set([first.vtxoId, second.vtxoId]));
    expect(reservedVtxoIds().has(first.vtxoId)).toBe(true);
    expect(reservedVtxoIds().has(second.vtxoId)).toBe(true);
  });
});
