import { expect, test, type Page } from "@playwright/test";

/**
 * Regression (15 Dec 2026): with the operator token empty, "Use this key"
 * and "Use demo vault" both failed with a 401 whose error rendered in the
 * page-top banner — a full screen above the form on a phone — so both taps
 * looked like silent no-ops. Feedback must appear next to the tapped
 * button, in the viewport, naming the fix.
 */

async function openWordsForm(page: Page): Promise<string[]> {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#settings");
  await page.getByRole("button", { name: "Create a vault on this device" }).click();
  const items = page.locator(".mc-words li");
  await expect(items).toHaveCount(24);
  const texts = await items.allTextContents();
  return texts.map((text) => text.replace(/^\d+\s*/, "").trim());
}

async function fillScreenshotScenario(page: Page, words: string[]) {
  for (const index of [3, 12, 21]) {
    await page.getByLabel(`Word ${index}`, { exact: true }).fill(words[index - 1]);
  }
  await page.getByLabel("I wrote these words down").check();
  await page.getByLabel("Save a locked copy in this browser").check();
  await page.getByLabel("Passphrase").fill("fifteen-chars-x");
}

test("Use this key with no operator token shows the fix inline, in view", async ({ page }) => {
  await page.route("**/api/tachi/merchant-vault/connect", (route) =>
    route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ data: null, error: "A valid administrative Bearer token is required" }),
    }),
  );
  const words = await openWordsForm(page);
  await fillScreenshotScenario(page, words);
  const button = page.getByRole("button", { name: "Use this key" });
  await button.scrollIntoViewIfNeeded();
  await button.click();

  const alert = page.locator(".mc-vault [role=alert]");
  await expect(alert).toBeVisible();
  await expect(alert).toContainText("Operator token needed");
  await expect(alert).toContainText("tap Save");
  const box = await alert.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeLessThan(844);
});

test("Use demo vault with no operator token shows the fix inline, in view", async ({ page }) => {
  await page.route("**/api/tachi/merchant-vault", (route) => {
    if (route.request().method() !== "POST") return route.continue();
    return route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ data: null, error: "A valid administrative Bearer token is required" }),
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#settings");
  const button = page.getByRole("button", { name: "Use demo vault" });
  await button.scrollIntoViewIfNeeded();
  await button.click();

  const alert = page.locator(".mc-vault [role=alert]");
  await expect(alert).toBeVisible();
  await expect(alert).toContainText("Operator token needed");
  const box = await alert.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeLessThan(844);
});

test("a wrong check word names the word inline", async ({ page }) => {
  const words = await openWordsForm(page);
  await fillScreenshotScenario(page, words);
  await page.getByLabel("Word 3", { exact: true }).fill("not-the-word");
  const button = page.getByRole("button", { name: "Use this key" });
  await button.scrollIntoViewIfNeeded();
  await button.click();
  await expect(page.locator(".mc-vault [role=alert]")).toContainText("Word 3 does not match");
});

test("a short passphrase names the problem inline", async ({ page }) => {
  const words = await openWordsForm(page);
  await fillScreenshotScenario(page, words);
  await page.getByLabel("Passphrase").fill("short");
  const button = page.getByRole("button", { name: "Use this key" });
  await button.scrollIntoViewIfNeeded();
  await button.click();
  await expect(page.locator(".mc-vault [role=alert]")).toContainText("at least 8 characters");
});

test("valid input proceeds and confirms inline", async ({ page }) => {
  await page.route("**/api/tachi/merchant-vault/connect", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { custody: "merchant", custodyLabel: "You hold the key" } }),
    }),
  );
  const words = await openWordsForm(page);
  await fillScreenshotScenario(page, words);
  const button = page.getByRole("button", { name: "Use this key" });
  await button.scrollIntoViewIfNeeded();
  await button.click();
  await expect(page.locator(".mc-vault [role=status]")).toContainText("Key connected");
});

