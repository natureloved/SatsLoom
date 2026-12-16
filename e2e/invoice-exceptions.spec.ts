import { expect, test, type Page } from "@playwright/test";

/**
 * Invoice lifecycle exceptions (should-fix tranche 2): partial checkout
 * guidance with the exact remainder, overpaid+late receipt, and the
 * merchant detail view. API responses are mocked at the shapes the real
 * invoice views return; the watcher arithmetic itself is covered by the
 * pay-to-vault unit/API tests.
 */

const INVOICE_ID = "e1e1e1e1-2222-4333-8444-555555555555";
const future = () => new Date(Date.now() + 10 * 60_000).toISOString();

const PARTIAL_CHECKOUT = {
  id: INVOICE_ID,
  amountSats: "10000",
  memo: "Barbing",
  status: "pending",
  createdAt: new Date().toISOString(),
  expiresAt: future(),
  amountReceivedSats: "4000",
  amountRemainingSats: "6000",
  excessSats: "0",
  paymentExceptions: ["partial"],
  storeName: "SatsLoom",
  simulation: false,
  lifecycle: "PAYMENT_PENDING",
  merchantStatus: "Processing",
  settlement: null,
  sandbox: false,
  // Custody composition gates the on-chain option on this field; the
  // real invoice view always carries it.
  merchantCustody: "server",
  payVault: { available: true, merchantMustSignRegistration: false },
};

const OVERPAID_LATE_CHECKOUT = {
  ...PARTIAL_CHECKOUT,
  status: "confirmed",
  amountReceivedSats: "12500",
  amountRemainingSats: "0",
  excessSats: "2500",
  paymentExceptions: ["overpaid", "late"],
  lifecycle: "SETTLED",
  merchantStatus: "Settled",
  settlement: {
    txid: "c".repeat(64),
    explorerUrl: `https://signet.tachibtcscan.com/tx/${"c".repeat(64)}`,
    routeId: "tachi-pay-vault",
    simulation: false,
    late: true,
    excessSats: "2500",
  },
};

async function mockCheckout(page: Page, invoice: Record<string, unknown>) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(`**/api/invoices/${INVOICE_ID}`, (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: invoice }) }),
  );
  await page.route("**/api/tachi/merchant-vault", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ data: { custody: "server", vaultAddress: "tb1p_stub_vault" } }),
    }),
  );
  await page.goto(`/#checkout/${INVOICE_ID}`);
}

test("partial checkout shows the remainder and charges only that", async ({ page }) => {
  await mockCheckout(page, PARTIAL_CHECKOUT);
  await expect(page.getByRole("heading", { name: "Partial payment received" })).toBeVisible();
  await expect(page.getByText(/4,000 sats received\. Send 6,000 more sats/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Pay remaining 6,000 sats instantly" })).toBeVisible();
  await expect(page.getByText("Send 6,000 sats more.")).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  if (process.env.SCREENSHOT_DIR) {
    await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/checkout-partial-390.png`, fullPage: true });
  }
});

test("overpaid late receipt records the excess and the late flag", async ({ page }) => {
  await mockCheckout(page, OVERPAID_LATE_CHECKOUT);
  await expect(page.getByRole("heading", { name: "Paid · overpaid · late" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Overpaid", exact: true })).toBeVisible();
  await expect(page.getByText(/2,500 sats more than this invoice/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Paid after expiry" })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  if (process.env.SCREENSHOT_DIR) {
    // Let the receipt rise/bead-rain animation settle before capturing.
    await page.waitForTimeout(3_200);
    await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/checkout-overpaid-late-390.png`, fullPage: true });
  }
});

test("merchant detail shows partial state, deposits and retry", async ({ page }) => {
  const detail = {
    ...PARTIAL_CHECKOUT,
    merchantStatus: "Invalid",
    payments: [
      {
        id: "pay-partial-1",
        rail: "tachi-pay-vault",
        status: "failed",
        amountSats: "10000",
        amountReceivedSats: "4000",
        amountRemainingSats: "6000",
        excessSats: "0",
        exceptions: ["partial"],
        deposits: [
          {
            txid: "d".repeat(64),
            amountSats: "4000",
            bitcoinExplorerUrl: `https://mempool.space/signet/tx/${"d".repeat(64)}`,
            registration: { vtxoId: "e".repeat(64), explorerUrl: "https://signet.tachibtcscan.com/tx/x" },
          },
        ],
        unmatchedDeposits: [],
        error: "Partial payment recorded: 4000 of 10000 sats received (6000 sats still owed).",
      },
    ],
    events: [{ id: "ev-1", type: "invoice.payment_exception", at: new Date().toISOString(), simulation: false }],
  };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/overview", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: { storeName: "SatsLoom", settledCount: 0, settledSats: "0", pendingCount: 1, pendingSats: "6000", revenueSats: "0" } }) }),
  );
  await page.route("**/api/store/settings", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: { currency: "sats", sandbox: false } }) }),
  );
  await page.route("**/api/tachi/merchant-vault", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: { custody: "server", spendableSats: "4000" } }) }),
  );
  await page.route("**/api/invoices?*", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: { invoices: [detail] } }) }),
  );
  await page.route(`**/api/invoices/${INVOICE_ID}`, (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: detail }) }),
  );
  await page.goto("/#invoices");
  await expect(page.getByText("Partially paid · expired")).toBeVisible();
  await page.locator("table tbody tr").first().click();
  await expect(page.locator(".inv-detail")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Partially paid" })).toBeVisible();
  await expect(page.getByText(/4,000 sats received, 6,000 sats never arrived/)).toBeVisible();
  await expect(page.getByText(/Deposit 4,000 sats/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry watcher" })).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  if (process.env.SCREENSHOT_DIR) {
    await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/console-partial-detail-390.png`, fullPage: true });
  }
});
