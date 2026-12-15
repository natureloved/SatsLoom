import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  RECEIPT_BEAD_COUNT,
  RECEIPT_MOTION_MS,
  RECEIPT_PAID_AT_MS,
  ReceiptVaultMotion,
  receiptBeadSpec,
  receiptVaultFrameAt,
} from "./ReceiptVaultMotion";

describe("ReceiptVaultMotion (bead rain into the vault)", () => {
  it("renders the settled final frame statically: vault filled and sealed, check drawn, beads gone", () => {
    const html = renderToStaticMarkup(<ReceiptVaultMotion />);
    expect(html).toContain('class="co-bead-rain"');
    expect(html).toContain('data-receipt-motion="settled"');
    expect(html).toContain('viewBox="0 0 320 204"');
    // Sixteen rain beads plus the seal bead.
    expect(html.match(/class="rv-bead"/g)).toHaveLength(RECEIPT_BEAD_COUNT);
    expect(html).toContain("rv-seal");
    expect(html).toContain("rv-check");
    expect(html).toContain("rv-vault-body");
  });

  it("starts empty and hidden, rains mid-way, and settles calm by the end", () => {
    const start = receiptVaultFrameAt(0);
    expect(start.guidesOpacity).toBeCloseTo(0.22);
    expect(start.fillY).toBe(188);
    expect(start.sealOpacity).toBe(0);
    expect(start.checkOpacity).toBe(0);
    expect(start.beads.every((b) => b.opacity === 0)).toBe(true);

    const mid = receiptVaultFrameAt(1000);
    expect(mid.beads.some((b) => b.opacity > 0 && b.y > -14 && b.y < 110)).toBe(true);
    expect(mid.fillY).toBeLessThan(188);
    expect(mid.fillY).toBeGreaterThan(140);

    const end = receiptVaultFrameAt(RECEIPT_MOTION_MS);
    expect(end.guidesOpacity).toBe(0);
    expect(end.fillY).toBe(140);
    expect(end.fillOpacity).toBeCloseTo(0.8);
    expect(end.sealScale).toBeCloseTo(1);
    expect(end.sealOpacity).toBe(1);
    expect(end.checkOpacity).toBe(1);
    expect(end.checkDashOffset).toBe(0);
    expect(end.pulseOpacity).toBe(0);
    expect(end.glowOpacity).toBeCloseTo(0);
    expect(end.beads.every((b) => b.opacity === 0)).toBe(true);
    expect(end.sparks.every((s) => s.opacity === 0)).toBe(true);
  });

  it("lands every bead before the slot seals, and Paid rises before the seal completes", () => {
    for (let i = 0; i < RECEIPT_BEAD_COUNT; i++) {
      expect(receiptBeadSpec(i).land).toBeLessThan(1920);
    }
    expect(RECEIPT_PAID_AT_MS).toBeLessThan(1920);
    expect(RECEIPT_MOTION_MS).toBeGreaterThanOrEqual(2700);
    expect(RECEIPT_MOTION_MS).toBeLessThanOrEqual(3000);
    // The check only starts drawing once the seal is under way.
    expect(receiptVaultFrameAt(2000).checkOpacity).toBe(0);
    expect(receiptVaultFrameAt(2300).checkOpacity).toBe(1);
    expect(receiptVaultFrameAt(2300).checkDashOffset).toBeGreaterThan(0);
  });

  it("funnels beads toward the slot centre with a squash on landing", () => {
    const spec = receiptBeadSpec(0);
    const falling = receiptVaultFrameAt(spec.land - 200).beads[0];
    const landing = receiptVaultFrameAt(spec.land - 5).beads[0];
    expect(Math.abs(landing.x - 160)).toBeLessThan(Math.abs(falling.x - 160));
    expect(landing.y).toBeGreaterThan(falling.y);
    expect(landing.scaleY).toBeLessThan(1);
    expect(landing.scaleX).toBeGreaterThan(1);
  });
});
