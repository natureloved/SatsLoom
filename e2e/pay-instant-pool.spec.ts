import { expect, test, type Page } from "@playwright/test";

/**
 * Low-pool warning (15 Dec 2026 must-fix): pay instantly spends a finite
 * demo pool, so the operator dashboard must say whose sats move and warn
 * before the pool runs dry mid-demo. The overview payload is mocked with a
 * low pool — the live pool balance is not something a test may spend down.
 */

async function openDashboard(page: Page, width: number, usableSats: string, low: boolean) {
  await page.setViewportSize({ width, height: 844 });
  await page.route("**/api/overview", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          storeName: "SatsLoom",
          settledCount: 3,
          settledSats: "11000",
          pendingCount: 1,
          pendingSats: "5000",
          revenueSats: "11000",
          payInstantPool: {
            vaultPresent: true,
            usableSats,
            thresholdSats: "20000",
            low,
            needsTopUp: usableSats === "0",
            topUpStatus: "complete",
          },
        },
      }),
    }),
  );
  await page.route("**/api/store/settings", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: { currency: "sats", sandbox: false } }) }),
  );
  await page.route("**/api/tachi/merchant-vault", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ data: { custody: "server", custodyLabel: "Demo vault (SatsLoom holds keys, signet only)", spendableSats: "27000" } }),
    }),
  );
  await page.route("**/api/invoices?*", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: { invoices: [] } }) }),
  );
  await page.goto("about:blank");
  await page.goto("/#dashboard");
  await expect(page.locator(".mc-pool-card")).toBeVisible();
}

test("dashboard warns when the demo pay-instant pool is low at 390px", async ({ page }) => {
  await openDashboard(page, 390, "14999", true);
  const card = page.locator(".mc-pool-card");
  await expect(card).toHaveClass(/mc-pool-low/);
  await expect(card).toHaveAttribute("role", "alert");
  await expect(card.locator("h2")).toContainText("pool is low — 14,999 sats usable");
  await expect(card).toContainText("shared demo pool, not the customer wallet");
  await expect(card).toContainText("about 2 more 5,000-sat invoices");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test("dashboard labels a healthy pool without warning styling", async ({ page }) => {
  await openDashboard(page, 390, "33996", false);
  const card = page.locator(".mc-pool-card");
  await expect(card).not.toHaveClass(/mc-pool-low/);
  await expect(card.locator("h2")).toContainText("33,996 sats usable");
  await expect(card).toContainText("About 6 more 5,000-sat invoices");
});

test("low-pool warning screenshot", async ({ page }) => {
  test.skip(!process.env.SCREENSHOT_DIR, "screenshot capture only");
  await openDashboard(page, 390, "14999", true);
  await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/dashboard-pool-low-390.png`, fullPage: true });
});
