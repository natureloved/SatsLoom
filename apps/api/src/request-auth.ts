import { timingSafeEqual } from "node:crypto";
import {
  LEGACY_STORE_ID,
  getStore,
  publicAccount,
  publicStore,
  resolveSession,
  type SessionContext,
} from "./accounts.ts";
import { checkStoreKey, isStoreApiKey } from "./commerce-auth.ts";
import type { PublicApiKey } from "./commerce.ts";

/**
 * Who is calling, resolved once per request, in this order:
 *
 *   1. session bearer  -> that account's one store
 *   2. store API key   -> the key's store (scope-checked per route)
 *   3. operator token  -> admin, scoped to the legacy/demo store
 *   4. no credential   -> demo context (legacy store) in demo mode / tests,
 *                         otherwise unauthenticated
 *
 * A presented-but-invalid bearer is denied outright rather than falling
 * back to demo or public access: a revoked session or a wrong key must
 * never silently become the legacy store. Customer checkout tokens use a
 * different scheme (`Authorization: Checkout <token>`) and are resolved by
 * the checkout routes themselves, unchanged.
 */

export type AuthContext =
  | { kind: "session"; storeId: string; session: SessionContext }
  | { kind: "apiKey"; storeId: string; key: PublicApiKey }
  | { kind: "admin"; storeId: string }
  | { kind: "demo"; storeId: string }
  | { kind: "none"; storeId: null };

export type AuthResolution =
  | { ok: true; auth: AuthContext }
  | { ok: false; status: number; error: string };

export const OPERATOR_TOKEN_NOT_ACCEPTED =
  "That operator token was not accepted. Re-copy SATSLOOM_ADMIN_TOKEN from Render Environment, paste only the token itself, and tap Save again.";

export function isOperatorAllowanceRoute(routePath: string): boolean {
  return routePath === "/api/operator/pay-instant-allowances"
    || routePath.startsWith("/api/operator/pay-instant-allowances/");
}

export function bearerTokenOf(request: any): string | undefined {
  const authorization = typeof request.headers?.authorization === "string" ? request.headers.authorization : "";
  return authorization.match(/^Bearer\s+(.+)$/i)?.[1];
}

export function isOperatorToken(providedToken: string | undefined, adminToken: string): boolean {
  if (!adminToken || !providedToken) return false;
  const provided = Buffer.from(providedToken);
  const expected = Buffer.from(adminToken);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export function resolveAuth(
  request: any,
  options: { adminToken: string; demoMode: boolean; routePath: string },
): AuthResolution {
  const token = bearerTokenOf(request);
  if (token !== undefined) {
    if (isStoreApiKey(token)) {
      const check = checkStoreKey(token, request.method, options.routePath, false);
      if (check.state === "deny") return { ok: false, status: check.status, error: check.error };
      if (check.state === "ok") return { ok: true, auth: { kind: "apiKey", storeId: check.key.storeId, key: check.key } };
    }
    if (isOperatorToken(token, options.adminToken)) {
      return { ok: true, auth: { kind: "admin", storeId: LEGACY_STORE_ID } };
    }
    const session = resolveSession(token);
    if (session) return { ok: true, auth: { kind: "session", storeId: session.store.id, session } };
    // On operator allowance routes the presented bearer was meant to be
    // the operator token, so name that failure plainly instead of
    // telling a signed-in merchant to sign in.
    if (isOperatorAllowanceRoute(options.routePath)) {
      return { ok: false, status: 401, error: OPERATOR_TOKEN_NOT_ACCEPTED };
    }
    return { ok: false, status: 401, error: "Sign in to continue." };
  }
  if (options.demoMode || process.env.NODE_ENV === "test") {
    return { ok: true, auth: { kind: "demo", storeId: LEGACY_STORE_ID } };
  }
  return { ok: true, auth: { kind: "none", storeId: null } };
}

/** Merchant-console access: a session, a scoped key, the operator, or demo. */
export function isMerchantAuth(auth: AuthContext): boolean {
  return auth.kind !== "none";
}

/** Account identity for responses, when the caller has one. */
export function authIdentity(auth: AuthContext): {
  account: { id: string; email: string } | null;
  store: { id: string; name: string } | null;
} {
  if (auth.kind === "session") {
    return { account: publicAccount(auth.session.account), store: publicStore(auth.session.store) };
  }
  if (auth.storeId) {
    const store = getStore(auth.storeId);
    return { account: null, store: store ? publicStore(store) : { id: auth.storeId, name: auth.storeId } };
  }
  return { account: null, store: null };
}
