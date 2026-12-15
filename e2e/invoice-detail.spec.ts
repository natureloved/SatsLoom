import { expect, test, type Page } from "@playwright/test";

/**
 * Invoice detail arrangement (15 Dec 2026): status + amount hero, memo
 * secondary, tidy timeline, label/value payment rows, reference hash that
 * truncates with copy + explorer actions, refund in its own footer row.
 * Regression target: the reference hash used to overflow the card edge on
 * a phone and the Paid pill collided with the Refund button.
 */

const TXID = "2C0F0D981598B301668CD909DAD5F3D35C1608C4AB97EABE4CDB13F364748EE6";
const DETAIL = {
  id: "fd529cba-5f98-4a81-94ae-cd52b78f1c61",
  amountSats: "1000",
  memo: "Live test transaction 1000 sats",
  createdAt: "2026-12-15T16:43:14.000Z",
  merchantStatus: "Settled",
  storeName: "SatsLoom",
  sandbox: false,
  settlement: {
    txid: TXID,
    explorerUrl: `https://signet.tachibtcscan.com/tx/${TXID}`,
    routeId: "tachi-pay-instant",
    simulation: false,
  },
  payments: [
    {
      id: "pay-1",
      rail: "tachi",
      status: "paid",
      amountSats: "1000",
      txid: TXID,
      explorerUrl: `https://signet.tachibtcscan.com/tx/${TXID}`,
    },
  ],
  events: [
    { id: "ev-1", type: "invoice.created", at: "2026-12-15T16:43:14.000Z", simulation: false },
    { id: "ev-2", type: "invoice.settled", at: "2026-12-15T16:43:20.000Z", simulation: false },
  ],
};

async function openDetail(page: Page, width: number, theme: "light" | "dark") {
  await page.setViewportSize({ width, height: 844 });
  await page.addInitScript((value) => {
    window.localStorage.setItem("satsloom-theme", value);
  }, theme);
  await page.route("**/api/overview", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: { storeName: "SatsLoom", settledCount: 1, settledSats: "1000", pendingCount: 0, pendingSats: "0", revenueSats: "1000" } }) }),
  );
  await page.route("**/api/store/settings", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: { currency: "sats", sandbox: false } }) }),
  );
  await page.route("**/api/tachi/merchant-vault", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: { custody: "server", custodyLabel: "Demo vault (SatsLoom holds keys, signet only)", spendableSats: "22000" } }) }),
  );
  await page.route("**/api/invoices?*", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: { invoices: [DETAIL] } }) }),
  );
  await page.route(`**/api/invoices/${DETAIL.id}`, (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: DETAIL }) }),
  );
  await page.goto("about:blank");
  await page.goto("/#invoices");
  await page.locator(".mc-table tbody tr, .inv-row-link, table tbody tr").first().click();
  await expect(page.locator(".inv-detail")).toBeVisible();
}

test("invoice detail is arranged with no overflow at 320px", async ({ page }) => {
  await openDetail(page, 320, "light");
  const detail = page.locator(".inv-detail");
  await expect(detail.locator(".pay-label")).toHaveText("Paid");
  await expect(detail.locator(".inv-amount")).toHaveText("1,000 sats");
  await expect(detail.locator(".inv-memo")).toHaveText("Live test transaction 1000 sats");
  await expect(detail.locator(".inv-timeline li")).toHaveCount(2);
  await expect(detail.locator(".inv-ref code")).toHaveAttribute("title", TXID);
  await expect(detail.getByRole("button", { name: "Copy" })).toBeVisible();
  await expect(detail.getByRole("link", { name: /Tachi explorer/ })).toBeVisible();
  await expect(detail.getByRole("button", { name: "Refund" })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  const cardBox = await detail.boundingBox();
  const refBox = await detail.locator(".inv-ref code").boundingBox();
  expect(refBox!.x + refBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width);
});

test("invoice detail screenshots", async ({ page }) => {
  test.skip(!process.env.SCREENSHOT_DIR, "screenshot capture only");
  const dir = process.env.SCREENSHOT_DIR!;
  await openDetail(page, 390, "light");
  await page.screenshot({ path: `${dir}/invoice-detail-390.png`, fullPage: true });
  await openDetail(page, 390, "dark");
  await page.screenshot({ path: `${dir}/invoice-detail-390-dark.png`, fullPage: true });
  await openDetail(page, 320, "light");
  await page.screenshot({ path: `${dir}/invoice-detail-320.png`, fullPage: true });
});
