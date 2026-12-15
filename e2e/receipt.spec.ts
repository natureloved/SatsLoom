import { expect, test, type Page } from "@playwright/test";

/**
 * Paid receipt arrangement (15 Dec 2026): centred bead-rain vault
 * centrepiece (Option A motion), Paid heading, amount hero with the
 * unit inline, memo, then payment details as label/value rows with a
 * truncating reference chip (Copy + View).
 * Regression target: the unbreakable reference hash widened the card
 * grid track, shoving the receipt right and overflowing the card edge.
 */

const TXID = "2C0F0D981598B301668CD909DAD5F3D35C1608C4AB97EABE4CDB13F364748EE6";
const INVOICE = {
  id: "fd529cba-5f98-4a81-94ae-cd52b78f1c61",
  amountSats: "5000",
  memo: "Barbing",
  orderId: "order-1042",
  redirectUrl: "https://example.com/thanks",
  storeName: "SatsLoom",
  expiresAt: "2026-12-15T18:55:00.000Z",
  merchantStatus: "Settled",
  sandbox: false,
  settlement: {
    txid: TXID,
    explorerUrl: `https://signet.tachibtcscan.com/tx/${TXID}`,
  },
};

async function openReceipt(
  page: Page,
  width: number,
  theme: "light" | "dark",
  options: { reducedMotion?: boolean } = {},
) {
  await page.setViewportSize({ width, height: 844 });
  await page.emulateMedia({ reducedMotion: options.reducedMotion ? "reduce" : "no-preference" });
  await page.addInitScript((value) => {
    window.localStorage.setItem("satsloom-theme", value);
  }, theme);
  await page.route("**/api/tachi/merchant-vault", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: { custody: "server" } }) }),
  );
  await page.route(`**/api/invoices/${INVOICE.id}`, (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: INVOICE }) }),
  );
  await page.goto("about:blank");
  await page.goto(`/#checkout/${INVOICE.id}`);
  await expect(page.locator(".co-receipt")).toBeVisible();
}

async function waitSettled(page: Page) {
  await expect(page.locator(".co-bead-rain")).toHaveAttribute("data-receipt-motion", "settled", {
    timeout: 8_000,
  });
}

test("paid receipt is arranged with no overflow at 320px", async ({ page }) => {
  await openReceipt(page, 320, "light");
  await waitSettled(page);
  const card = page.locator(".co-card");
  await expect(card.getByRole("heading", { name: "Paid" })).toBeVisible();
  await expect(card.locator(".co-amount")).toHaveText("5,000 sats");
  await expect(card.locator(".co-memo")).toHaveText("Barbing");
  await expect(card.getByRole("link", { name: "Return to store" })).toBeVisible();
  await expect(card.locator(".co-details-title")).toHaveText("Payment details");
  await expect(card.locator(".co-rows")).toContainText("order-1042");
  await expect(card.locator(".co-rows .inv-ref code")).toHaveAttribute("title", TXID);
  await expect(card.getByRole("button", { name: "Copy" })).toBeVisible();
  await expect(card.getByRole("link", { name: /Tachi explorer/ })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  const cardBox = await card.boundingBox();
  const amountBox = await card.locator(".co-amount").boundingBox();
  const refBox = await card.locator(".co-rows .inv-ref code").boundingBox();
  const vaultBox = await card.locator(".co-bead-rain").boundingBox();
  expect(amountBox!.x).toBeGreaterThanOrEqual(cardBox!.x);
  expect(amountBox!.x + amountBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width);
  expect(refBox!.x + refBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width);
  // The bead-rain vault sits centred in the card, not shoved to a side.
  const vaultCentre = vaultBox!.x + vaultBox!.width / 2;
  const cardCentre = cardBox!.x + cardBox!.width / 2;
  expect(Math.abs(vaultCentre - cardCentre)).toBeLessThanOrEqual(2);
  expect(vaultBox!.x).toBeGreaterThanOrEqual(cardBox!.x);
  expect(vaultBox!.x + vaultBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width);
});

test("bead rain plays once, keeps content reachable, then settles calm", async ({ page }) => {
  await openReceipt(page, 390, "light");
  const centrepiece = page.locator(".co-bead-rain");
  await expect(centrepiece).toHaveAttribute("data-receipt-motion", "playing");
  // Sixteen rain beads plus the seal bead, and the receipt content is
  // already in the DOM while the rain is still falling.
  await expect(centrepiece.locator(".rv-bead")).toHaveCount(17);
  await expect(page.getByRole("heading", { name: "Paid" })).toBeAttached();
  await expect(page.getByRole("link", { name: "Return to store" })).toBeAttached();
  await expect(page.locator(".co-details")).toBeAttached();
  await waitSettled(page);
  // Settled frame: seal bead and check fully drawn, rain beads gone.
  await expect(centrepiece.locator(".rv-seal")).toHaveAttribute("opacity", "1");
  await expect(centrepiece.locator(".rv-check")).toHaveAttribute("opacity", "1");
  const beadOpacities = await centrepiece
    .locator(".rv-bead:not(.rv-seal)")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("opacity")));
  expect(beadOpacities.every((opacity) => opacity === "0")).toBe(true);
  await expect(page.getByRole("heading", { name: "Paid" })).toBeVisible();
  const headingOpacity = await page
    .getByRole("heading", { name: "Paid" })
    .evaluate((node) => getComputedStyle(node).opacity);
  expect(headingOpacity).toBe("1");
});

test("reduced motion shows the settled frame directly with no running animation", async ({ page }) => {
  await openReceipt(page, 390, "light", { reducedMotion: true });
  const centrepiece = page.locator(".co-bead-rain");
  await expect(centrepiece).toHaveAttribute("data-receipt-motion", "settled");
  await expect(centrepiece.locator(".rv-seal")).toHaveAttribute("opacity", "1");
  await expect(centrepiece.locator(".rv-check")).toHaveAttribute("opacity", "1");
  await expect(page.getByRole("heading", { name: "Paid" })).toBeVisible();
  await expect(page.locator(".co-amount")).toHaveText("5,000 sats");
  await expect(page.getByRole("link", { name: "Return to store" })).toBeVisible();
  const running = await page.evaluate(() => {
    const card = document.querySelector(".co-card");
    if (!card) return -1;
    return card
      .getAnimations({ subtree: true })
      .filter((animation) => animation.playState === "running").length;
  });
  expect(running).toBe(0);
  const headingOpacity = await page
    .getByRole("heading", { name: "Paid" })
    .evaluate((node) => getComputedStyle(node).opacity);
  expect(headingOpacity).toBe("1");
});

test("paid receipt screenshots", async ({ page }) => {
  test.skip(!process.env.SCREENSHOT_DIR, "screenshot capture only");
  const dir = process.env.SCREENSHOT_DIR!;
  await openReceipt(page, 390, "light");
  await waitSettled(page);
  await page.screenshot({ path: `${dir}/receipt-paid-390.png`, fullPage: true });
  await openReceipt(page, 390, "dark");
  await waitSettled(page);
  await page.screenshot({ path: `${dir}/receipt-paid-390-dark.png`, fullPage: true });
  await openReceipt(page, 320, "light");
  await waitSettled(page);
  await page.screenshot({ path: `${dir}/receipt-paid-320.png`, fullPage: true });
  await openReceipt(page, 1280, "light");
  await waitSettled(page);
  await page.screenshot({ path: `${dir}/receipt-paid-desktop.png`, fullPage: true });
});
