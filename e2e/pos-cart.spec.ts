import { expect, test, type Page } from "@playwright/test";

const stamp = Date.now();
const coffee = `Coffee ${stamp}`;
const cake = `Cake ${stamp}`;

async function overflow(page: Page) {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

test("items CRUD in console, cart charge at POS, till flips to Paid", async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const settings = await page.request.post("/api/store/settings", { data: { sandbox: true, currency: "sats" } });
  expect(settings.ok()).toBeTruthy();

  // Console: add a sats item and a fiat item.
  await page.goto("/#items");
  await expect(page.getByRole("heading", { name: "Items" })).toBeVisible();
  await page.getByLabel("Name", { exact: true }).fill(coffee);
  await page.getByLabel("Price", { exact: true }).fill("2100");
  await page.getByRole("button", { name: "Add item" }).click();
  await expect(page.getByText("2,100 sats")).toBeVisible();

  await page.getByLabel("Name", { exact: true }).fill(cake);
  await page.getByLabel("Priced in").selectOption("USD");
  await page.getByLabel("Price", { exact: true }).fill("4.50");
  await page.getByRole("button", { name: "Add item" }).click();
  await expect(page.getByText("$4.50")).toBeVisible();

  // Edit the coffee price; hide and re-show the cake.
  const coffeeRow = page.locator(".item-list li", { hasText: coffee });
  await coffeeRow.getByRole("button", { name: "Edit" }).click();
  const editForm = page.locator(".item-edit");
  await editForm.getByLabel("Price", { exact: true }).fill("2500");
  await editForm.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("2,500 sats")).toBeVisible();

  const cakeRow = page.locator(".item-list li", { hasText: cake });
  await cakeRow.getByRole("button", { name: "Hide" }).click();
  await expect(page.getByText(/Hidden from till/)).toBeVisible();
  await cakeRow.getByRole("button", { name: "Show" }).click();
  await expect(page.getByText(/Hidden from till/)).toHaveCount(0);

  // POS opens on Items because the store has some. Build the cart.
  await page.goto("/#pos");
  await expect(page.getByRole("tab", { name: /Items/ })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: `Add ${coffee}, 2,500 sats` }).click();
  await page.getByRole("button", { name: `Add one ${coffee}` }).click();
  await page.getByRole("button", { name: `Add ${cake}, $4.50` }).click();
  await expect(page.getByText(`2× ${coffee}`)).toBeVisible();
  await expect(page.getByText("5,000 sats + $4.50")).toBeVisible();
  expect(await overflow(page)).toBeLessThanOrEqual(0);

  // Charge: server totals the cart, QR waits, lines stay on screen.
  await page.getByRole("button", { name: "Charge" }).click();
  await expect(page.getByText("Waiting for payment…")).toBeVisible();
  await expect(page.getByText(`2× ${coffee}`)).toBeVisible();
  await expect(page.getByText(`1× ${cake}`)).toBeVisible();

  const invoices = await page.request.get("/api/invoices?limit=5");
  const rows = (await invoices.json()).data.invoices as Array<any>;
  const sale = rows.find((row) => row.memo === `2× ${coffee}, 1× ${cake}` && row.merchantStatus === "New");
  expect(sale).toBeTruthy();
  expect(sale.posCart.totals).toEqual([
    { currency: "sats", amount: "5000" },
    { currency: "USD", amount: "4.50" },
  ]);
  // $4.50 converted on top of the 5,000 sats.
  expect(Number(sale.amountSats)).toBeGreaterThan(5000);

  // Customer pays; the till flips to Paid with the cart on it.
  const customer = await context.newPage();
  await customer.goto(`/#checkout/${sale.id}`);
  await customer.getByRole("button", { name: "Mark as paid (test)" }).click();
  await expect(customer.getByRole("heading", { name: "Paid" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Paid" })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(`2× ${coffee}`)).toBeVisible();

  // New sale clears the cart.
  await page.getByRole("button", { name: "New sale" }).click();
  await expect(page.getByRole("button", { name: "Charge" })).toBeDisabled();
  await expect(page.getByText("Tap an item to start the cart.")).toBeVisible();
});

test("POS cart and Items have no overflow at 320/390/desktop, light and dark", async ({ page }) => {
  const settings = await page.request.post("/api/store/settings", { data: { sandbox: true, currency: "sats" } });
  expect(settings.ok()).toBeTruthy();
  const longName = `Extraordinarily long named item ${stamp}`;
  const created = await page.request.post("/api/items", {
    data: { name: longName, currency: "NGN", price: "12500" },
  });
  expect(created.ok()).toBeTruthy();

  for (const theme of ["light", "dark"]) {
    await page.goto("/");
    await page.evaluate((value) => localStorage.setItem("satsloom-theme", value), theme);
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/#pos");
      await expect(page.getByRole("button", { name: new RegExp(`Add ${longName}`) })).toBeVisible();
      await page.getByRole("button", { name: new RegExp(`Add ${longName}`) }).click();
      expect(await overflow(page), `pos ${theme} ${width}`).toBeLessThanOrEqual(0);
      await page.goto("/#items");
      await expect(page.getByRole("heading", { name: "Items" })).toBeVisible();
      expect(await overflow(page), `items ${theme} ${width}`).toBeLessThanOrEqual(0);
      // Mobile tab bar survives on the console at phone widths.
      if (width < 760) await expect(page.locator(".mc-tabbar")).toBeVisible();
    }
  }
});

test("add item inline at POS, tap into cart, charge", async ({ page }) => {
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    const settings = await page.request.post("/api/store/settings", { data: { sandbox: true, currency: "NGN" } });
    expect(settings.ok()).toBeTruthy();
    const seed = await page.request.post("/api/items", {
      data: { name: `Seed ${stamp}`, currency: "NGN", price: "1000" },
    });
    expect(seed.ok()).toBeTruthy();
    const fresh = `Fresh ${stamp}`;

    await page.goto("/#pos");
    await expect(page.getByRole("tab", { name: /Items/ })).toHaveAttribute("aria-selected", "true");
    // The dashed tile is the discoverable way in — no Settings hunt.
    await page.getByRole("button", { name: "Add a new item" }).click();
    await expect(page.getByRole("heading", { name: "Add item" })).toBeVisible();
    await page.getByLabel("Name", { exact: true }).fill(fresh);
    await page.getByLabel("Price", { exact: true }).fill("750");
    await page.getByLabel("Priced in").selectOption("NGN");
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await page.getByRole("button", { name: "Add item", exact: true }).click();

    // It lands in the grid immediately and taps into the cart.
    await expect(page.getByText(`${fresh} added`)).toBeVisible();
    await page.getByRole("button", { name: `Add ${fresh}, ₦750.00` }).click();
    await expect(page.getByText(`1× ${fresh}`)).toBeVisible();
    await page.getByRole("button", { name: "Charge" }).click();
    await expect(page.getByText("Waiting for payment…")).toBeVisible();
    await expect(page.getByText(`1× ${fresh}`)).toBeVisible();
  } finally {
    // Serial suite, one shared store: do not leak NGN into later specs.
    await page.request.post("/api/store/settings", { data: { sandbox: true, currency: "sats" } });
  }
});
