import { describe, expect, it } from "vitest";
import type { TachiCredit } from "@satsloom/domain";
import { selectCredits } from "./merchant-payout.ts";
import { buildUnsignedTransfer } from "./payout-prepare.ts";
import { createDeviceKey } from "../../web/src/lib/merchant-signer.ts";
import * as ecc from "@bitcoinerlab/secp256k1";
import { randomBytes } from "node:crypto";

function credit(id: string, amountSats: string): TachiCredit {
  return {
    rail: "tachi-pay-instant",
    vtxoId: id.repeat(64).slice(0, 64),
    fundingTxid: "f".repeat(64),
    fundingVout: 0,
    amountSats,
  } as TachiCredit;
}

describe("coin selection", () => {
  it("combines the recorded VTXO with others when it holds exactly the amount", () => {
    const recorded = credit("a", "1000");
    const other = credit("b", "21000");
    const selected = selectCredits([recorded, other], 1000n, 1n, recorded.vtxoId);
    expect(selected?.map((entry) => entry.vtxoId)).toEqual([recorded.vtxoId, other.vtxoId]);
  });

  it("prefers a single best-fit VTXO for payouts", () => {
    const small = credit("a", "1500");
    const large = credit("b", "50000");
    const selected = selectCredits([large, small], 1000n, 1n);
    // 1,500 covers amount + fee but change would be dust, so the
    // large VTXO alone is the clean single input.
    expect(selected?.map((entry) => entry.vtxoId)).toEqual([large.vtxoId]);
  });

  it("combines smallest first when no single VTXO covers amount plus fee", () => {
    const a = credit("a", "600");
    const b = credit("b", "700");
    const c = credit("c", "900");
    const selected = selectCredits([c, a, b], 1000n, 1n);
    expect(selected?.map((entry) => entry.vtxoId)).toEqual([a.vtxoId, b.vtxoId, c.vtxoId]);
  });

  it("selects a non-dust set at a 1,000-sat fee, not fee = 1", () => {
    // Audit proof: amount 1,000, credits [2,500, 5,000], fee 1,000. The
    // 2,500 VTXO alone would leave 500 sats of dust change and be rejected
    // downstream; selection must return a set whose change at the real
    // fee is 0 or at least the 1,000-sat dust floor.
    const small = credit("a", "2500");
    const large = credit("b", "5000");
    const selected = selectCredits([small, large], 1000n, 1000n);
    expect(selected).not.toBeNull();
    const sum = selected!.reduce((total, entry) => total + BigInt(entry.amountSats), 0n);
    const change = sum - 1000n - 1000n;
    expect(change === 0n || change >= 1000n).toBe(true);
    expect(selected!.map((entry) => entry.vtxoId)).toEqual([large.vtxoId]);
  });

  it("returns null at a 1,000-sat fee when the total is below amount plus fee", () => {
    expect(selectCredits([credit("a", "1500")], 1000n, 1000n)).toBeNull();
  });

  it("returns null when every covering set would leave dust change at the real fee", () => {
    // Single 2,500 VTXO, amount 1,000, fee 1,000: covers, but the 500-sat
    // change is dust and there is nothing else to combine.
    expect(selectCredits([credit("a", "2500")], 1000n, 1000n)).toBeNull();
  });

  it("keeps adding smallest VTXOs until change clears dust at the real fee", () => {
    // Refund shape: recorded 1,000 + 1,500 sums to 2,500, leaving 500 dust
    // at fee 1,000; the 5,000 VTXO must be combined too.
    const recorded = credit("a", "1000");
    const mid = credit("b", "1500");
    const large = credit("c", "5000");
    const selected = selectCredits([recorded, mid, large], 1000n, 1000n, recorded.vtxoId);
    expect(selected?.map((entry) => entry.vtxoId)).toEqual([recorded.vtxoId, mid.vtxoId, large.vtxoId]);
  });

  it("returns null when the total cannot cover amount plus fee", () => {
    expect(selectCredits([credit("a", "1000")], 1000n, 1n, "a".repeat(64))).toBeNull();
    expect(selectCredits([credit("a", "500")], 1000n, 1n)).toBeNull();
    expect(selectCredits([], 1000n, 1n)).toBeNull();
  });

  it("never counts one VTXO twice when it is both the recorded credit and an extra credit", () => {
    // Multi-deposit settlement: the largest deposit is the invoice's
    // recorded credit and also an extra credit, so merged candidate
    // lists carry it twice. 600 + 400 funds 999 + 1 fee exactly; a
    // duplicated 600 must not make 1,199 + 1 fee look funded.
    const largest = credit("a", "600");
    const topUp = credit("b", "400");
    const selected = selectCredits([largest, largest, topUp], 999n, 1n);
    expect(selected?.map((entry) => entry.vtxoId)).toEqual([topUp.vtxoId, largest.vtxoId]);
    expect(selectCredits([largest, largest, topUp], 1199n, 1n)).toBeNull();
    expect(selectCredits([largest, largest], 999n, 1n, largest.vtxoId)).toBeNull();
  });

  it("builds a multi-input unsigned transfer for client signing", async () => {
    const merchant = createDeviceKey();
    const destination = createDeviceKey();
    const nodeKeys: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      let secret: Buffer;
      do {
        secret = randomBytes(32);
      } while (!ecc.isPrivate(secret));
      nodeKeys.push(Buffer.from(ecc.pointFromScalar(secret, true)!).toString("hex"));
    }
    const prepared = await buildUnsignedTransfer({
      merchantXOnlyKey: merchant.xOnlyKey,
      destinationXOnly: destination.xOnlyKey,
      amountSats: 1000n,
      feeSats: 1n,
      nonce: 7n,
      funding: { txid: "a".repeat(64), vout: 0, valueSats: 1000n, vtxoId: "b".repeat(64) },
      extraFunding: [{ txid: "c".repeat(64), vout: 1, valueSats: 21000n, vtxoId: "d".repeat(64) }],
      nodePubkeys: nodeKeys,
      threshold: 5,
    });
    expect(prepared.inputVtxoIds).toEqual(["b".repeat(64), "d".repeat(64)]);
    expect(prepared.inputs).toHaveLength(2);
    expect(prepared.changeSats).toBe("20999");
    expect(prepared.outputs).toHaveLength(2);
  });
});
