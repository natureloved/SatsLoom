import { expect, test, type Page } from "@playwright/test";

/**
 * Xverse mobile-app connection (15 Dec 2026): Xverse mobile has no
 * WalletConnect and no connect-and-return callback, so a phone browser
 * without an injected provider hands off through the official
 * connect.xverse.app Universal/App Link, reopening the same page inside
 * the Xverse in-app browser where the provider exists. Desktop without
 * a provider keeps install guidance; a present provider (extension or
 * in-app browser) keeps the in-place sats-connect flow.
 */

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const INVOICE_ID = "123e4567-e89b-12d3-a456-426614174000";
const CHECKOUT_TOKEN = "AbC_123-xyzTokenValue0123456789abcd";
const HANDOFF_CODE = "handoffCodeValue0123456789abcdefghij";
const FRESH_TOKEN = "freshTokenValue0123456789abcdefghijkl";

async function mockNoVault(page: Page) {
  await page.route("**/api/tachi/merchant-vault**", (route) =>
    route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({ data: null, error: "No merchant vault exists yet" }),
    }),
  );
}

async function mockLiveCheckout(page: Page) {
  await page.route("**/api/tachi/merchant-vault", (route) =>
    route.fulfill({ contentType: "application/json", body: JSON.stringify({ data: { custody: "server" } }) }),
  );
  await page.route(`**/api/invoices/${INVOICE_ID}/checkout-handoff`, (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ data: { code: HANDOFF_CODE, expiresAt: new Date(Date.now() + 300_000).toISOString() } }),
    }),
  );
  await page.route(`**/api/invoices/${INVOICE_ID}`, (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          id: INVOICE_ID,
          amountSats: "5000",
          memo: "Mobile Xverse invoice",
          storeName: "SatsLoom",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          merchantStatus: "New",
          sandbox: false,
        },
      }),
    }),
  );
}

function expectAppLink(href: string | null, pageUrl: string) {
  expect(href).toBe(`https://connect.xverse.app/browser?url=${encodeURIComponent(pageUrl)}`);
}

test.describe("phone browser without an Xverse provider", () => {
  test.use({
    userAgent: IPHONE_UA,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });

  test("merchant entry offers Open in Xverse app with install fallback", async ({ page }) => {
    await mockNoVault(page);
    await page.goto("/#start");
    await page.getByRole("radio", { name: /Connect Xverse wallet/ }).click();

    const open = page.getByRole("link", { name: "Open in Xverse app", exact: true });
    await expect(open).toBeVisible();
    expectAppLink(await open.getAttribute("href"), page.url());
    await expect(page.getByText(/connecting continues inside the Xverse app/)).toBeVisible();
    await expect(page.getByText(/approve the Tachi signet switch there/)).toBeVisible();
    await expect(page.getByRole("link", { name: "Get Xverse" })).toHaveAttribute(
      "href",
      "https://www.xverse.app/download",
    );
    await expect(page.getByRole("button", { name: "Connect Xverse", exact: true })).toHaveCount(0);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    if (process.env.SCREENSHOT_DIR) {
      await page.screenshot({
        path: `${process.env.SCREENSHOT_DIR}/entry-mobile-xverse-390.png`,
        fullPage: true,
      });
    }
  });

  test("checkout offers Open in Xverse app carrying a handoff code, never the token", async ({ page }) => {
    await mockLiveCheckout(page);
    await page.goto(`/#checkout/${INVOICE_ID}/${CHECKOUT_TOKEN}`);

    const open = page.getByRole("link", { name: "Open in Xverse app", exact: true });
    await expect(open).toBeVisible();
    // The bearer token must not enter the third-party bridge URL; only the
    // single-use handoff code rides it.
    const href = await open.getAttribute("href");
    expect(href).not.toContain(CHECKOUT_TOKEN);
    const origin = new URL(page.url()).origin;
    expectAppLink(href, `${origin}/#checkout/${INVOICE_ID}/handoff/${HANDOFF_CODE}`);
    await expect(page.getByText("Send exactly 5,000 sats.")).toBeVisible();
    await expect(page.getByText(/Paying continues inside the Xverse app/)).toBeVisible();
    await expect(page.getByText(/approve the Tachi signet switch there/)).toBeVisible();
    await expect(page.getByRole("link", { name: "Get Xverse" })).toHaveAttribute(
      "href",
      "https://www.xverse.app/download",
    );
    await expect(page.getByRole("button", { name: "Pay with Xverse", exact: true })).toHaveCount(0);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    if (process.env.SCREENSHOT_DIR) {
      await page.screenshot({
        path: `${process.env.SCREENSHOT_DIR}/checkout-mobile-xverse-390.png`,
        fullPage: true,
      });
    }
  });
});

