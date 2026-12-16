/** Empty string means same-origin `/api` (Vite proxy, or a host rewrite). */
export function apiBase(): string {
  const configured = (import.meta.env.VITE_API_BASE_URL ?? "").trim();
  return configured.replace(/\/$/, "");
}

export type ApiEnvelope<T = any> = {
  data: T;
  mode?: string;
  demo?: boolean;
  simulation?: boolean;
  error?: string;
  idempotent?: boolean;
  executed?: boolean;
};

/** Header values must be Latin-1; credentials should be printable ASCII with no spaces. */
export function isHeaderSafeCredential(value: string): boolean {
  return /^[\x21-\x7E]+$/.test(value);
}

function assertHeaderSafe(headers: Headers) {
  headers.forEach((value, name) => {
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code > 0xff || code === 0x0d || code === 0x0a) {
        throw new Error(`The ${name} value contains characters that cannot be sent. Paste only the credential itself, not a snippet.`);
      }
    }
  });
}

export type ApiFetchInit = RequestInit & {
  /**
   * Hard bound on the wait. Without one, a request held by a waking free-tier
   * host (or a dead connection) leaves the tapped button spinning forever
   * with no error and no retry path. Opt-in per call: payment calls that
   * legitimately wait on settlement keep their own bounds.
   */
  timeoutMs?: number;
};

export async function apiFetch<T = any>(path: string, init?: ApiFetchInit): Promise<ApiEnvelope<T>> {
  let headers: Headers;
  try {
    headers = new Headers(init?.headers);
    assertHeaderSafe(headers);
  } catch (error) {
    if (error instanceof Error && error.message.includes("cannot be sent")) throw error;
    throw new Error("A request header contains characters that cannot be sent. Paste only the credential itself, not a snippet.");
  }
  if (init?.body != null && !headers.has("content-type")) headers.set("content-type", "application/json");
  const { timeoutMs, ...requestInit } = init ?? {};
  const controller = timeoutMs && timeoutMs > 0 && !requestInit.signal ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let response: Response;
  let text: string;
  try {
    response = await fetch(`${apiBase()}${path}`, {
      ...requestInit,
      headers,
      ...(controller ? { signal: controller.signal } : {}),
    });
    text = await response.text();
  } catch (error) {
    if (controller?.signal.aborted) {
      throw new Error(`Request timed out after ${Math.round((timeoutMs ?? 0) / 1000)} seconds.`);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
  let body: ApiEnvelope<T> = { data: null as T };
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`API returned ${response.status} without JSON.`);
    }
  }
  if (!response.ok) {
    const message = body.error ?? (body.data as { error?: string } | null)?.error ?? `Request failed (${response.status})`;
    throw new Error(message);
  }
  return body;
}

export function parseCheckoutHash(
  hash = window.location.hash,
): { invoiceId: string; token: string | null; handoffCode: string | null } | null {
  const match = hash.match(
    /^#checkout\/([0-9a-fA-F-]{36})(?:\/(handoff)\/([A-Za-z0-9_-]{32,128})|\/([A-Za-z0-9_-]{32,128}))?$/,
  );
  if (!match) return null;
  return { invoiceId: match[1], token: match[4] ?? null, handoffCode: match[3] ?? null };
}

/**
 * Exchange this invoice's checkout token for a single-use handoff code.
 * Only the code (5-minute expiry) may ride the Xverse app deep link; the
 * bearer token itself never enters a third-party URL.
 */
export async function requestCheckoutHandoffCode(invoiceId: string, token: string): Promise<string> {
  const body = await apiFetch<{ code: string }>(`/api/invoices/${invoiceId}/checkout-handoff`, {
    method: "POST",
    headers: { authorization: `Checkout ${token}` },
    body: "{}",
    timeoutMs: 120_000,
  });
  if (!body.data?.code) throw new Error("The hand-off code was not issued.");
  return body.data.code;
}

/** Redeem a handoff code (in the Xverse app browser) for a fresh checkout token. */
export async function redeemCheckoutHandoffCode(invoiceId: string, code: string): Promise<string> {
  const body = await apiFetch<{ checkoutToken: string }>(
    `/api/invoices/${invoiceId}/checkout-handoff/redeem`,
    { method: "POST", body: JSON.stringify({ code }), timeoutMs: 120_000 },
  );
  if (!body.data?.checkoutToken) throw new Error("The hand-off link could not be redeemed.");
  return body.data.checkoutToken;
}

const OPERATOR_KEY = "satsloom-operator-token";

export function operatorToken(): string {
  try {
    return sessionStorage.getItem(OPERATOR_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setOperatorToken(token: string) {
  const trimmed = token.trim();
  try {
    if (trimmed && isHeaderSafeCredential(trimmed)) sessionStorage.setItem(OPERATOR_KEY, trimmed);
    else sessionStorage.removeItem(OPERATOR_KEY);
  } catch {
    // sessionStorage can be blocked; the in-memory field still applies to this submit.
  }
}

export function operatorHeaders(): Record<string, string> {
  const token = operatorToken().trim();
  return token && isHeaderSafeCredential(token) ? { authorization: `Bearer ${token}` } : {};
}

/**
 * Prove a pasted operator token against the operator-only allowances
 * list before saving it. A green "saved" for a token the API rejects
 * (for example a vault address pasted together with the token) sends
 * the operator hunting in the wrong place.
 */
export async function validateOperatorToken(token: string): Promise<void> {
  await apiFetch("/api/operator/pay-instant-allowances", {
    headers: { authorization: `Bearer ${token.trim()}` },
    timeoutMs: 120_000,
  });
}

const SESSION_KEY = "satsloom-session-token";

/**
 * Merchant session bearer (30-day, hashed at rest server-side). Stored in
 * localStorage so a merchant stays signed in on their phone; the operator
 * token stays tab-scoped sessionStorage because it is the admin credential
 * for the legacy store. An httpOnly cookie would need a new API cookie +
 * CSRF contract; the backend contract is bearer-only, and checkout tokens
 * already ride Authorization headers the same way. See SECURITY.md.
 */
export function sessionToken(): string {
  try {
    return localStorage.getItem(SESSION_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setSessionToken(token: string) {
  const trimmed = token.trim();
  try {
    if (trimmed && isHeaderSafeCredential(trimmed)) localStorage.setItem(SESSION_KEY, trimmed);
    else localStorage.removeItem(SESSION_KEY);
  } catch {
    // localStorage can be blocked; the session then lasts only in memory of callers.
  }
  window.dispatchEvent(new Event("satsloom-auth-changed"));
}

export function sessionHeaders(): Record<string, string> {
  const token = sessionToken().trim();
  return token && isHeaderSafeCredential(token) ? { authorization: `Bearer ${token}` } : {};
}

/** Merchant-console credential: signed-in session first, operator admin fallback. */
export function authHeaders(): Record<string, string> {
  const session = sessionHeaders();
  return session.authorization ? session : operatorHeaders();
}
