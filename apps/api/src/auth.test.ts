import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { app } from "./server.js";
import { LEGACY_STORE_ID, loadAccounts, resetAccounts } from "./accounts.ts";
import { resetCommerce } from "./commerce.ts";
import {
  clearMerchantVault,
  ensureMerchantVault,
  getMerchantVault,
  restoreMerchantVault,
  setTachiMerchantVaultAdapterFactory,
} from "./tachi-merchant-vault.ts";
import { setWebhookPoster } from "./webhook-poster.ts";
import type { TachiAdapter } from "@satsloom/tachi-adapter";

/**
 * Merchant accounts + store scoping, in the demo/test environment where
 * unauthenticated calls still reach the legacy demo store. Production
 * refusal of unauthenticated invoice creation is proven in
 * live-mode.test.ts; here a presented session must scope everything to
 * its own store, and another store's resources answer 404.
 */

const PASSWORD = "correct horse battery";
const X_ONLY_A = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const X_ONLY_B = "c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "satsloom-auth-"));
  process.env.SATSLOOM_TACHI_MERCHANT_VAULT_FILE = join(dir, "merchant-vault.json");
  resetAccounts();
  resetCommerce();
  clearMerchantVault();
  setWebhookPoster(null);
});

afterEach(() => {
  resetAccounts();
  resetCommerce();
  clearMerchantVault();
  setTachiMerchantVaultAdapterFactory(null);
  setWebhookPoster(null);
  delete process.env.SATSLOOM_TACHI_MERCHANT_VAULT_FILE;
  delete process.env.SATSLOOM_ACCOUNTS_FILE;
  delete process.env.SATSLOOM_WEBHOOK_ALLOWED_ORIGINS;
  delete process.env.SATSLOOM_WEBHOOK_SECRET;
  rmSync(dir, { recursive: true, force: true });
});

type Merchant = {
  account: { id: string; email: string };
  store: { id: string; name: string };
  sessionToken: string;
  expiresAt: string;
  headers: { authorization: string };
};

async function register(email: string, storeName: string, password = PASSWORD): Promise<Merchant> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, password, storeName },
  });
  expect(response.statusCode).toBe(201);
  const data = response.json().data;
  return { ...data, headers: { authorization: `Bearer ${data.sessionToken}` } };
}

async function createInvoice(merchant: Merchant, memo: string, extra: Record<string, unknown> = {}) {
  const response = await app.inject({
    method: "POST",
    url: "/api/invoices",
    headers: merchant.headers,
    payload: { amountSats: "5000", memo, ...extra },
  });
  expect(response.statusCode).toBe(200);
  return response.json().data;
}

