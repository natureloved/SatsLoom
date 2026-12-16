import type { ApiKeyRecord, ApiScope, PublicApiKey } from "./commerce.ts";
import { getStoreSettings, lookupApiKey, publicApiKey, recordStoreId } from "./commerce.ts";

/**
 * A store API key resolves to its owning store. A presented key must be
 * live, unrevoked, in the same mode as its store, and allowed to call that
 * route. Keys never reach account, settings, key-management, or operator
 * routes: those scopes resolve to "admin" here and are denied.
 */

export type KeyCheck =
  | { state: "absent" }
  | { state: "ok"; key: PublicApiKey }
  | { state: "deny"; status: 401 | 403; error: string };

export function scopeForRoute(method: string, routePath: string): ApiScope | "public" | "admin" {
  const key = `${method.toUpperCase()} ${routePath}`;
  const table: Record<string, ApiScope | "public" | "admin"> = {
    "POST /api/invoices": "invoices:write",
    "POST /api/checkout/session": "invoices:write",
    "POST /api/pay/button": "invoices:write",
    "POST /api/invoices/:id/test-pay": "invoices:write",
    "GET /api/invoices": "invoices:read",
    "GET /api/invoices/export.csv": "invoices:read",
    "GET /api/invoices/:id": "public",
    "GET /api/invoices/:id/events": "public",
    "GET /api/invoices/:id/settlement": "public",
    "GET /api/pay/links/:id": "public",
    "POST /api/pay/links/:id": "public",
    "GET /api/payment-links": "links:write",
    "POST /api/payment-links": "links:write",
    "POST /api/payment-links/:id/disable": "links:write",
    "GET /api/merchant/payouts": "payouts:read",
    "GET /api/merchant/balance": "payouts:read",
    "POST /api/merchant/payouts": "payouts:write",
    "POST /api/merchant/payouts/:id/submit": "payouts:write",
    "POST /api/merchant/payouts/:id/cancel": "payouts:write",
    "GET /api/webhooks": "webhooks:manage",
    "POST /api/webhooks/:id/redeliver": "webhooks:manage",
    // Webhook ENDPOINT management (/api/webhook-endpoints*) is deliberately
    // absent: it resolves to "admin" below, so store API keys are denied.
    // Creating/rotating endpoints mints signing secrets and points server
    // traffic at a new URL; like API keys and settings, that is console
    // (session/operator) work. A webhooks:manage key can still read the
    // delivery log and redeliver, which cannot redirect future events.
  };
  return table[key] ?? "admin";
}

export function isStoreApiKey(token: string | undefined): token is string {
  return typeof token === "string" && (token.startsWith("sl_test_") || token.startsWith("sl_live_"));
}

export function checkStoreKey(token: string | undefined, method: string, routePath: string, required: boolean): KeyCheck {
  if (!isStoreApiKey(token)) {
    if (required) return { state: "deny", status: 401, error: "A store API key is required (Authorization: Bearer sl_…)." };
    return { state: "absent" };
  }
  const key: ApiKeyRecord | null = lookupApiKey(token);
  if (!key) return { state: "deny", status: 401, error: "Unknown API key." };
  if (key.revokedAt) return { state: "deny", status: 401, error: "This API key has been revoked." };
  const sandbox = getStoreSettings(recordStoreId(key)).sandbox;
  if (key.sandbox !== sandbox) {
    return {
      state: "deny",
      status: 403,
      error: key.sandbox
        ? "This key is for test mode. Turn on test mode in Settings, or create a live key."
        : "This key is for live payments. Turn off test mode, or create a test key.",
    };
  }
  const scope = scopeForRoute(method, routePath);
  if (scope === "admin") return { state: "deny", status: 403, error: "Store API keys cannot do that. Sign in to the console instead." };
  if (scope !== "public" && !key.scopes.includes(scope)) {
    return { state: "deny", status: 403, error: "This API key does not include that permission." };
  }
  return { state: "ok", key: publicApiKey(key) };
}
