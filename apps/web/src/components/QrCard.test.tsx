import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { QrCard, copyText, truncateMiddle } from "./QrCard";

describe("QrCard (woven-frame hero)", () => {
  it("renders the frame, white tile, bead mark and labelled canvas", () => {
    const html = renderToStaticMarkup(
      <QrCard payload="bitcoin:tb1pexample?amount=0.00010000" label="Payment QR" canvasId="pay-qr" caption="Scan to pay" />,
    );
    expect(html).toContain('class="qr-card"');
    expect(html).toContain('class="qr-loom"');
    expect(html).toContain('class="qr-tile"');
    expect(html).toContain('class="qr-bead"');
    expect(html).toContain('id="pay-qr"');
    expect(html).toContain('aria-label="Payment QR"');
    expect(html).toContain("Scan to pay");
  });

  it("renders a truncated copy row and status chips when given them", () => {
    const address = "tb1pvntu00a2n4exampleaddressvalue0sqqxrxtxf";
    const html = renderToStaticMarkup(
      <QrCard payload="https://example.test/#checkout/abc" label="Checkout QR" copyValue={address} copyLabel="Copy payment address">
        <span className="qr-chip">Waiting for payment</span>
        <span className="qr-chip">Expires in 14:32</span>
      </QrCard>,
    );
    expect(html).toContain('class="qr-copy-row"');
    expect(html).toContain(truncateMiddle(address));
    expect(html).not.toContain(`>${address}<`);
    expect(html).toContain('aria-label="Copy payment address"');
    expect(html).toContain('class="qr-meta"');
    expect(html).toContain("Waiting for payment");
    expect(html).toContain("Expires in 14:32");
  });

  it("omits the copy row and chips when the surface has none", () => {
    const html = renderToStaticMarkup(<QrCard payload="https://example.test/#checkout/abc" label="Checkout QR" />);
    expect(html).not.toContain("qr-copy-row");
    expect(html).not.toContain("qr-meta");
  });
});

describe("copyText", () => {
  it("writes through the async clipboard and reports success", async () => {
    const writeText = vi.fn(async () => {});
    await expect(copyText("tb1pexample", { writeText })).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("tb1pexample");
  });

  it("reports failure instead of throwing when the clipboard refuses", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("denied");
    });
    // No document in the node test environment, so the fallback cannot land.
    await expect(copyText("tb1pexample", { writeText })).resolves.toBe(false);
    await expect(copyText("tb1pexample", undefined)).resolves.toBe(false);
  });
});

describe("truncateMiddle", () => {
  it("keeps short values whole and trims long ones from the middle", () => {
    expect(truncateMiddle("tb1pshort")).toBe("tb1pshort");
    const long = "tb1pvntu00a2n4exampleaddressvalue0sqqxrxtxf";
    const trimmed = truncateMiddle(long);
    expect(trimmed.startsWith("tb1pvntu00a2n4")).toBe(true);
    expect(trimmed.endsWith("sqqxrxtxf")).toBe(true);
    expect(trimmed).toContain("…");
    expect(trimmed.length).toBeLessThan(long.length);
  });
});
