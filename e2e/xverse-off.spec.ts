import { expect, test } from "@playwright/test";

const STORE_ADDRESS = "tb1p_e2e_store_address_on_tachi_signet";

test("with Xverse off, Pay on-chain shows the store address", async ({ page }) => {
  const settings = await page.request.post("/api/store/settings", { data: { sandbox: false } });
  expect(settings.ok()).toBeTruthy();

  const created = await page.request.post("/api/invoices", {
    data: { amountSats: 5000, memo: "E2E on-chain invoice" },
  });
  expect(created.ok()).toBeTruthy();
  const { data } = await created.json();

  await page.route(`**/api/invoices/${data.id}`, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.data.payVault = { available: true, merchantMustSignRegistration: false };
    await route.fulfill({ json });
  });
  await page.route(`**/api/tachi/invoices/${data.id}/pay-vault`, (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ data: { vaultAddress: STORE_ADDRESS } }),
    }),
  );

  await page.goto(data.checkoutUrl);
  await expect(page.getByRole("button", { name: "Pay with Xverse" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /open in xverse/i })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Pay on-chain" })).toBeVisible();

  await page.getByRole("button", { name: "Pay on-chain" }).click();
  await expect(page.getByRole("code").filter({ hasText: STORE_ADDRESS }).first()).toBeVisible();
  await expect(page.getByText(/wallet on Tachi signet/i)).toBeVisible();
});
