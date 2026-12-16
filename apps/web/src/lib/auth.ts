import { useEffect, useState } from "react";
import { apiFetch, sessionHeaders, sessionToken, setSessionToken } from "./api";

export type Account = { id: string; email: string };
export type Store = { id: string; name: string };
export type AuthState =
  | { status: "checking" }
  | { status: "signed-in"; account: Account; store: Store }
  | { status: "signed-out" };

type SessionReply = { account: Account; store: Store; sessionToken: string; expiresAt: string };

/**
 * Web/API skew: until the accounts API is deployed, /api/auth/* 404s on the
 * old API. Say so plainly instead of a raw failure, and point at the legacy
 * operator-token path, which keeps working.
 */
export function friendlyAuthError(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (/\(404\)|not found/i.test(message)) {
    return "Merchant accounts are not live on this API yet — the deploy is still pending. The operator-token console below still works.";
  }
  return message;
}

async function adoptSession(body: { data: SessionReply }): Promise<{ account: Account; store: Store }> {
  if (!body.data?.sessionToken) throw new Error("The server did not return a session.");
  setSessionToken(body.data.sessionToken);
  return { account: body.data.account, store: body.data.store };
}

export async function register(email: string, password: string, storeName: string) {
  const body = await apiFetch<SessionReply>("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ email: email.trim(), password, storeName: storeName.trim() }),
    timeoutMs: 120_000,
  });
  return adoptSession(body);
}

export async function signIn(email: string, password: string) {
  const body = await apiFetch<SessionReply>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: email.trim(), password }),
    timeoutMs: 120_000,
  });
  return adoptSession(body);
}

export async function signOut() {
  try {
    await apiFetch("/api/auth/logout", { method: "POST", headers: sessionHeaders(), body: "{}" });
  } catch {
    // Revocation is best-effort from here; the local token goes regardless.
  } finally {
    setSessionToken("");
  }
}

export async function fetchMe(): Promise<{ account: Account; store: Store } | null> {
  if (!sessionToken()) return null;
  try {
    const body = await apiFetch<{ account: Account; store: Store }>("/api/auth/me", {
      headers: sessionHeaders(),
      timeoutMs: 120_000,
    });
    return body.data;
  } catch {
    setSessionToken("");
    return null;
  }
}

export async function renameStore(name: string): Promise<Store> {
  const body = await apiFetch<{ store: Store }>("/api/auth/store", {
    method: "PATCH",
    headers: sessionHeaders(),
    body: JSON.stringify({ name: name.trim() }),
  });
  window.dispatchEvent(new Event("satsloom-auth-changed"));
  return body.data.store;
}

export async function changePassword(currentPassword: string, newPassword: string) {
  await apiFetch("/api/auth/change-password", {
    method: "POST",
    headers: sessionHeaders(),
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}

/** Demo-mode APIs (local/e2e) serve the legacy store without an account. */
export async function isDemoApi(): Promise<boolean> {
  try {
    const body = await apiFetch<{ demo?: boolean; mode?: string }>("/api/health", { timeoutMs: 120_000 });
    return body.demo === true || body.mode === "demo";
  } catch {
    return false;
  }
}

export function useAuth(): AuthState {
  const [state, setState] = useState<AuthState>(() =>
    sessionToken() ? { status: "checking" } : { status: "signed-out" },
  );
  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      if (!sessionToken()) {
        if (!cancelled) setState({ status: "signed-out" });
        return;
      }
      void fetchMe().then((me) => {
        if (cancelled) return;
        setState(me ? { status: "signed-in", ...me } : { status: "signed-out" });
      });
    };
    refresh();
    window.addEventListener("satsloom-auth-changed", refresh);
    window.addEventListener("storage", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("satsloom-auth-changed", refresh);
      window.removeEventListener("storage", refresh);
    };
  }, []);
  return state;
}