test.describe("phone checkout when the handoff exchange fails", () => {
  test.use({
    userAgent: IPHONE_UA,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });

  test("one request only, error visible, button not stuck preparing", async ({ page }) => {
    await mockLiveCheckout(page);
    let handoffRequests = 0;
    await page.route(`**/api/invoices/${INVOICE_ID}/checkout-handoff`, (route) => {
      handoffRequests += 1;
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ data: null, error: "handoff unavailable" }),
      });
    });
    await page.goto(`/#checkout/${INVOICE_ID}/${CHECKOUT_TOKEN}`);

    await expect(page.getByText(/Could not prepare the Xverse app hand-off/)).toBeVisible();
    await expect(page.getByRole("button", { name: /Preparing Xverse app/ })).toHaveCount(0);
    // The route hook polls every 400ms at first; a failed exchange must
    // back off instead of refetching on every poll.
    await page.waitForTimeout(5_000);
    expect(handoffRequests).toBe(1);
    await expect(page.getByText(/Could not prepare the Xverse app hand-off/)).toBeVisible();
  });
});

test.describe("arriving in the Xverse app browser via handoff code", () => {
  test.use({
    userAgent: IPHONE_UA,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });

  test("redeems the code, rewrites the hash, and reaches payable state", async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as Record<string, unknown>).XverseProviders = { BitcoinProvider: {} };
    });
    await mockLiveCheckout(page);
    await page.route(`**/api/invoices/${INVOICE_ID}/checkout-handoff/redeem`, (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ data: { checkoutToken: FRESH_TOKEN, expiresAt: new Date(Date.now() + 3_600_000).toISOString() } }),
      }),
    );
    await page.goto(`/#checkout/${INVOICE_ID}/handoff/${HANDOFF_CODE}`);

    await expect(page.getByRole("button", { name: "Pay instantly with Tachi" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Pay with Xverse", exact: true })).toBeVisible();
    await expect.poll(() => page.url()).toContain(`#checkout/${INVOICE_ID}/${FRESH_TOKEN}`);
    expect(page.url()).not.toContain(HANDOFF_CODE);
  });
});

test.describe("desktop browser without an Xverse provider", () => {
  test("entry and checkout keep the in-place button plus install guidance", async ({ page }) => {
    await mockNoVault(page);
    await page.goto("/#start");
    await page.getByRole("radio", { name: /Connect Xverse wallet/ }).click();
    await expect(page.getByRole("button", { name: "Connect Xverse", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Get Xverse" })).toHaveAttribute(
      "href",
      "https://www.xverse.app/download",
    );
    await expect(page.getByRole("link", { name: "Open in Xverse app" })).toHaveCount(0);

    await page.unrouteAll({ behavior: "wait" });
    await mockLiveCheckout(page);
    await page.goto(`/#checkout/${INVOICE_ID}/${CHECKOUT_TOKEN}`);
    await expect(page.getByRole("button", { name: "Pay with Xverse", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Get Xverse" })).toHaveAttribute(
      "href",
      "https://www.xverse.app/download",
    );
    await expect(page.getByRole("link", { name: "Open in Xverse app" })).toHaveCount(0);
  });
});

test.describe("phone browser with an injected Xverse provider", () => {
  test.use({
    userAgent: IPHONE_UA,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });

  test("entry and checkout connect in place, no app hand-off", async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as Record<string, unknown>).XverseProviders = { BitcoinProvider: {} };
    });
    await mockNoVault(page);
    await page.goto("/#start");
    await page.getByRole("radio", { name: /Connect Xverse wallet/ }).click();
    await expect(page.getByRole("button", { name: "Connect Xverse", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Open in Xverse app" })).toHaveCount(0);

    await page.unrouteAll({ behavior: "wait" });
    await mockLiveCheckout(page);
    await page.goto(`/#checkout/${INVOICE_ID}/${CHECKOUT_TOKEN}`);
    await expect(page.getByRole("button", { name: "Pay with Xverse", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Open in Xverse app" })).toHaveCount(0);
  });
});