describe("merchant accounts", () => {
  it("registers, reads me, renames the store, logs in and out", async () => {
    const merchant = await register("ada@example.com", "Ada's Shop");
    expect(merchant.account.email).toBe("ada@example.com");
    expect(merchant.store.name).toBe("Ada's Shop");
    expect(merchant.sessionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(merchant.expiresAt)).toBeGreaterThan(Date.now());

    const me = await app.inject({ method: "GET", url: "/api/auth/me", headers: merchant.headers });
    expect(me.statusCode).toBe(200);
    expect(me.json().data).toEqual({ account: merchant.account, store: merchant.store });

    const renamed = await app.inject({
      method: "PATCH",
      url: "/api/auth/store",
      headers: merchant.headers,
      payload: { name: "Ada's Bigger Shop" },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().data.store).toEqual({ id: merchant.store.id, name: "Ada's Bigger Shop" });

    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "ADA@example.com", password: PASSWORD },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().data.account.id).toBe(merchant.account.id);
    expect(login.json().data.store.id).toBe(merchant.store.id);

    const logout = await app.inject({ method: "POST", url: "/api/auth/logout", headers: merchant.headers, payload: {} });
    expect(logout.statusCode).toBe(204);
    const afterLogout = await app.inject({ method: "GET", url: "/api/auth/me", headers: merchant.headers });
    expect(afterLogout.statusCode).toBe(401);
    // A revoked session is denied outright, never downgraded to the demo store.
    const create = await app.inject({
      method: "POST",
      url: "/api/invoices",
      headers: merchant.headers,
      payload: { amountSats: "100" },
    });
    expect(create.statusCode).toBe(401);
  });

  it("validates input and answers duplicate registration generically", async () => {
    const short = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "short@example.com", password: "too-short", storeName: "Short" },
    });
    expect(short.statusCode).toBe(400);
    expect(short.json().error).toMatch(/at least 10/);

    const badEmail = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "not-an-email", password: PASSWORD, storeName: "Bad" },
    });
    expect(badEmail.statusCode).toBe(400);

    await register("dup@example.com", "First");
    const duplicate = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { email: "dup@example.com", password: PASSWORD, storeName: "Second" },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error).toBe("Could not create that account. Try signing in, or use a different email.");
    expect(JSON.stringify(duplicate.json())).not.toContain("dup@example.com");
  });

  it("login failure is identical for unknown email and wrong password", async () => {
    await register("known@example.com", "Known");
    const unknown = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "ghost@example.com", password: PASSWORD },
    });
    const wrong = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "known@example.com", password: "wrong password entirely" },
    });
    expect(unknown.statusCode).toBe(401);
    expect(wrong.statusCode).toBe(401);
    expect(unknown.json().error).toBe(wrong.json().error);
    expect(unknown.json().data).toBeNull();
    expect(wrong.json().data).toBeNull();
  });

  it("change-password revokes other sessions and the old password", async () => {
    const merchant = await register("change@example.com", "Change");
    const second = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "change@example.com", password: PASSWORD },
    });
    const secondHeaders = { authorization: `Bearer ${second.json().data.sessionToken}` };

    const wrongCurrent = await app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: merchant.headers,
      payload: { currentPassword: "not the password", newPassword: "a brand new password" },
    });
    expect(wrongCurrent.statusCode).toBe(401);

    const changed = await app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: merchant.headers,
      payload: { currentPassword: PASSWORD, newPassword: "a brand new password" },
    });
    expect(changed.statusCode).toBe(200);

    const otherSession = await app.inject({ method: "GET", url: "/api/auth/me", headers: secondHeaders });
    expect(otherSession.statusCode).toBe(401);
    const ownSession = await app.inject({ method: "GET", url: "/api/auth/me", headers: merchant.headers });
    expect(ownSession.statusCode).toBe(200);

    const oldLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "change@example.com", password: PASSWORD },
    });
    expect(oldLogin.statusCode).toBe(401);
    const newLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "change@example.com", password: "a brand new password" },
    });
    expect(newLogin.statusCode).toBe(200);
  });

  it("rate-limits auth attempts per IP and email", async () => {
    await register("limited@example.com", "Limited");
    // Registration already spent one attempt of the shared budget.
    for (let attempt = 0; attempt < 9; attempt += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { email: "limited@example.com", password: "wrong password entirely" },
      });
      expect(response.statusCode).toBe(401);
    }
    const limited = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "limited@example.com", password: PASSWORD },
    });
    expect(limited.statusCode).toBe(429);
    // A different email keeps its own budget.
    const other = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { email: "someone-else@example.com", password: PASSWORD },
    });
    expect(other.statusCode).toBe(401);
  });

  it("rate-limits by resolved client chain, so another chain cannot lock a victim out", async () => {
    // Simulated Vercel-rewrite -> Render chains (see client-ip.ts):
    // XFF "client, vercelEgress, edge", CF-Connecting-IP = egress.
    const chain = (client: string, connecting = "203.0.113.50") => ({
      "x-forwarded-for": `${client}, ${connecting}, 104.23.160.178`,
      "cf-connecting-ip": connecting,
    });
    const victimChain = chain("198.51.100.10");
    const attackerChain = chain("192.0.2.77");
    // Direct to Render spoofing the victim's IP as the XFF candidate:
    // the connecting IP is still the attacker's real address.
    const spoofChain = chain("198.51.100.10", "192.0.2.77");

    const registered = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      headers: victimChain,
      payload: { email: "chain-victim@example.com", password: PASSWORD, storeName: "Chain Victim" },
    });
    expect(registered.statusCode).toBe(201);

    for (const headers of [attackerChain, spoofChain]) {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const response = await app.inject({
          method: "POST",
          url: "/api/auth/login",
          headers,
          payload: { email: "chain-victim@example.com", password: "wrong password entirely" },
        });
        expect(response.statusCode).toBe(401);
      }
      const limited = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers,
        payload: { email: "chain-victim@example.com", password: "wrong password entirely" },
      });
      expect(limited.statusCode).toBe(429);
    }

    // The victim on their own chain is not locked out by either attacker.
    const victimLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: victimChain,
      payload: { email: "chain-victim@example.com", password: PASSWORD },
    });
    expect(victimLogin.statusCode).toBe(200);
  });

  it("stores scrypt password hashes and hashed session tokens only", async () => {
    const file = join(dir, "accounts.json");
    process.env.SATSLOOM_ACCOUNTS_FILE = file;
    const merchant = await register("persisted@example.com", "Persisted");
    const raw = readFileSync(file, "utf8");
    expect(raw).toContain("scrypt$16384$8$1$");
    expect(raw).not.toContain(PASSWORD);
    expect(raw).not.toContain(merchant.sessionToken);
    expect(raw).toContain(createHash("sha256").update(merchant.sessionToken).digest("hex"));

    // Reload from disk: the account and session survive a restart.
    loadAccounts();
    const me = await app.inject({ method: "GET", url: "/api/auth/me", headers: merchant.headers });
    expect(me.statusCode).toBe(200);
    expect(me.json().data.store.name).toBe("Persisted");
  });
});

