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
    const selected = selectCredits([recorded, other], 1000n, recorded.vtxoId);
    expect(selected?.map((entry) => entry.vtxoId)).toEqual([recorded.vtxoId, other.vtxoId]);
  });

  it("prefers a single best-fit VTXO for payouts", () => {
    const small = credit("a", "1500");
    const large = credit("b", "50000");
    const selected = selectCredits([large, small], 1000n);
    // 1,500 covers amount + fee allowance but change would be dust, so the
    // large VTXO alone is the clean single input.
    expect(selected?.map((entry) => entry.vtxoId)).toEqual([large.vtxoId]);
  });

  it("combines smallest first when no single VTXO covers amount plus fee", () => {
    const a = credit("a", "600");
    const b = credit("b", "700");
    const c = credit("c", "900");
    const selected = selectCredits([c, a, b], 1000n);
    expect(selected?.map((entry) => entry.vtxoId)).toEqual([a.vtxoId, b.vtxoId, c.vtxoId]);
  });

  it("returns null when the total cannot cover amount plus fee", () => {
    expect(selectCredits([credit("a", "1000")], 1000n, "a".repeat(64))).toBeNull();
    expect(selectCredits([credit("a", "500")], 1000n)).toBeNull();
    expect(selectCredits([], 1000n)).toBeNull();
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
