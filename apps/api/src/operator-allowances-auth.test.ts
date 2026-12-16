import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * Operator allowances auth (production, non-demo): a signed-in merchant
 * plus the real operator token lists and grants; a wrong token — for
 * example a vault address pasted together with the token — gets a
 * clear "token was not accepted" 401, never "Sign in to continue."
 */

const ORIGINAL_ENV = { ...process.env };
const OPERATOR_TOKEN = "operator-allowances-auth-test-token";

process.env.SATSLOOM_DEMO_MODE = "false";
process.env.NODE_ENV = "production";
process.env.VERCEL = "1";
process.env.SATSLOOM_ADMIN_TOKEN = OPERATOR_TOKEN;
process.env.SATSLOOM_ACCOUNTS_FILE = join(mkdtempSync(join(tmpdir(), "satsloom-allowance-auth-accounts-")), "accounts.json");
process.env.SATSLOOM_COMMERCE_FILE = join(mkdtempSync(join(tmpdir(), "satsloom-allowance-auth-commerce-")), "commerce.json");

vi.resetModules();
const { app } = await import("./server.js");

afterAll(async () => {
  await app.close();
  process.env = ORIGINAL_ENV;
});

async function registerStore() {
  const stamp = Date.now();
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email: `allowance-auth-${stamp}@example.com`, password: "correct horse battery", storeName: "Allowance Auth Store" },
  });
  expect(response.statusCode).toBe(201);
  const data = response.json().data;
  return { storeId: data.store.id as string, sessionHeaders: { authorization: `Bearer ${data.sessionToken}` } };
}

describe("operator allowances auth (production)", () => {
  it("signed-in merchant plus valid operator token lists and grants", async () => {
    const { storeId, sessionHeaders } = await registerStore();

    // The merchant session alone still cannot raise its own cap.
    const selfGrant = await app.inject({
      method: "PUT",
      url: `/api/operator/pay-instant-allowances/${storeId}`,
      headers: sessionHeaders,
      payload: { perInvoiceCapSats: "10000", lifetimeCapSats: "30000" },
    });
    expect(selfGrant.statusCode).toBe(403);
    expect(selfGrant.json().error).toMatch(/cannot raise its own cap/);

    const operatorHeaders = { authorization: `Bearer ${OPERATOR_TOKEN}` };
    const listed = await app.inject({ method: "GET", url: "/api/operator/pay-instant-allowances", headers: operatorHeaders });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().data.stores.some((row: any) => row.store.id === storeId)).toBe(true);

    const granted = await app.inject({
      method: "PUT",
      url: `/api/operator/pay-instant-allowances/${storeId}`,
      headers: operatorHeaders,
      payload: { perInvoiceCapSats: "10000", lifetimeCapSats: "30000" },
    });
    expect(granted.statusCode).toBe(200);
    const row = granted.json().data.stores.find((entry: any) => entry.store.id === storeId);
    expect(row.allowance).toMatchObject({ approved: true, perInvoiceCapSats: "10000", storeRemainingSats: "30000" });
  });

  it("wrong token gets a clear not-accepted 401, never sign-in", async () => {
    // Vault address pasted together with the token, as happened live.
    const pastedTogether = `tb1pvntu00a2n4450mttxygd2n82hrwjxpnej4s3uwgealmpl30hfsqqxrxtxf${OPERATOR_TOKEN}`;
    for (const bad of [pastedTogether, "not-the-operator-token"]) {
      const response = await app.inject({
        method: "GET",
        url: "/api/operator/pay-instant-allowances",
        headers: { authorization: `Bearer ${bad}` },
      });
      expect(response.statusCode).toBe(401);
      expect(response.json().error).toMatch(/operator token was not accepted/);
      expect(response.json().error).toMatch(/paste only the token itself/);
      expect(response.json().error).not.toMatch(/Sign in to continue/);
    }
  });

  it("no token gets operator-token guidance, never sign-in", async () => {
    const response = await app.inject({ method: "GET", url: "/api/operator/pay-instant-allowances" });
    expect(response.statusCode).toBe(401);
    expect(response.json().error).toMatch(/Operator token needed/);
    expect(response.json().error).not.toMatch(/Sign in to continue/);
  });
});
