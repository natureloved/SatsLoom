import React, { useState } from "react";
import { isHeaderSafeCredential, operatorToken, setOperatorToken } from "../lib/api";
import { changePassword, friendlyAuthError, register, renameStore, signIn, signOut, type Account, type Store } from "../lib/auth";
import { Logo } from "./Logo";
import { ThemeToggle, useTheme } from "./ThemeProvider";

function AuthShell({ title, lead, children }: { title: string; lead: string; children: React.ReactNode }) {
  const { theme, toggle } = useTheme();
  return (
    <div className="loom entry-page">
      <a className="skip" href="#auth-main">Skip to content</a>
      <header className="lp-nav">
        <a className="loom-brand" href="#/"><Logo size={36} />SatsLoom</a>
        <span className="lp-signet-pill"><span className="lp-dot" aria-hidden="true" />Live settlement on Tachi signet</span>
        <ThemeToggle theme={theme} onToggle={toggle} className="lp-nav-toggle" />
      </header>
      <span className="lp-thread-top" aria-hidden="true" />
      <main className="entry-main auth-main" id="auth-main">
        <div className="entry-head">
          <span className="lp-live-pill"><span className="lp-dot" aria-hidden="true" />Merchant account</span>
          <h1>{title}</h1>
          <p>{lead}</p>
        </div>
        <section className="entry-panel auth-panel">{children}</section>
      </main>
      <footer className="lp-footer">
        <span>SatsLoom · Live settlement on Tachi signet · customers pay without an account</span>
      </footer>
    </div>
  );
}

export function RegisterScreen() {
  const [storeName, setStoreName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await register(email, password, storeName);
      window.location.hash = "start";
    } catch (cause) {
      setError(friendlyAuthError(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <AuthShell title="Create your store" lead="One account, one store. Your invoices, keys and payouts stay yours — customers never need an account to pay you.">
      <form className="mc-form" onSubmit={submit}>
        <label>Store name<input value={storeName} onChange={(e) => setStoreName(e.target.value)} autoComplete="organization" required /></label>
        <label>Email<input value={email} onChange={(e) => setEmail(e.target.value)} type="email" autoComplete="email" required /></label>
        <label>Password<input value={password} onChange={(e) => setPassword(e.target.value)} type="password" autoComplete="new-password" minLength={10} required />
          <span className="mc-field-hint">At least 10 characters. There is no password reset email yet — keep it somewhere safe.</span>
        </label>
        {error && <p className="mc-error" role="alert">{error}</p>}
        <button type="submit" className="mc-primary" disabled={busy}>{busy ? "Creating your store…" : "Create store"}</button>
      </form>
      <p className="mc-muted">Already have a store? <a href="#signin">Sign in</a></p>
    </AuthShell>
  );
}

export function SignInScreen() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await signIn(email, password);
      window.location.hash = "dashboard";
    } catch (cause) {
      setError(friendlyAuthError(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <AuthShell title="Welcome back" lead="Sign in to your store. Customers still pay without an account — this is only for you, the merchant.">
      <form className="mc-form" onSubmit={submit}>
        <label>Email<input value={email} onChange={(e) => setEmail(e.target.value)} type="email" autoComplete="email" required /></label>
        <label>Password<input value={password} onChange={(e) => setPassword(e.target.value)} type="password" autoComplete="current-password" required /></label>
        {error && <p className="mc-error" role="alert">{error}</p>}
        <button type="submit" className="mc-primary" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
      <p className="mc-muted">New to SatsLoom? <a href="#register">Create your store</a></p>
    </AuthShell>
  );
}

/**
 * Console/entry gate when there is no session and no operator token.
 * The operator path stays for the legacy demo store (admin), so the
 * pre-accounts demo is never locked out — including while the new web
 * build runs against the not-yet-deployed API.
 */
export function SignInGate({ onOperatorSaved }: { onOperatorSaved: () => void }) {
  const [tokenDraft, setTokenDraft] = useState(operatorToken());
  const [showOperator, setShowOperator] = useState(false);
  const [error, setError] = useState("");
  return (
    <section className="mc-panel auth-gate" aria-label="Sign in">
      <h2>Sign in to your store</h2>
      <p className="mc-muted">Your console is yours alone now — invoices, balance and payouts sit behind your account.</p>
      <div className="mc-actions">
        <a className="mc-primary" href="#signin">Sign in</a>
        <a className="mc-secondary" href="#register">Create your store</a>
      </div>
      <button type="button" className="mc-text" onClick={() => setShowOperator(!showOperator)}>
        {showOperator ? "Hide operator access" : "Operator of the legacy demo store?"}
      </button>
      {showOperator && (
        <div className="mc-field-group">
          <label>Operator token
            <input type="password" value={tokenDraft} autoComplete="off" onChange={(e) => setTokenDraft(e.target.value)} />
          </label>
          <p className="mc-muted">Admin access to the pre-accounts demo store only. It stays in this tab.</p>
          {error && <p className="mc-error" role="alert">{error}</p>}
          <button type="button" className="mc-secondary" onClick={() => {
            const token = tokenDraft.trim();
            if (token && !isHeaderSafeCredential(token)) {
              setError("That does not look like an operator token. Paste only the token itself.");
              return;
            }
            setOperatorToken(token);
            onOperatorSaved();
          }}>Save and open legacy console</button>
        </div>
      )}
    </section>
  );
}

export function AccountSettings({ account, store }: { account: Account; store: Store }) {
  const [name, setName] = useState(store.name);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [msg, setMsg] = useState<{ kind: "error" | "notice"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<string>) => {
    setBusy(true);
    setMsg(null);
    try {
      setMsg({ kind: "notice", text: await action() });
    } catch (cause) {
      setMsg({ kind: "error", text: friendlyAuthError(cause) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="mc-field-group" aria-label="Account">
      <h3>Account</h3>
      <p className="mc-muted">Signed in as {account.email}. One store per account.</p>
      <label>Store name<input value={name} onChange={(e) => setName(e.target.value)} /></label>
      <button type="button" className="mc-secondary" disabled={busy || !name.trim()} onClick={() => run(async () => {
        await renameStore(name);
        return "Store renamed.";
      })}>Rename store</button>
      <label>Current password<input type="password" value={current} autoComplete="current-password" onChange={(e) => setCurrent(e.target.value)} /></label>
      <label>New password<input type="password" value={next} autoComplete="new-password" minLength={10} onChange={(e) => setNext(e.target.value)} />
        <span className="mc-field-hint">At least 10 characters. Other sessions are signed out.</span>
      </label>
      <button type="button" className="mc-secondary" disabled={busy || !current || next.length < 10} onClick={() => run(async () => {
        await changePassword(current, next);
        setCurrent("");
        setNext("");
        return "Password changed.";
      })}>Change password</button>
      {msg && <p className={msg.kind === "error" ? "mc-error" : "mc-notice"} role={msg.kind === "error" ? "alert" : "status"}>{msg.text}</p>}
      <button type="button" className="mc-text" onClick={() => { void signOut().then(() => { window.location.hash = "signin"; }); }}>Sign out</button>
    </section>
  );
}
