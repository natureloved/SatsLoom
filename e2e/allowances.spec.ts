import { expect, test } from "@playwright/test";

const stamp = Date.now();

test("operator grants a store a larger instant allowance, merchant sees remaining", async ({ page }) => {
  await page.goto("/#register");
  await page.locator("form.mc-form label").first().locator("input").fill(`Grant Stores ${stamp}`);
  await page.locator("input[type=email]").fill(`grant-${stamp}@example.com`);
  await page.locator("input[type=password]").fill("correct horse battery");
  await page.getByRole("button", { name: "Create store" }).click();
  await expect(page.getByRole("heading", { name: new RegExp(`Grant Stores ${stamp}`) })).toBeVisible();

  // Dashboard shows the shared demo allowance remaining.
  await page.goto("/#dashboard");
  await expect(page.getByRole("heading", { name: /Instant allowance — 2,500 sats left/ })).toBeVisible();

  // Settings carries the operator grant form (demo API acts as operator).
  await page.goto("/#settings");
  await expect(page.getByRole("heading", { name: "Operator: instant allowances" })).toBeVisible();
  const storeBlock = page.locator(".mc-field-group", { hasText: `Grant Stores ${stamp}` }).last();
  await storeBlock.getByLabel("Per-invoice cap (sats)").fill("10000");
  await storeBlock.getByLabel("Lifetime cap (sats)").fill("30000");
  await storeBlock.getByRole("button", { name: "Grant allowance" }).click();
  await expect(page.getByText(`Allowance granted to Grant Stores ${stamp}.`)).toBeVisible();
  await expect(storeBlock.getByText("Operator-approved")).toBeVisible();

  // Merchant dashboard now shows the approved remaining allowance.
  await page.goto("/#dashboard");
  await expect(page.getByRole("heading", { name: /Instant allowance — 30,000 sats left/ })).toBeVisible();
  await expect(page.getByText(/operator-approved allowance/)).toBeVisible();
});

test("operator token Save validates: bad paste named, real token accepted", async ({ page }) => {
  const stamp2 = Date.now();
  await page.goto("/#register");
  await page.locator("form.mc-form label").first().locator("input").fill(`Token Check ${stamp2}`);
  await page.locator("input[type=email]").fill(`token-check-${stamp2}@example.com`);
  await page.locator("input[type=password]").fill("correct horse battery");
  await page.getByRole("button", { name: "Create store" }).click();
  await expect(page.getByRole("heading", { name: new RegExp(`Token Check ${stamp2}`) })).toBeVisible();

  await page.goto("/#settings");
  const tokenField = page.getByLabel(/Operator token \(legacy demo store admin/);
  // Vault address pasted together with the token: named, never green.
  await tokenField.fill("tb1pvntu00a2n4450mttxygd2n82hrwjxpnej4s3uwgealmpl30hfsqqxrxtxfe2e-operator-token");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText(/That operator token was not accepted/)).toBeVisible();
  await expect(page.getByText(/paste only the token itself/)).toBeVisible();
  await expect(page.getByText(/Operator token accepted/)).toHaveCount(0);

  // The token alone validates and only then shows accepted.
  await tokenField.fill("e2e-operator-token");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText(/Operator token accepted and saved for this tab/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Operator: instant allowances" })).toBeVisible();
  const storeBlock = page.locator(".mc-field-group", { hasText: `Token Check ${stamp2}` }).last();
  await expect(storeBlock).toBeVisible();
});
