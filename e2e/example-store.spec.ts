import { expect, test } from "@playwright/test";

const invalidKeys = [
  '<script src="https://your-satsloom-site/pay.js" data-checkout="https://your-satsloom-site" async></script><button data-key="sl_live_…">Pay</button>',
  "₦1,500",
  "sl_live_😀😀😀😀",
];

test("example store rejects snippet and non-Latin-1 store keys inline without fetching", async ({ page }) => {
  let payRequests = 0;
  await page.route("**/api/pay/button", async (route) => {
    payRequests += 1;
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "should not be called" }) });
  });
  let dialogs = 0;
  page.on("dialog", async (dialog) => {
    dialogs += 1;
    await dialog.dismiss();
  });

  await page.goto("/example-store.html");
  const input = page.getByLabel(/Store key/);
  const payButton = page.getByRole("button", { name: "Pay with SatsLoom" }).first();

  for (const invalidKey of invalidKeys) {
    await input.fill(invalidKey);
    await payButton.click();
    await expect(page.getByRole("alert")).toContainText("Paste only the key itself");
    await expect(payButton).toBeEnabled();
  }

  expect(payRequests).toBe(0);
  expect(dialogs).toBe(0);
});

test("example store sends a valid-format store key to the pay button endpoint", async ({ page }) => {
  let authorization = "";
  await page.route("**/api/pay/button", async (route) => {
    authorization = route.request().headers().authorization ?? "";
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { checkoutUrl: "/#checkout/123e4567-e89b-12d3-a456-426614174000" } }),
    });
  });

  await page.goto("/example-store.html");
  await page.getByLabel(/Store key/).fill("sl_test_1234567890abcdef");
  await page.getByRole("button", { name: "Pay with SatsLoom" }).first().click();

  await expect.poll(() => authorization).toBe("Bearer sl_test_1234567890abcdef");
  await expect(page).toHaveURL(/#checkout\/123e4567-e89b-12d3-a456-426614174000$/);
});
