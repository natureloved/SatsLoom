import React, { useEffect, useState } from "react";
import { apiFetch } from "../lib/api";
import { formatFiat, formatSats } from "../lib/payment-label";
import { TEST_PAYMENT_NOTE } from "../lib/mode-copy";
import { payLinkId } from "../lib/routes";
import { Logo } from "./Logo";
import { ThemeToggle, useTheme } from "./ThemeProvider";

type LinkView = {
  id: string;
  title: string;
  kind: "fixed" | "open";
  currency: "sats" | "USD" | "NGN";
  amount?: string | null;
  note?: string | null;
  active: boolean;
  storeName?: string;
  sandbox?: boolean;
};

export function PayLinkPage() {
  const { theme, toggle } = useTheme();
  const id = payLinkId(window.location.hash);
  const [link, setLink] = useState<LinkView | null>(null);
  const [amount, setAmount] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!id) {
      setError("This link is missing.");
      return;
    }
    apiFetch<LinkView>(`/api/pay/links/${id}`)
      .then((body) => setLink(body.data))
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, [id]);

  const pay = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (!link) return;
    setBusy(true);
    setError("");
    try {
      const remembered = sessionStorage.getItem(`satsloom-link-${link.id}-${amount}`);
      if (remembered && link.kind === "fixed") {
        window.location.hash = remembered;
        return;
      }
      const body = await apiFetch<{ checkoutUrl: string }>(`/api/pay/links/${link.id}`, {
        method: "POST",
        body: JSON.stringify(link.kind === "open" ? { amount } : {}),
      });
      const hash = body.data.checkoutUrl.replace(/^\//, "");
      if (link.kind === "fixed") sessionStorage.setItem(`satsloom-link-${link.id}-`, hash);
      window.location.hash = hash.startsWith("#") ? hash : `#${hash.replace(/^#/, "")}`;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setBusy(false);
    }
  };

  useEffect(() => {
    if (link?.kind === "fixed" && link.active) {
      const key = `satsloom-link-${link.id}-`;
      const existing = sessionStorage.getItem(key);
      if (existing) {
        window.location.hash = existing.startsWith("#") ? existing : `#${existing}`;
        return;
      }
      pay().catch(() => {});
    }
    // The fixed link creates one invoice per tab, then the checkout takes over.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link?.id, link?.kind, link?.active]);

  const price = link?.kind === "fixed" && link.amount
    ? (link.currency === "sats" ? `${formatSats(link.amount)} sats` : formatFiat(link.currency, link.amount))
    : null;

  return (
    <div className="loom co-page">
      <div className="co-topbar">
        <ThemeToggle theme={theme} onToggle={toggle} />
      </div>
      <main className="co-card">
        {error && <p className="co-error" role="alert">{error}</p>}
        {link && (
          <>
            <div className="co-brandline">
              <Logo size={28} />
              <p className="co-store">{link.storeName || "SatsLoom"}</p>
            </div>
            {link.sandbox && <p className="co-test">{TEST_PAYMENT_NOTE}</p>}
            <h1 className="co-title">{link.title}</h1>
            {link.note && <p className="co-memo">{link.note}</p>}
            {!link.active && <p>This link is no longer accepting payments.</p>}
            {link.active && link.kind === "fixed" && <p className="co-amount">{price}</p>}
            {link.active && link.kind === "fixed" && busy && <p className="co-memo">Starting payment…</p>}
            {link.active && link.kind === "open" && (
              <form className="co-open" onSubmit={pay}>
                <label>{link.currency === "sats" ? "Amount (sats)" : "Amount"}
                  <input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="decimal" required />
                </label>
                <button type="submit" className="co-primary" disabled={busy}>{busy ? "Starting…" : "Continue"}</button>
              </form>
            )}
          </>
        )}
      </main>
    </div>
  );
}
