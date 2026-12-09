/** Empty string means same-origin `/api` (Vite proxy, or a host rewrite). */
export function apiBase(): string {
  const configured = (import.meta.env.VITE_API_BASE_URL ?? "").trim();
  return configured.replace(/\/$/, "");
}

export type ApiEnvelope<T = any> = {
  data: T;
  simulation?: boolean;
  error?: string;
  idempotent?: boolean;
  executed?: boolean;
};

export async function apiFetch<T = any>(path: string, init?: RequestInit): Promise<ApiEnvelope<T>> {
  const headers = new Headers(init?.headers);
  if (init?.body != null && !headers.has("content-type")) headers.set("content-type", "application/json");
  const response = await fetch(`${apiBase()}${path}`, { ...init, headers });
  const text = await response.text();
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

export function parseCheckoutHash(hash = window.location.hash): { invoiceId: string; token: string | null } | null {
  const match = hash.match(/^#checkout\/([0-9a-fA-F-]{36})(?:\/([A-Za-z0-9_-]{32,128}))?$/);
  if (!match) return null;
  return { invoiceId: match[1], token: match[2] ?? null };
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
  try {
    if (token) sessionStorage.setItem(OPERATOR_KEY, token);
    else sessionStorage.removeItem(OPERATOR_KEY);
  } catch {
    // sessionStorage can be blocked; the in-memory field still applies to this submit.
  }
}

export function operatorHeaders(): Record<string, string> {
  const token = operatorToken();
  return token ? { authorization: `Bearer ${token}` } : {};
}
