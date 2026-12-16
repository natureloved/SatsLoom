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

/**
 * Theme toggle arrangement fix (16 Dec 2026): the accounts header
 * (email + Sign out, Sign in link, auth screens) must keep the 40px
 * toggle flush with the page edge and centred in a single header
 * row, with no crowding or clipping at phone widths.
 */

async function mockSignedIn(page: Page) {
  await page.addInitScript(() => localStorage.setItem("satsloom-session-token", "test-session-token"));
  await page.route("**/api/**", (route) => {
    const url = route.request().url();
    const data = url.includes("/api/auth/me")
      ? { account: { id: "a1", email: "akinola.adejoke.merchant@averylongdomain.example.com" }, store: { id: "s1", name: "Ada Stores and Provisions Limited" } }
      : url.includes("/api/health")
        ? { demo: false, mode: "live" }
        : url.includes("/api/store/settings")
          ? { name: "Ada Stores and Provisions Limited", currency: "sats", sandbox: false }
          : url.includes("/api/overview")
            ? { storeName: "Ada Stores and Provisions Limited", revenueSats: "27000", pendingSats: "0", settledCount: 3, pendingCount: 0 }
            : url.includes("/api/tachi/merchant-vault")
              ? { custody: "merchant", custodyLabel: "Vault key connected", spendableSats: "27000" }
              : url.includes("/api/invoices")
                ? { invoices: [] }
                : {};
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ data }) });
  });
}

function centreY(box: { y: number; height: number }) {
  return box.y + box.height / 2;
}

test("auth screens keep the toggle flush right and centred", async ({ page }) => {
  await mockApi(page);
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const hash of ["#register", "#signin"]) {
      await page.goto(`/${hash}`);
      const toggle = page.locator(".lp-nav .theme-toggle");
      await expect(toggle).toBeVisible();
      const toggleBox = await toggle.boundingBox();
      const brandBox = await page.locator(".lp-nav .loom-brand").boundingBox();
      expect(Math.round(toggleBox!.width)).toBe(40);
      expect(Math.abs(toggleBox!.x + toggleBox!.width - (width - 20))).toBeLessThanOrEqual(1);
      expect(Math.abs(centreY(toggleBox!) - centreY(brandBox!))).toBeLessThanOrEqual(1);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    }
  }
});

test("landing nav stays one row with the toggle flush right", async ({ page }) => {
  await mockSignedIn(page);
  for (const width of [390, 900, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    const toggle = page.locator(".lp-nav .theme-toggle");
    await expect(toggle).toBeVisible();
    const toggleBox = await toggle.boundingBox();
    const brandBox = await page.locator(".lp-nav .loom-brand").boundingBox();
    const navBox = await page.locator(".lp-nav").boundingBox();
    expect(Math.round(toggleBox!.width)).toBe(40);
    expect(Math.abs(centreY(toggleBox!) - centreY(brandBox!))).toBeLessThanOrEqual(1);
    expect(navBox!.height).toBeLessThanOrEqual(76);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  }
});

test("console header does not crowd the toggle, email or sign out", async ({ page }) => {
  await mockSignedIn(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#dashboard");
  const railToggle = page.locator(".rail-theme-toggle");
  await expect(railToggle).toBeVisible();
  const railBox = await railToggle.boundingBox();
  const brandBox = await page.locator(".loom-rail .loom-brand").boundingBox();
  expect(Math.round(railBox!.width)).toBe(40);
  expect(Math.abs(railBox!.x + railBox!.width - 374)).toBeLessThanOrEqual(1);
  expect(Math.abs(centreY(railBox!) - centreY(brandBox!))).toBeLessThanOrEqual(1);
  const signOut = page.locator(".mc-top").getByRole("button", { name: "Sign out" });
  await expect(signOut).toBeVisible();
  const signOutBox = await signOut.boundingBox();
  expect(signOutBox!.x + signOutBox!.width).toBeLessThanOrEqual(374);
  const storeBox = await page.locator(".mc-top .mc-store").boundingBox();
  expect(storeBox!.height).toBeLessThanOrEqual(40);
  expect(await overflow(page)).toBeLessThanOrEqual(0);

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/#dashboard");
  const topToggle = page.locator(".mc-top-toggle");
  await expect(topToggle).toBeVisible();
  const topBox = await topToggle.boundingBox();
  const emailBox = await page.locator(".mc-account-email").boundingBox();
  expect(Math.round(topBox!.width)).toBe(40);
  expect(Math.abs(centreY(topBox!) - centreY(emailBox!))).toBeLessThanOrEqual(1);
  expect(await overflow(page)).toBeLessThanOrEqual(0);
});

test("lab toggle is the same 40px circle", async ({ page }) => {
  await mockApi(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#lab");
  const toggle = page.locator(".lab-banner .theme-toggle");
  await expect(toggle).toBeVisible();
  const box = await toggle.boundingBox();
  expect(Math.round(box!.width)).toBe(40);
  expect(Math.round(box!.height)).toBe(40);
  expect(Math.abs(box!.x + box!.width - 374)).toBeLessThanOrEqual(1);
  expect(await overflow(page)).toBeLessThanOrEqual(0);
});
