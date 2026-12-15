import { expect, test, type Page } from "@playwright/test";

/**
 * Alignment polish pass (15 Dec 2026): no horizontal overflow at
 * 320px on key surfaces, and the theme toggle is one 40px circle
 * centred in its header bar, flush with the page/card edge.
 */

async function mockApi(page: Page) {
  await page.route("**/api/**", (route) => {
    const url = route.request().url();
    const body = url.includes("/api/store/settings")
      ? { data: { name: "Corner Café", currency: "NGN", sandbox: false } }
      : url.includes("/api/tachi/merchant-vault")
        ? { data: { custody: "server", vaultAddress: "tb1p9f3k7x2m8q4w6e1r5t0y3u7i9o2p4a6s8d0f2g4h6j8k0l2z4x6c8v0b2n4m6" } }
        : url.includes("/api/invoices/")
          ? {
              data: {
                id: "fd529cba-5f98-4a81-94ae-cd52b78f1c61",
                amountSats: "5000",
                memo: "Barbing",
                storeName: "Corner Café",
                expiresAt: "2026-12-15T18:55:00.000Z",
                merchantStatus: "New",
                sandbox: false,
              },
            }
          : { data: {} };
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(body) });
  });
}

async function overflow(page: Page) {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

test("landing and POS have no overflow at 320px and a 40px toggle", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await mockApi(page);
  await page.goto("/");
  const landingToggle = page.locator(".lp-nav .theme-toggle");
  await expect(landingToggle).toBeVisible();
  const box = await landingToggle.boundingBox();
  expect(Math.round(box!.width)).toBe(40);
  expect(Math.round(box!.height)).toBe(40);
  // Flush with the 20px hero column edge.
  expect(Math.abs(box!.x + box!.width - 300)).toBeLessThanOrEqual(1);
  expect(await overflow(page)).toBeLessThanOrEqual(0);

  await page.goto("/#pos");
  const posToggle = page.locator(".pos-top .theme-toggle");
  await expect(posToggle).toBeVisible();
  const posBox = await posToggle.boundingBox();
  expect(Math.round(posBox!.width)).toBe(40);
  expect(Math.abs(posBox!.x + posBox!.width - 304)).toBeLessThanOrEqual(1);
  expect(await overflow(page)).toBeLessThanOrEqual(0);
});

test("checkout toggle aligns with the card edge at 320px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await mockApi(page);
  await page.goto("/#checkout/fd529cba-5f98-4a81-94ae-cd52b78f1c61");
  const toggle = page.locator(".co-topbar .theme-toggle");
  await expect(toggle).toBeVisible();
  const toggleBox = await toggle.boundingBox();
  const cardBox = await page.locator(".co-card").boundingBox();
  expect(Math.round(toggleBox!.width)).toBe(40);
  expect(Math.abs(toggleBox!.x + toggleBox!.width - (cardBox!.x + cardBox!.width))).toBeLessThanOrEqual(1);
  expect(await overflow(page)).toBeLessThanOrEqual(0);
});

test("example store has no overflow at 320px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto("/example-store.html");
  await expect(page.getByRole("heading", { name: "Corner café" })).toBeVisible();
  expect(await overflow(page)).toBeLessThanOrEqual(0);
});
