import { expect, test } from "@playwright/test";

const stamp = Date.now();

test("register, charge at POS, customer pays, CSV exports, sign out gates console", async ({ page, context }) => {
  await page.goto("/#register");
  await page.locator("form.mc-form label").first().locator("input").fill(`Ada Stores ${stamp}`);
  await page.locator("input[type=email]").fill(`ada-${stamp}@example.com`);
  await page.locator("input[type=password]").fill("correct horse battery");
  await page.getByRole("button", { name: "Create store" }).click();

  // Lands on entry choice for the new store, no operator token needed.
  await expect(page.getByRole("heading", { name: new RegExp(`Ada Stores ${stamp}`) })).toBeVisible();
  await expect(page.getByLabel("Operator token")).toHaveCount(0);
  await expect(page.getByRole("radio", { name: /Use Tachi vault key/ })).toBeVisible();

  const token = await page.evaluate(() => localStorage.getItem("satsloom-session-token"));
  expect(token).toBeTruthy();
  const headers = { authorization: `Bearer ${token}` };
  const settings = await page.request.post("/api/store/settings", { headers, data: { sandbox: true } });
  expect(settings.ok()).toBeTruthy();

  // POS charge as the signed-in merchant.
  await page.goto("/#pos");
  for (const key of ["1", "0", "0", "0"]) {
    await page.getByRole("button", { name: key, exact: true }).click();
  }
  await page.getByRole("button", { name: "Charge" }).click();
  await expect(page.getByText("Waiting for payment…")).toBeVisible();

  const list = await page.request.get("/api/invoices?limit=5", { headers });
  const rows = (await list.json()).data.invoices as Array<{ id: string; memo?: string; merchantStatus: string }>;
  const posInvoice = rows.find((row) => row.memo === "Point of sale" && row.merchantStatus === "New");
  expect(posInvoice).toBeTruthy();

  const customer = await context.newPage();
  await customer.goto(`/#checkout/${posInvoice!.id}`);
  await customer.getByRole("button", { name: "Mark as paid (test)" }).click();
  await expect(customer.getByRole("heading", { name: "Paid" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Paid" })).toBeVisible({ timeout: 10_000 });

  // CSV export carries the sale, never a checkout token.
  await page.goto("/#invoices");
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV" }).click();
  const download = await downloadPromise;
  const path = await download.path();
  const { readFileSync } = await import("node:fs");
  const csv = readFileSync(path!, "utf8");
  expect(csv).toContain(posInvoice!.id);
  expect(csv).not.toContain(token!);

  // Rename in Settings, then sign out: console shows the gate, no fake zeros.
  await page.goto("/#settings");
  await expect(page.getByText(`ada-${stamp}@example.com`).first()).toBeVisible();
  await page.locator("section[aria-label=Account] label").first().locator("input").fill(`Ada Stores Renamed ${stamp}`);
  await page.getByRole("button", { name: "Rename store" }).click();
  await expect(page.getByText("Store renamed.")).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).first().click();
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await page.goto("/#dashboard");
  // Demo-mode API still serves the legacy store unauthenticated in e2e;
  // the account store data must not be what renders.
  await expect(page.getByText(`Ada Stores Renamed ${stamp}`)).toHaveCount(0);
});

test("cross-store access is denied", async ({ page }) => {
  const register = async (label: string) => {
    const response = await page.request.post("/api/auth/register", {
      data: { email: `${label}-${stamp}@example.com`, password: "correct horse battery", storeName: `${label} ${stamp}` },
    });
    expect(response.ok()).toBeTruthy();
    return (await response.json()).data as { sessionToken: string };
  };
  const a = await register("alpha");
  const b = await register("beta");
  const aHeaders = { authorization: `Bearer ${a.sessionToken}` };
  const bHeaders = { authorization: `Bearer ${b.sessionToken}` };

  const created = await page.request.post("/api/invoices", {
    headers: aHeaders,
    data: { amountSats: 2100, memo: `Alpha only ${stamp}` },
  });
  expect(created.ok()).toBeTruthy();
  const invoice = (await created.json()).data as { id: string };

  const bRead = await page.request.get(`/api/invoices/${invoice.id}`, { headers: bHeaders });
  expect(bRead.status()).toBe(404);
  const bList = await page.request.get("/api/invoices?limit=50", { headers: bHeaders });
  expect(JSON.stringify((await bList.json()).data)).not.toContain(invoice.id);
  const bExport = await page.request.get("/api/invoices/export.csv", { headers: bHeaders });
  expect(await bExport.text()).not.toContain(invoice.id);
  const bRefund = await page.request.post(`/api/invoices/${invoice.id}/refund`, { headers: bHeaders, data: {} });
  expect(bRefund.status()).toBe(404);
});

test("registered store pay-instant is capped with honest checkout copy", async ({ page }) => {
  const register = await page.request.post("/api/auth/register", {
    data: { email: `capped-${stamp}@example.com`, password: "correct horse battery", storeName: `Capped ${stamp}` },
  });
  expect(register.ok()).toBeTruthy();
  const { sessionToken } = (await register.json()).data as { sessionToken: string };
  const headers = { authorization: `Bearer ${sessionToken}` };

  const created = await page.request.post("/api/invoices", {
    headers,
    data: { amountSats: 5000, memo: `Capped demo ${stamp}` },
  });
  expect(created.ok()).toBeTruthy();
  const invoice = (await created.json()).data as {
    id: string;
    checkoutToken: string;
    payInstantDemo: { capped: boolean; storeRemainingSats: string };
  };
  expect(invoice.payInstantDemo.capped).toBe(true);
  expect(invoice.payInstantDemo.storeRemainingSats).toBe("2500");

  // Self-dealt oversized invoice: the demo pool refuses, naming the cap.
  const refused = await page.request.post(`/api/tachi/invoices/${invoice.id}/pay-instant`, {
    headers: { authorization: `Checkout ${invoice.checkoutToken}` },
    data: {},
  });
  expect(refused.status()).toBe(403);
  expect((await refused.json()).error).toContain("capped at 2,500 sats per invoice");

  // Checkout copy says the same before anyone taps.
  await page.goto(`/#checkout/${invoice.id}/${invoice.checkoutToken}`);
  await expect(page.getByText(/Demo pool: this store can settle up to 2,500 more sats instantly/)).toBeVisible();
  await expect(page.getByText(/Larger invoices pay with Xverse/)).toBeVisible();
});
