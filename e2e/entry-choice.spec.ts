import { expect, test, type Page } from "@playwright/test";

/**
 * Merchant entry choice (#start, 15 Dec 2026): wallet connect used to live
 * only on customer checkout and merchant key options were buried in
 * Settings. The entry surface names the choice up front — vault key
 * (recommended for merchants), Xverse, demo vault — with the operator
 * token explained inline. Customers
 * never see this; checkout stays account-free.
 */

const XONLY = "d581fae4f23d571e02285ddcd3f6b8bbc340afbc195d9b3cecc7f3ba6aa9ff13";
const DEMO_VAULT = {
  custody: "server",
  custodyLabel: "Demo vault (SatsLoom holds keys, signet only)",
  vaultAddress: "tb1pvntu00a2n4450mttxygd2n82hrwjxpnej4s3uwgealmpl30hfsqqxrxtxf",
  spendableSats: "27000",
};
const MERCHANT_VAULT = {
  custody: "merchant",
  custodyLabel: "Your key (you hold it)",
  xOnlyKey: XONLY,
  keyAddress: "tb1pvntu00a2n4450mttxygd2n82hrwjxpnej4s3uwgealmpl30hfsqqxrxtxf",
  spendableSats: "0",
};

async function mockVault(page: Page, initial: object | null) {
  let current = initial;
  const posts: Array<{ url: string; body: string }> = [];
  await page.route("**/api/tachi/merchant-vault**", async (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      if (!current) {
        return route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({ data: null, error: "No merchant vault exists yet" }),
        });
      }
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: current }) });
    }
    posts.push({ url: request.url(), body: request.postData() ?? "" });
    current = request.url().endsWith("/connect") ? MERCHANT_VAULT : DEMO_VAULT;
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: current }) });
  });
  return posts;
}

test("entry choice renders three paths with vault key recommended and token explained", async ({ page }) => {
  await mockVault(page, null);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#start");

  await expect(page.getByRole("heading", { name: "Where should settled sats land?" })).toBeVisible();
  const vaultKey = page.getByRole("radio", { name: /Use Tachi vault key/ });
  await expect(vaultKey).toHaveAttribute("aria-checked", "true");
  await expect(vaultKey).toContainText("Recommended");
  await expect(page.getByRole("radio", { name: /Connect Xverse wallet/ })).toBeVisible();
  await expect(page.getByRole("radio", { name: /Try demo vault/ })).toBeVisible();
  await expect(page.getByText(/Saving a receiving key on the live store needs the operator token/)).toBeVisible();
  await expect(page.getByText(/Customers never need an account/)).toBeVisible();

  // No Xverse provider in headless Chromium: tapping Connect must explain
  // inline, never silently do nothing.
  await page.getByRole("radio", { name: /Connect Xverse wallet/ }).click();
  await page.getByRole("button", { name: "Connect Xverse", exact: true }).click();
  const alert = page.locator(".mc-vault [role=alert]");
  await expect(alert).toBeVisible();
  await expect(alert).toContainText("Xverse was not detected");
});

test("vault key path registers the pasted key and shows connected state", async ({ page }) => {
  const posts = await mockVault(page, null);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#start");

  await page.getByRole("radio", { name: /Use Tachi vault key/ }).click();
  await page.getByLabel(/Public key/).fill(XONLY);
  await page.getByRole("button", { name: "Connect key" }).click();

  await expect(page.getByText("Key connected. Settled invoices now land in this vault.")).toBeVisible();
  await expect(page.getByRole("link", { name: /Open console/ })).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0].url).toContain("/api/tachi/merchant-vault/connect");
  expect(JSON.parse(posts[0].body)).toEqual({ xOnlyKey: XONLY });
});

test("demo path creates the demo vault from the entry choice", async ({ page }) => {
  const posts = await mockVault(page, null);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#start");

  await page.getByRole("radio", { name: /Try demo vault/ }).click();
  await page.getByRole("button", { name: "Use demo vault" }).click();

  await expect(page.getByText("Demo vault ready. Nothing else to connect.")).toBeVisible();
  await expect(page.getByRole("link", { name: /Open console/ })).toBeVisible();
  expect(posts).toHaveLength(1);
  expect(posts[0].url).toMatch(/\/api\/tachi\/merchant-vault$/);
});

test("already-connected merchant sees connected state and console route", async ({ page }) => {
  await mockVault(page, DEMO_VAULT);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#start");

  await expect(page.locator(".entry-connected strong")).toHaveText("Demo vault (SatsLoom holds keys, signet only)");
  await expect(page.getByText(/Settled invoices already land here/)).toBeVisible();
  await expect(page.getByRole("link", { name: /Open console/ })).toBeVisible();
});

test("entry choice has no horizontal overflow at 320px and captures screenshots", async ({ page }) => {
  await mockVault(page, null);
  const shotDir = process.env.SCREENSHOT_DIR;
  for (const [name, width, height, theme] of [
    ["entry-390", 390, 844, "light"],
    ["entry-390-dark", 390, 844, "dark"],
    ["entry-320", 320, 844, "light"],
    ["entry-desktop", 1280, 900, "light"],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.addInitScript((value) => window.localStorage.setItem("satsloom-theme", value), theme);
    await page.goto("/#start");
    await expect(page.getByRole("heading", { name: "Where should settled sats land?" })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    if (shotDir) await page.screenshot({ path: `${shotDir}/${name}.png`, fullPage: true });
  }
});
