import { expect, test, type Page } from "@playwright/test";

/**
 * Paid receipt arrangement (15 Dec 2026): centred knot medallion, Paid
 * heading, amount hero with the unit inline, memo, then payment details
 * as label/value rows with a truncating reference chip (Copy + View).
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

async function openReceipt(page: Page, width: number, theme: "light" | "dark") {
  await page.setViewportSize({ width, height: 844 });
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

test("paid receipt is arranged with no overflow at 320px", async ({ page }) => {
  await openReceipt(page, 320, "light");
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
  const knotBox = await card.locator(".co-knot-wrap").boundingBox();
  expect(amountBox!.x).toBeGreaterThanOrEqual(cardBox!.x);
  expect(amountBox!.x + amountBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width);
  expect(refBox!.x + refBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width);
  // The knot medallion sits centred in the card, not shoved to a side.
  const knotCentre = knotBox!.x + knotBox!.width / 2;
  const cardCentre = cardBox!.x + cardBox!.width / 2;
  expect(Math.abs(knotCentre - cardCentre)).toBeLessThanOrEqual(2);
});

test("paid receipt screenshots", async ({ page }) => {
  test.skip(!process.env.SCREENSHOT_DIR, "screenshot capture only");
  const dir = process.env.SCREENSHOT_DIR!;
  await openReceipt(page, 390, "light");
  await page.screenshot({ path: `${dir}/receipt-paid-390.png`, fullPage: true });
  await openReceipt(page, 390, "dark");
  await page.screenshot({ path: `${dir}/receipt-paid-390-dark.png`, fullPage: true });
  await openReceipt(page, 320, "light");
  await page.screenshot({ path: `${dir}/receipt-paid-320.png`, fullPage: true });
  await openReceipt(page, 1280, "light");
  await page.screenshot({ path: `${dir}/receipt-paid-desktop.png`, fullPage: true });
});