describe("store scoping", () => {
  it("keeps invoices, export, refund and test-pay inside the owning store", async () => {
    const a = await register("a@example.com", "Store A");
    const b = await register("b@example.com", "Store B");
    const invoice = await createInvoice(a, "a-only invoice", { buyerEmail: "buyer@example.com" });
    expect(invoice.storeId).toBe(a.store.id);
    expect(invoice.storeName).toBe("Store A");

    const listA = await app.inject({ method: "GET", url: "/api/invoices?books=all", headers: a.headers });
    expect(listA.json().data.invoices.some((row: any) => row.id === invoice.id)).toBe(true);
    const listB = await app.inject({ method: "GET", url: "/api/invoices?books=all", headers: b.headers });
    expect(listB.json().data.invoices.some((row: any) => row.id === invoice.id)).toBe(false);

    const detailB = await app.inject({ method: "GET", url: `/api/invoices/${invoice.id}`, headers: b.headers });
    expect(detailB.statusCode).toBe(404);
    const detailA = await app.inject({ method: "GET", url: `/api/invoices/${invoice.id}`, headers: a.headers });
    expect(detailA.json().data.buyerEmail).toBe("buyer@example.com");
    // The customer checkout read stays account-free and checkout-safe.
    const detailPublic = await app.inject({ method: "GET", url: `/api/invoices/${invoice.id}` });
    expect(detailPublic.statusCode).toBe(200);
    expect(detailPublic.json().data.buyerEmail).toBeUndefined();
    expect(detailPublic.json().data.storeName).toBe("Store A");
    const detailCheckout = await app.inject({
      method: "GET",
      url: `/api/invoices/${invoice.id}`,
      headers: { authorization: `Checkout ${invoice.checkoutToken}` },
    });
    expect(detailCheckout.json().data.buyerEmail).toBe("buyer@example.com");

    const exportB = await app.inject({ method: "GET", url: "/api/invoices/export.csv?books=all", headers: b.headers });
    expect(exportB.body).not.toContain(invoice.id);
    const exportA = await app.inject({ method: "GET", url: "/api/invoices/export.csv?books=all", headers: a.headers });
    expect(exportA.body).toContain(invoice.id);

    const refundB = await app.inject({
      method: "POST",
      url: `/api/invoices/${invoice.id}/refund`,
      headers: b.headers,
      payload: {},
    });
    expect(refundB.statusCode).toBe(404);

    // Test-pay: B cannot settle A's sandbox invoice; A can.
    await app.inject({ method: "POST", url: "/api/store/settings", headers: a.headers, payload: { sandbox: true } });
    const sandboxInvoice = await createInvoice(a, "a sandbox invoice");
    expect(sandboxInvoice.sandbox).toBe(true);
    const testPayB = await app.inject({
      method: "POST",
      url: `/api/invoices/${sandboxInvoice.id}/test-pay`,
      headers: b.headers,
      payload: {},
    });
    expect(testPayB.statusCode).toBe(404);
    const testPayA = await app.inject({
      method: "POST",
      url: `/api/invoices/${sandboxInvoice.id}/test-pay`,
      headers: a.headers,
      payload: {},
    });
    expect(testPayA.statusCode).toBe(200);
    expect(testPayA.json().data.merchantStatus).toBe("Settled");

    const overviewB = await app.inject({ method: "GET", url: "/api/overview", headers: b.headers });
    expect(overviewB.json().data.invoiceCount).toBe(0);
    expect(overviewB.json().data.payInstantPool).toBeNull();
    const overviewA = await app.inject({ method: "GET", url: "/api/overview", headers: a.headers });
    expect(overviewA.json().data.storeName).toBe("Store A");
    expect(overviewA.json().data.settledCount).toBe(1);
  });

  it("scopes payment links, keys, settings, payouts and webhooks", async () => {
    const a = await register("links-a@example.com", "Links A");
    const b = await register("links-b@example.com", "Links B");

    const link = await app.inject({
      method: "POST",
      url: "/api/payment-links",
      headers: a.headers,
      payload: { title: "Coffee", kind: "fixed", currency: "sats", amount: "2100" },
    });
    expect(link.statusCode).toBe(200);
    const linkId = link.json().data.id;
    const linksB = await app.inject({ method: "GET", url: "/api/payment-links", headers: b.headers });
    expect(linksB.json().data.links).toEqual([]);
    const disableB = await app.inject({
      method: "POST",
      url: `/api/payment-links/${linkId}/disable`,
      headers: b.headers,
      payload: {},
    });
    expect(disableB.statusCode).toBe(404);
    // The public pay page names A's store and issues into A.
    const payPage = await app.inject({ method: "GET", url: `/api/pay/links/${linkId}` });
    expect(payPage.json().data.storeName).toBe("Links A");
    const paid = await app.inject({ method: "POST", url: `/api/pay/links/${linkId}`, payload: {} });
    expect(paid.statusCode).toBe(200);
    const listA = await app.inject({ method: "GET", url: "/api/invoices?books=all", headers: a.headers });
    expect(listA.json().data.invoices.some((row: any) => row.id === paid.json().data.invoiceId)).toBe(true);
    const listB = await app.inject({ method: "GET", url: "/api/invoices?books=all", headers: b.headers });
    expect(listB.json().data.invoices.some((row: any) => row.id === paid.json().data.invoiceId)).toBe(false);

    const key = await app.inject({
      method: "POST",
      url: "/api/keys",
      headers: a.headers,
      payload: { label: "Shop key", scopes: ["invoices:write", "invoices:read"] },
    });
    expect(key.statusCode).toBe(200);
    const secret = key.json().data.secret as string;
    const keysB = await app.inject({ method: "GET", url: "/api/keys", headers: b.headers });
    expect(keysB.json().data.keys).toEqual([]);
    const revokeB = await app.inject({
      method: "POST",
      url: `/api/keys/${key.json().data.id}/revoke`,
      headers: b.headers,
      payload: {},
    });
    expect(revokeB.statusCode).toBe(404);
    // The key acts for A only, and cannot reach console routes.
    const keyed = await app.inject({
      method: "POST",
      url: "/api/invoices",
      headers: { authorization: `Bearer ${secret}` },
      payload: { amountSats: "1000", memo: "keyed invoice" },
    });
    expect(keyed.statusCode).toBe(200);
    expect(keyed.json().data.storeId).toBe(a.store.id);
    const keySettings = await app.inject({
      method: "GET",
      url: "/api/store/settings",
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(keySettings.statusCode).toBe(403);

    await app.inject({
      method: "POST",
      url: "/api/store/settings",
      headers: a.headers,
      payload: { currency: "USD", sandbox: true },
    });
    const settingsB = await app.inject({ method: "GET", url: "/api/store/settings", headers: b.headers });
    expect(settingsB.json().data).toMatchObject({ currency: "sats", sandbox: false, storeName: "Links B" });
    const settingsA = await app.inject({ method: "GET", url: "/api/store/settings", headers: a.headers });
    expect(settingsA.json().data).toMatchObject({ currency: "USD", sandbox: true, storeName: "Links A" });

    const payout = await app.inject({
      method: "POST",
      url: "/api/merchant/payouts",
      headers: a.headers,
      payload: { amountSats: "1000", destination: "tb1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh" },
    });
    expect(payout.statusCode).toBe(200);
    const payoutsB = await app.inject({ method: "GET", url: "/api/merchant/payouts", headers: b.headers });
    expect(payoutsB.json().data).toEqual([]);
    const cancelB = await app.inject({
      method: "POST",
      url: `/api/merchant/payouts/${payout.json().data.id}/cancel`,
      headers: b.headers,
      payload: {},
    });
    expect(cancelB.statusCode).toBe(404);

    process.env.SATSLOOM_WEBHOOK_ALLOWED_ORIGINS = "https://hooks.example";
    process.env.SATSLOOM_WEBHOOK_SECRET = "test-webhook-secret";
    setWebhookPoster(async () => 200);
    await app.inject({
      method: "POST",
      url: "/api/store/settings",
      headers: a.headers,
      payload: { webhookUrl: "https://hooks.example/hook" },
    });
    const hooked = await createInvoice(a, "webhooked invoice");
    const webhooksA = await app.inject({ method: "GET", url: "/api/webhooks", headers: a.headers });
    const row = webhooksA.json().data.find((entry: any) => entry.invoiceId === hooked.id);
    expect(row).toBeTruthy();
    const webhooksB = await app.inject({ method: "GET", url: "/api/webhooks", headers: b.headers });
    expect(webhooksB.json().data.some((entry: any) => entry.invoiceId === hooked.id)).toBe(false);
    const redeliverB = await app.inject({
      method: "POST",
      url: `/api/webhooks/${row.id}/redeliver`,
      headers: b.headers,
      payload: {},
    });
    expect(redeliverB.statusCode).toBe(404);
  });

  it("keeps each store's vault separate from other stores and legacy", async () => {
    const a = await register("vault-a@example.com", "Vault A");
    const b = await register("vault-b@example.com", "Vault B");

    const connectA = await app.inject({
      method: "POST",
      url: "/api/tachi/merchant-vault/connect",
      headers: a.headers,
      payload: { xOnlyKey: X_ONLY_A },
    });
    expect(connectA.statusCode).toBe(200);
    expect(connectA.json().data.storeId).toBe(a.store.id);
    const connectB = await app.inject({
      method: "POST",
      url: "/api/tachi/merchant-vault/connect",
      headers: b.headers,
      payload: { xOnlyKey: X_ONLY_B },
    });
    expect(connectB.statusCode).toBe(200);

    const vaultA = await app.inject({ method: "GET", url: "/api/tachi/merchant-vault", headers: a.headers });
    expect(vaultA.json().data.xOnlyKey).toBe(X_ONLY_A);
    const vaultB = await app.inject({ method: "GET", url: "/api/tachi/merchant-vault", headers: b.headers });
    expect(vaultB.json().data.xOnlyKey).toBe(X_ONLY_B);
    // Neither connect created or clobbered the legacy demo vault.
    expect(getMerchantVault(LEGACY_STORE_ID)).toBeNull();

    // Demo vault creation for a new store does not clobber another store.
    setTachiMerchantVaultAdapterFactory(() => {
      const stub = {
        network: "signet",
        getExplorerUrl: (txid: string) => `https://signet.tachibtcscan.com/tx/${txid}`,
        createVault: async ({ mnemonic }: { mnemonic: string }) => {
          const digest = createHash("sha256").update(mnemonic).digest("hex").slice(0, 16);
          return { id: `tb1p_${digest}`, address: `tb1p_${digest}`, csvDelay: 1008 };
        },
        getFundingAddress: () => "tb1q_funding",
        getVaultXOnlyKey: () => X_ONLY_A,
      };
      return stub as unknown as TachiAdapter;
    });
    const demoA = await ensureMerchantVault(a.store.id);
    const demoB = await ensureMerchantVault(b.store.id);
    expect(demoA.vaultAddress).not.toBe(demoB.vaultAddress);
    expect(getMerchantVault(a.store.id)?.vaultAddress).toBe(demoA.vaultAddress);
    expect(getMerchantVault(LEGACY_STORE_ID)).toBeNull();

    // Both records survive a restart-style restore.
    clearMerchantVault();
    await restoreMerchantVault();
    expect(getMerchantVault(a.store.id)?.vaultAddress).toBe(demoA.vaultAddress);
    expect(getMerchantVault(b.store.id)?.vaultAddress).toBe(demoB.vaultAddress);
  });

  it("idempotency keys and balance pending are per-store", async () => {
    const a = await register("idem-a@example.com", "Idem A");
    const b = await register("idem-b@example.com", "Idem B");
    const headers = (merchant: Merchant) => ({ ...merchant.headers, "idempotency-key": "shared-key-123" });
    const firstA = await app.inject({
      method: "POST", url: "/api/invoices", headers: headers(a),
      payload: { amountSats: "7000", memo: "idem invoice" },
    });
    const replayA = await app.inject({
      method: "POST", url: "/api/invoices", headers: headers(a),
      payload: { amountSats: "7000", memo: "idem invoice" },
    });
    expect(replayA.json().data.id).toBe(firstA.json().data.id);
    const firstB = await app.inject({
      method: "POST", url: "/api/invoices", headers: headers(b),
      payload: { amountSats: "7000", memo: "idem invoice" },
    });
    expect(firstB.statusCode).toBe(200);
    expect(firstB.json().data.id).not.toBe(firstA.json().data.id);
    expect(firstB.json().data.checkoutToken).not.toBe(firstA.json().data.checkoutToken);

    const balanceB = await app.inject({ method: "GET", url: "/api/merchant/balance", headers: b.headers });
    expect(balanceB.json().data.pendingSats).toBe("7000");
    const balanceA = await app.inject({ method: "GET", url: "/api/merchant/balance", headers: a.headers });
    expect(balanceA.json().data.pendingSats).toBe("7000");
  });

  it("demo mode without an account still uses the legacy store", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/invoices",
      payload: { amountSats: "1000", memo: "demo legacy invoice" },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().data.storeId).toBe(LEGACY_STORE_ID);
    const merchant = await register("not-legacy@example.com", "Not Legacy");
    const list = await app.inject({ method: "GET", url: "/api/invoices?books=all", headers: merchant.headers });
    expect(list.json().data.invoices.some((row: any) => row.id === created.json().data.id)).toBe(false);
  });
});