test("a slow demo vault explains the wait instead of spinning silently", async ({ page }) => {
  // Regression (15 Dec 2026): tapping "Use demo vault" against a waking
  // free-tier API left "Creating demo vault..." on screen with no bound and
  // no explanation, which read as a hang. The wait is now bounded and,
  // past a few seconds, says why it is slow.
  await page.route("**/api/tachi/merchant-vault", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await new Promise((resolve) => setTimeout(resolve, 9_500));
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { custody: "server", custodyLabel: "Demo vault" } }),
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#settings");
  const button = page.getByRole("button", { name: "Use demo vault" });
  await button.scrollIntoViewIfNeeded();
  await button.click();
  await expect(page.getByRole("button", { name: "Creating demo vault…" })).toBeVisible();
  await expect(page.locator(".mc-vault")).toContainText("Still working", { timeout: 15_000 });
  await expect(page.locator(".mc-vault")).toContainText("waking it can take about a minute");
  await expect(page.locator(".mc-vault [role=status]")).toContainText("Demo vault ready.", { timeout: 15_000 });
});

/**
 * Regression (15 Dec 2026): after "Demo vault created" the Connect key form
 * still read as a required next step, so the vault address shown above it
 * was pasted into the Public key field and met a generic format error.
 * The connected state must read as done, the own-key form is optional and
 * collapsed, and a pasted address is named specifically without an API call.
 */
test("demo vault active reads as connected; pasted address is named, no API call", async ({ page }) => {
  let connectCalls = 0;
  await page.route("**/api/tachi/merchant-vault/connect", (route) => {
    connectCalls += 1;
    return route.continue();
  });
  await page.route("**/api/tachi/merchant-vault", (route) => {
    if (route.request().method() !== "GET") return route.continue();
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          custody: "server",
          custodyLabel: "Demo vault (SatsLoom holds keys, signet only)",
          vaultAddress: "tb1pvntu00a2n4450mttxygd2n82hrwjxpnej4s3uwgealmp130hfsqqxrxtxf",
          xOnlyKey: "d581fae4" + "ab".repeat(28),
        },
      }),
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#settings");

  await expect(page.locator(".mc-vault")).toContainText("Demo vault connected");
  await expect(page.locator(".mc-vault")).toContainText("Nothing else to connect");
  await expect(page.getByLabel("Public key")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Demo vault active" })).toBeDisabled();

  await page.getByRole("button", { name: "Connect your own key instead (optional)" }).click();
  await page.getByLabel("Public key").fill("tb1pvntu00a2n4450mttxygd2n82hrwjxpnej4s3uwgealmp130hfsqqxrxtxf");
  await page.getByRole("button", { name: "Connect key" }).click();

  await expect(page.locator(".mc-vault [role=alert]")).toContainText(
    "That is a vault address. Paste the 64-character x-only public key instead.",
  );
  expect(connectCalls).toBe(0);
});

/**
 * Merchant Xverse connect removed (15 Dec 2026, receive-only audit high).
 * A key registered from Xverse before removal is the same merchant-custody
 * record as a pasted vault key: Settings must show the state plainly, warn
 * off seed pasting, and keep the switch paths (vault key / demo) open —
 * with no Connect Xverse surface anywhere.
 */
test("merchant-custody key shows switch guidance and no Connect Xverse", async ({ page }) => {
  await page.route("**/api/tachi/merchant-vault", (route) => {
    if (route.request().method() !== "GET") return route.continue();
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          custody: "merchant",
          custodyLabel: "Your key (you hold it)",
          xOnlyKey: "d581fae4" + "ab".repeat(28),
          spendableSats: "5000",
        },
      }),
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [name, theme] of [["settings-390", "light"], ["settings-390-dark", "dark"]] as const) {
    await page.goto("/#settings");
    await page.evaluate((value) => window.localStorage.setItem("satsloom-theme", value), theme);
    await page.reload();
    await expect(page.locator(".mc-vault")).toContainText("Your key is connected");
    await expect(page.locator(".mc-vault")).toContainText("you register it by signing in the console");
    await expect(page.locator(".mc-vault")).toContainText("Never paste a wallet seed phrase");
    await expect(page.getByRole("button", { name: /connect xverse/i })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /open in xverse/i })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Use demo vault" })).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    if (process.env.SCREENSHOT_DIR) {
      await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/${name}.png`, fullPage: true });
    }
  }
});
