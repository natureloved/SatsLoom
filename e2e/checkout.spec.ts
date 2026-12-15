import { expect, test } from "@playwright/test";

test("landing renders the hero and the demo store entry", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: /woven live/i })).toBeVisible();
  await expect(page.getByRole("link", { name: /demo store/i }).first()).toBeVisible();
  await expect(page.getByText(/instant settlement/i).first()).toBeVisible();
});

test("checkout settles a test-mode invoice end to end", async ({ page }) => {
  // Arrange through the real API (demo mode): test mode on, then an invoice.
  const settings = await page.request.post("/api/store/settings", { data: { sandbox: true } });
  expect(settings.ok()).toBeTruthy();

  const created = await page.request.post("/api/invoices", {
    data: { amountSats: 5000, memo: "E2E checkout invoice" },
  });
  expect(created.ok()).toBeTruthy();
  const body = await created.json();
  expect(body.data.sandbox).toBe(true);
  expect(body.data.checkoutUrl).toContain("#checkout/");

  // Act in the browser: open the customer checkout and pay it (test mode).
  await page.goto(body.data.checkoutUrl);
  await expect(page.getByText("5,000")).toBeVisible();
  await expect(page.getByText("E2E checkout invoice")).toBeVisible();
  await expect(page.getByText("Test payment — practice only. Nothing settles on Tachi signet.")).toBeVisible();
  await expect(page.getByText("Waiting for payment")).toBeVisible();

  await page.getByRole("button", { name: "Mark as paid (test)" }).click();

  // Assert the settled state renders (receipt + Paid label).
  await expect(page.getByRole("heading", { name: "Paid" })).toBeVisible();
});

test("settled invoice shows as Paid in the merchant console", async ({ page }) => {
  const settings = await page.request.post("/api/store/settings", { data: { sandbox: true } });
  expect(settings.ok()).toBeTruthy();

  const created = await page.request.post("/api/invoices", {
    data: { amountSats: 2100, memo: "E2E console invoice" },
  });
  expect(created.ok()).toBeTruthy();
  const { data } = await created.json();

  await page.goto(data.checkoutUrl);
  await page.getByRole("button", { name: "Mark as paid (test)" }).click();
  await expect(page.getByRole("heading", { name: "Paid" })).toBeVisible();

  await page.goto("/#invoices");
  await expect(page.getByText("E2E console invoice")).toBeVisible();
  await expect(page.getByText("Paid", { exact: true }).filter({ visible: true }).first()).toBeVisible();
});

test("console banner names the mode truthfully in both positions", async ({ page }) => {
  const off = await page.request.post("/api/store/settings", { data: { sandbox: false } });
  expect(off.ok()).toBeTruthy();
  await page.goto("/#dashboard");
  await expect(
    page.getByText("Tachi signet — live settlement, test coins."),
  ).toBeVisible();

  const on = await page.request.post("/api/store/settings", { data: { sandbox: true } });
  expect(on.ok()).toBeTruthy();
  await page.reload();
  await expect(page.getByText(/Test mode is on — practice payments only/)).toBeVisible();
  await expect(page.getByText(/Nothing settles on Tachi signet/)).toBeVisible();
});
