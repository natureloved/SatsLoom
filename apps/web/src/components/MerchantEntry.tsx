import React, { useEffect, useState } from "react";
import { apiFetch, authHeaders, isHeaderSafeCredential, operatorToken, setOperatorToken } from "../lib/api";
import { isDemoApi, useAuth } from "../lib/auth";
import { SignInGate } from "./AuthScreens";
import { friendlyActionError } from "../lib/action-error";
import { Logo } from "./Logo";
import { ThemeToggle, useTheme } from "./ThemeProvider";
import { VaultSettings, type VaultSection } from "./VaultSettings";

type Vault = {
  custody?: string;
  custodyLabel?: string;
  xOnlyKey?: string;
  keyAddress?: string;
  vaultAddress?: string | null;
  spendableSats?: string | null;
} | null;

const CHOICES: Array<{
  id: VaultSection;
  title: string;
  body: string;
  tag: string;
}> = [
  {
    id: "key",
    title: "Use Tachi vault key",
    body: "Create a vault on this device and keep the words, or paste your 64-character x-only public key. Instant pay lands on your key; on-chain deposits, refunds and withdrawals sign with your words.",
    tag: "Recommended",
  },
  {
    id: "demo",
    title: "Try demo vault",
    body: "SatsLoom holds a signet-only demo key so you can run the full loop now. It is not your money or your key — switch to your own key any time.",
    tag: "Fastest start",
  },
];

/**
 * Merchant entry choice (#start, 15 Dec 2026). Wallet connect used to live
 * only on the customer checkout, and the merchant key/demo options were
 * buried in Settings, so a merchant opening SatsLoom never saw the choice.
 * This surface names it up front: vault key (recommended for merchants)
 * or demo vault. Merchant Xverse connect was removed 15 Dec 2026: it was
 * receive-only (no payout/refund signing path), so settled sats stranded
 * in-product. Xverse remains the customer checkout wallet.
 * Customers never see this — checkout stays account-free.
 */
