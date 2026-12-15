import { describe, expect, it } from "vitest";
import { payInstantPoolView, type PayInstantPool } from "./pay-instant-pool";

function pool(overrides: Partial<PayInstantPool> = {}): PayInstantPool {
  return {
    vaultPresent: true,
    usableSats: "33996",
    thresholdSats: "20000",
    low: false,
    needsTopUp: false,
    topUpStatus: "complete",
    ...overrides,
  };
}

describe("payInstantPoolView", () => {
  it("labels a healthy pool as demo money and estimates payments left", () => {
    const view = payInstantPoolView(pool());
    expect(view?.state).toBe("ok");
    expect(view?.headline).toContain("33,996 sats usable");
    expect(view?.detail).toContain("shared demo pool, not the customer wallet");
    expect(view?.detail).toContain("About 6 more 5,000-sat invoices");
  });

  it("warns when the pool is low and says refunds do not refill it", () => {
    const view = payInstantPoolView(pool({ usableSats: "14999", low: true }));
    expect(view?.state).toBe("low");
    expect(view?.headline).toContain("pool is low");
    expect(view?.detail).toContain("about 2 more 5,000-sat invoices");
    expect(view?.detail).toContain("refunds do not refill it");
    expect(view?.detail).toContain("only deposits once the current pool VTXO is spent");
  });

  it("calls an empty pool empty and points at the admin top-up", () => {
    const view = payInstantPoolView(pool({ usableSats: "0", low: true, needsTopUp: true }));
    expect(view?.state).toBe("empty");
    expect(view?.detail).toContain("cannot pay right now");
    expect(view?.detail).toContain("50,000 sats");
  });

  it("says a top-up is already running instead of asking for another", () => {
    const view = payInstantPoolView(pool({ usableSats: "0", low: true, needsTopUp: true, topUpStatus: "running" }));
    expect(view?.detail).toContain("A top-up is running");
  });

  it("renders nothing without a vault or a balance", () => {
    expect(payInstantPoolView(null)).toBeNull();
    expect(payInstantPoolView(undefined)).toBeNull();
    expect(payInstantPoolView(pool({ vaultPresent: false, usableSats: null }))).toBeNull();
    expect(payInstantPoolView(pool({ usableSats: "not-a-number" }))).toBeNull();
  });
});
