import { expect, test } from "@playwright/test";

const stamp = Date.now();

test("merchant adds a webhook endpoint, sees the secret once, tests, disables, deletes", async ({ page }) => {
  const register = await page.request.post("/api/auth/register", {
    data: {
      email: `hooks-${stamp}@example.com`,
      password: "correct horse battery",
      storeName: `Hooks ${stamp}`,
    },
  });
  expect(register.ok()).toBeTruthy();
  const { sessionToken } = (await register.json()).data as { sessionToken: string };
  await page.addInitScript((token) => {
    localStorage.setItem("satsloom-session-token", token);
  }, sessionToken);

  await page.goto("/#developer");
  await expect(page.getByRole("heading", { name: "Webhooks" })).toBeVisible();
  await expect(page.getByText("No webhook endpoints yet.")).toBeVisible();

  // A private-network target is refused in the console, with the reason.
  await page.getByLabel("Endpoint address").fill("https://169.254.169.254/latest/meta-data");
  await page.getByRole("button", { name: "Add endpoint" }).click();
  await expect(page.getByRole("alert")).toContainText("public https:// address");

  await page.getByLabel("Endpoint address").fill("https://hooks.example.com/satsloom");
  await page.getByLabel("Description").fill("Shop backend");
  await page.getByRole("button", { name: "Add endpoint" }).click();

  // The signing secret is shown once, with a copy action.
  await expect(page.getByText("Copy this signing secret now. It will not be shown again.")).toBeVisible();
  await expect(page.locator("code", { hasText: "whsec_" })).toBeVisible();
  await expect(page.getByText("https://hooks.example.com/satsloom")).toBeVisible();
  await expect(page.getByText(/Shop backend · Enabled · secret whsec_/)).toBeVisible();

  // Reloading never shows the secret again.
  await page.reload();
  await expect(page.getByText("https://hooks.example.com/satsloom")).toBeVisible();
  await expect(page.locator("code", { hasText: "whsec_" })).toHaveCount(0);

  // Test delivery lands in the log (the example host cannot receive it, so
  // it stays pending/retrying or dead-letters — either way it is visible
  // with its attempts and error, not silently lost).
  await page.getByRole("button", { name: "Send test" }).click();
  await expect(page.getByText("webhook.test")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/attempt/).first()).toBeVisible();

  // Disable, then delete.
  await page.getByRole("button", { name: "Disable" }).click();
  await expect(page.getByText(/Shop backend · Disabled/)).toBeVisible();
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText("No webhook endpoints yet.")).toBeVisible();
});

test("webhook endpoints are store-scoped over the API", async ({ page }) => {
  const register = async (label: string) => {
    const response = await page.request.post("/api/auth/register", {
      data: {
        email: `${label}-hooks-${stamp}@example.com`,
        password: "correct horse battery",
        storeName: `${label} hooks ${stamp}`,
      },
    });
    expect(response.ok()).toBeTruthy();
    return (await response.json()).data as { sessionToken: string };
  };
  const a = await register("alpha");
  const b = await register("beta");
  const aHeaders = { authorization: `Bearer ${a.sessionToken}` };
  const bHeaders = { authorization: `Bearer ${b.sessionToken}` };

  const created = await page.request.post("/api/webhook-endpoints", {
    headers: aHeaders,
    data: { url: "https://hooks.example.com/alpha" },
  });
  expect(created.status()).toBe(201);
  const endpoint = (await created.json()).data as { id: string; secret: string };
  expect(endpoint.secret).toMatch(/^whsec_/);

  const listB = await page.request.get("/api/webhook-endpoints", { headers: bHeaders });
  expect((await listB.json()).data.endpoints).toEqual([]);
  const patchB = await page.request.patch(`/api/webhook-endpoints/${endpoint.id}`, {
    headers: bHeaders,
    data: { enabled: false },
  });
  expect(patchB.status()).toBe(404);
  const testB = await page.request.post(`/api/webhook-endpoints/${endpoint.id}/test`, {
    headers: bHeaders,
    data: {},
  });
  expect(testB.status()).toBe(404);
});
