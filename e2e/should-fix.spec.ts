import { expect, test } from "@playwright/test";

test("POS flips to Paid by itself when the customer settles", async ({ page, context }) => {
  const settings = await page.request.post("/api/store/settings", { data: { sandbox: true, currency: "sats" } });
  expect(settings.ok()).toBeTruthy();

  await page.goto("/#pos");
  // A store with items opens on the item list; the keypad is one tap away.
  await page.getByRole("tab", { name: "Keypad" }).click();
  await page.getByRole("button", { name: "1", exact: true }).click();
  await page.getByRole("button", { name: "0", exact: true }).click();
  await page.getByRole("button", { name: "0", exact: true }).click();
  await page.getByRole("button", { name: "0", exact: true }).click();
  await page.getByRole("button", { name: "Charge" }).click();

  // The till shows the QR and waits — no refresh, no merchant action.
  await expect(page.getByText("Waiting for payment…")).toBeVisible();
  const copyButton = page.getByRole("button", { name: /copy checkout link/i });
  await expect(copyButton).toBeVisible();

  // Customer pays on a second page, as they would from the QR scan.
  const invoices = await page.request.get("/api/invoices?limit=5");
  const rows = (await invoices.json()).data.invoices as Array<{ id: string; memo?: string; amountSats: string; merchantStatus: string }>;
  const posInvoice = rows.find(
    (row) => row.memo === "Point of sale" && String(row.amountSats) === "1000" && row.merchantStatus === "New",
  );
  expect(posInvoice).toBeTruthy();

  const customer = await context.newPage();
  await customer.goto(`/#checkout/${posInvoice!.id}`);
  await customer.getByRole("button", { name: "Mark as paid (test)" }).click();
  await expect(customer.getByRole("heading", { name: "Paid" })).toBeVisible();
  await expect(customer.getByText(/This page is your receipt/)).toBeVisible();

  // The till flips to Paid on its own poll.
  await expect(page.getByRole("heading", { name: "Paid" })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("button", { name: "New sale" })).toBeVisible();
  await expect(page.getByText("Waiting for payment…")).toHaveCount(0);
});

test("console exports invoices as CSV", async ({ page }) => {
  const settings = await page.request.post("/api/store/settings", { data: { sandbox: true } });
  expect(settings.ok()).toBeTruthy();
  const created = await page.request.post("/api/invoices", {
    data: { amountSats: 3300, memo: "CSV export e2e", orderId: "csv-e2e", buyerEmail: "ada@example.com" },
  });
  expect(created.ok()).toBeTruthy();
  const { data } = await created.json();

  await page.goto("/#invoices");
  await expect(page.getByText("CSV export e2e")).toBeVisible();

  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("satsloom-invoices.csv");
  const path = await download.path();
  expect(path).toBeTruthy();
  const { readFileSync } = await import("node:fs");
  const csv = readFileSync(path!, "utf8");
  expect(csv).toContain("invoice_id,created_at");
  expect(csv).toContain(data.id);
  expect(csv).toContain("CSV export e2e");
  expect(csv).toContain("ada@example.com");
  expect(csv).not.toContain(data.checkoutToken);
});

test("buyer email field does not promise an emailed receipt", async ({ page }) => {
  await page.goto("/#invoices");
  await page.getByRole("button", { name: "New invoice" }).click();
  await expect(page.getByText(/SatsLoom does not email receipts/)).toBeVisible();
});