export function MerchantEntry() {
  const { theme, toggle } = useTheme();
  const auth = useAuth();
  const [demo, setDemo] = useState<boolean | null>(null);
  const [operatorTick, setOperatorTick] = useState(0);
  useEffect(() => { void isDemoApi().then(setDemo); }, []);
  const hasAccess = auth.status === "signed-in" || Boolean(operatorToken()) || demo === true;
  const gateChecking = auth.status === "checking" || (auth.status === "signed-out" && !operatorToken() && demo === null);
  const [choice, setChoice] = useState<VaultSection>("key");
  const [vault, setVault] = useState<Vault>(null);
  const [vaultKnown, setVaultKnown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [tokenDraft, setTokenDraft] = useState(operatorToken());
  const [tokenMsg, setTokenMsg] = useState<{ kind: "error" | "notice"; text: string } | null>(null);

  const loadVault = async () => {
    try {
      setVault((await apiFetch("/api/tachi/merchant-vault", { headers: authHeaders() })).data);
    } catch {
      setVault(null);
    } finally {
      setVaultKnown(true);
    }
  };

  useEffect(() => {
    if (hasAccess) void loadVault();
    else setVaultKnown(true);
  }, [hasAccess, operatorTick, auth.status]);

  const connected = Boolean(vault?.custody);

  return (
    <div className="loom entry-page">
      <a className="skip" href="#entry-main">Skip to content</a>
      <header className="lp-nav">
        <a className="loom-brand" href="#/">
          <Logo size={36} />
          SatsLoom
        </a>
        <span className="lp-signet-pill">
          <span className="lp-dot" aria-hidden="true" />
          Live settlement on Tachi signet
        </span>
        <a className="lp-nav-demo" href="#dashboard">
          <span className="lp-cta-full">Merchant console</span>
          <span className="lp-cta-short">Console</span>
          <span className="lp-nav-demo-arrow" aria-hidden="true">→</span>
        </a>
        <ThemeToggle theme={theme} onToggle={toggle} />
      </header>
      <span className="lp-thread-top" aria-hidden="true" />
      <main className="entry-main" id="entry-main">
        <div className="entry-head">
          <span className="lp-live-pill">
            <span className="lp-dot" aria-hidden="true" />
            Merchant entry
          </span>
          <h1>{auth.status === "signed-in" ? `${auth.store.name}: where should settled sats land?` : "Where should settled sats land?"}</h1>
          <p>
            Pick how your store receives. Customers never need an account — they just open your
            checkout link and pay. This choice is only about your receiving key.
          </p>
        </div>

        {vaultKnown && connected && (
          <section className="entry-connected" aria-label="Connected receiving key">
            <span className="entry-connected-dot" aria-hidden="true" />
            <div>
              <strong>{vault?.custodyLabel ?? "Receiving key connected"}</strong>
              <p>
                Settled invoices already land here. Keep going, or pick a different option below to switch.
              </p>
            </div>
            <a className="lp-cta" href="#dashboard">Open console →</a>
          </section>
        )}

        {gateChecking && <p className="mc-muted" role="status">Checking your session…</p>}
        {!gateChecking && !hasAccess && (
          <>
            <p className="mc-muted">First, your store account — then pick the receiving key below.</p>
            <SignInGate onOperatorSaved={() => setOperatorTick((n) => n + 1)} />
          </>
        )}
        <div className="entry-grid" role="radiogroup" aria-label="Receiving key choice">
          {CHOICES.map((item) => (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={choice === item.id}
              className={choice === item.id ? "entry-card is-chosen" : "entry-card"}
              onClick={() => setChoice(item.id)}
            >
              <span className="entry-card-tag">{item.tag}</span>
              <span className="entry-card-bead" aria-hidden="true">
                <svg viewBox="0 0 48 48" width="40" height="40" focusable="false">
                  <line x1="2" y1="24" x2="46" y2="24" stroke="#F7931A" strokeWidth="2.5" strokeLinecap="round" />
                  <circle cx="24" cy="24" r="10" fill="var(--paper-raised)" stroke="#5B8A72" strokeWidth="2.5" />
                  <circle cx="24" cy="24" r="3.4" fill="#B9531F" />
                </svg>
              </span>
              <strong>{item.title}</strong>
              <span className="entry-card-body">{item.body}</span>
              <span className="entry-card-state" aria-hidden="true">
                {choice === item.id ? "Selected" : "Choose"}
              </span>
            </button>
          ))}
        </div>

        {hasAccess && (
        <section className="entry-panel" aria-label={CHOICES.find((item) => item.id === choice)?.title}>
          {auth.status !== "signed-in" && (
          <div className="mc-field-group entry-token">
            <label>Operator token
              <input
                type="password"
                value={tokenDraft}
                autoComplete="off"
                placeholder="Paste the store operator token"
                onChange={(event) => setTokenDraft(event.target.value)}
              />
            </label>
            <p className="mc-muted">
              Saving a receiving key on the live store needs the operator token — it proves this
              browser may change where sats land. Paste it once and tap Save; it stays in this tab only.
            </p>
            {tokenMsg && (
              <p className={tokenMsg.kind === "error" ? "mc-error" : "mc-notice"} role={tokenMsg.kind === "error" ? "alert" : "status"}>
                {tokenMsg.text}
              </p>
            )}
            <button
              type="button"
              className="mc-secondary"
              onClick={() => {
                const token = tokenDraft.trim();
                if (token && !isHeaderSafeCredential(token)) {
                  setTokenMsg({ kind: "error", text: "That does not look like an operator token. Paste only the token itself, not a snippet or formatted text." });
                  return;
                }
                setOperatorToken(token);
                setTokenMsg({
                  kind: "notice",
                  text: token
                    ? "Operator token saved for this tab. Now use the option below."
                    : "Operator token cleared.",
                });
              }}
            >
              Save token
            </button>
          </div>
          )}

          {error && <p className="mc-error" role="alert">{error}</p>}
          <VaultSettings
            vault={vault}
            busy={busy}
            onBusy={setBusy}
            onError={setError}
            sections={[choice]}
            hideTokenHint
            onConnected={() => {
              void loadVault().catch((cause) => setError(friendlyActionError(cause)));
            }}
          />
          {connected && (
            <p className="mc-muted">
              Changing the receiving key later lives in <a href="#settings">Settings</a>. Customers
              keep paying the same checkout links either way.
            </p>
          )}
        </section>
        )}
      </main>
      <footer className="lp-footer">
        <span>SatsLoom · Live settlement on Tachi signet · customers pay without an account</span>
        <span>
          <a href="#dashboard">Merchant console →</a>
          {" · "}
          <a href="#pos">Point of sale →</a>
        </span>
      </footer>
    </div>
  );
}
