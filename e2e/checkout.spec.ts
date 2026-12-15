import { expect, test } from "@playwright/test";

test("landing renders the hero and the merchant entry", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: /woven live/i })).toBeVisible();
  await expect(page.getByRole("link", { name: /start as merchant/i }).first()).toBeVisible();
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
    page.getByText("Live settlement on Tachi signet"),
  ).toBeVisible();

  const on = await page.request.post("/api/store/settings", { data: { sandbox: true } });
  expect(on.ok()).toBeTruthy();
  await page.reload();
  await expect(page.getByText(/Test mode is on — practice payments only/)).toBeVisible();
  await expect(page.getByText(/Nothing settles on Tachi signet/)).toBeVisible();
});

test("Xverse is the only connected wallet offered", async ({ page }) => {
  // Landing demo card: Connect Xverse, and no UniSat anywhere — UniSat
  // cannot be switched to Tachi signet, so it is not offered at all.
  await page.goto("/");
  await expect(page.getByRole("link", { name: "Connect Xverse" })).toBeVisible();
  await expect(page.getByText(/unisat/i)).toHaveCount(0);

  // Live checkout: Pay with Xverse is the wallet path; no UniSat copy.
  const settings = await page.request.post("/api/store/settings", { data: { sandbox: false } });
  expect(settings.ok()).toBeTruthy();
  const created = await page.request.post("/api/invoices", {
    data: { amountSats: 5000, memo: "E2E Xverse-only invoice" },
  });
  expect(created.ok()).toBeTruthy();
  const { data } = await created.json();
  // The wallet button only renders when the store is on the demo vault
  // (custody "server"); the e2e fixture has no Tachi daemon to create
  // one, so stub that one read, as receipt.spec.ts stubs its invoice.
  await page.route("**/api/tachi/merchant-vault", (route) =>
    route.fulfill({ json: { data: { custody: "server" } } }),
  );
  await page.goto(data.checkoutUrl);
  await expect(page.getByRole("button", { name: "Pay with Xverse" })).toBeVisible();
  await expect(page.getByText("Send exactly 5,000 sats.")).toBeVisible();
  await expect(page.getByText(/unisat/i)).toHaveCount(0);

  // Hierarchy: pay-instant is the primary action, first and most
  // prominent; Xverse is the secondary option below it.
  const instant = page.getByRole("button", { name: "Pay instantly with Tachi" });
  const xverse = page.getByRole("button", { name: "Pay with Xverse" });
  await expect(instant).toBeVisible();
  await expect(instant).toHaveClass(/co-primary/);
  await expect(xverse).toHaveClass(/co-secondary/);
  const instantBox = await instant.boundingBox();
  const xverseBox = await xverse.boundingBox();
  expect(instantBox).not.toBeNull();
  expect(xverseBox).not.toBeNull();
  expect(instantBox!.y).toBeLessThan(xverseBox!.y);
});
