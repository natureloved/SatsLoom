import React, { useEffect, useState } from "react";
import { apiFetch, authHeaders } from "../lib/api";
import { formatFiat, formatSats } from "../lib/payment-label";
import { LIVE_MODE_BANNER, TEST_MODE_BANNER } from "../lib/mode-copy";
import { Logo } from "./Logo";
import { QrCard } from "./QrCard";
import { ThemeToggle, useTheme } from "./ThemeProvider";

type Settings = { currency?: "sats" | "USD" | "NGN"; sandbox?: boolean; name?: string };

type PosInvoiceStatus = "New" | "Processing" | "Settled" | "Expired" | "Refunded" | "Invalid";

const TERMINAL: ReadonlySet<string> = new Set(["Settled", "Expired", "Refunded", "Invalid"]);

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "00", "0"] as const;

export function PointOfSale() {
  const { theme, toggle } = useTheme();
  const [settings, setSettings] = useState<Settings>({ currency: "sats" });
  const [digits, setDigits] = useState("");
  const [note, setNote] = useState("");
  const [showNote, setShowNote] = useState(false);
  const [link, setLink] = useState("");
  const [charged, setCharged] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [invoiceId, setInvoiceId] = useState("");
  const [checkoutToken, setCheckoutToken] = useState("");
  const [invoiceStatus, setInvoiceStatus] = useState<PosInvoiceStatus | "">("");
  const fiat = settings.currency === "USD" || settings.currency === "NGN";

  useEffect(() => {
    apiFetch<Settings>("/api/merchant").then((body) => setSettings(body.data)).catch(() => {});
  }, []);

  // The till must flip to Paid by itself when the customer settles —
  // the merchant should never have to ask "did it go through?" or
  // refresh. Poll the invoice with its checkout token in the
  // Authorization header (never the URL) until a terminal status.
  useEffect(() => {
    if (!invoiceId || TERMINAL.has(invoiceStatus)) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const headers: Record<string, string> = checkoutToken
          ? { authorization: `Checkout ${checkoutToken}` }
          : authHeaders();
        const body = await apiFetch<{ merchantStatus?: PosInvoiceStatus }>(
          `/api/invoices/${invoiceId}`,
          { headers, timeoutMs: 15_000 },
        );
        if (!cancelled && body.data.merchantStatus) setInvoiceStatus(body.data.merchantStatus);
      } catch {
        // A missed poll (waking host, dropped connection) is not a
        // failed sale; the next tick retries and the QR stays up.
      }
    };
    void poll();
    const timer = window.setInterval(poll, 2_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [invoiceId, checkoutToken, invoiceStatus]);

  const amountText = () => {
    if (!digits) return fiat ? "0.00" : "0";
    if (!fiat) return digits.replace(/^0+(?=\d)/, "");
    const padded = digits.padStart(3, "0");
    const whole = padded.slice(0, -2).replace(/^0+(?=\d)/, "") || "0";
    return `${whole}.${padded.slice(-2)}`;
  };

  const push = (key: string) => {
    setDigits((current) => {
      const next = `${current}${key}`.replace(/\D/g, "");
      return next.slice(0, fiat ? 10 : 12);
    });
  };

  const charge = async () => {
    const amount = amountText();
    if (!digits || Number(amount) <= 0) {
      setError("Enter an amount.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const body = await apiFetch<{ id?: string; checkoutToken?: string; merchantStatus?: PosInvoiceStatus; checkoutUrl?: string; amountSats: string; pricing?: { currency: string; amount: string } }>("/api/invoices", {
        method: "POST",
        headers: { ...authHeaders(), "idempotency-key": `pos-${crypto.randomUUID()}` },
        body: JSON.stringify(fiat
          ? { currency: settings.currency, amount, memo: note.trim() || "Point of sale" }
          : { amountSats: amount, memo: note.trim() || "Point of sale" }),
      });
      const href = body.data.checkoutUrl ? `${window.location.origin}/${body.data.checkoutUrl.replace(/^\//, "")}` : "";
      setLink(href);
      setInvoiceId(body.data.id ?? "");
      setCheckoutToken(body.data.checkoutToken ?? "");
      setInvoiceStatus(body.data.merchantStatus ?? "New");
      setCharged(body.data.pricing && body.data.pricing.currency !== "sats"
        ? `${formatFiat(body.data.pricing.currency, body.data.pricing.amount)} · ${formatSats(body.data.amountSats)} sats`
        : `${formatSats(body.data.amountSats)} sats`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const reset = () => {
    setDigits("");
    setNote("");
    setLink("");
    setCharged("");
    setError("");
    setInvoiceId("");
    setCheckoutToken("");
    setInvoiceStatus("");
  };

  const display = fiat
    ? formatFiat(settings.currency || "USD", amountText())
    : `${formatSats(amountText())} sats`;

  return (
    <div className="loom pos-page">
      <header className="pos-top">
        <a className="loom-brand" href="#dashboard">
          <Logo size={32} />
          <span>SatsLoom</span>
        </a>
        <strong className="mc-store">{settings.name || "Point of sale"}</strong>
        <ThemeToggle theme={theme} onToggle={toggle} />
      </header>
      {settings.sandbox === true && <p className="mc-banner pos-banner">{TEST_MODE_BANNER}</p>}
      {settings.sandbox === false && <p className="mc-banner mc-banner-live pos-banner">{LIVE_MODE_BANNER}</p>}
      <main className="pos-main">
        {link && invoiceStatus === "Settled" ? (
          <section className="pos-result pos-paid" aria-live="polite">
            <span className="pos-paid-mark" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="34" height="34">
                <path d="M4 12.5l5.2 5L20 6.5" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
            <h2 className="pos-paid-title">Paid</h2>
            <p className="pos-amount">{charged}</p>
            {note && <p className="mc-muted">{note}</p>}
            <p className="mc-muted">{settings.sandbox ? "Test payment marked paid. Nothing settled on Tachi signet." : "Settled on Tachi signet."} The customer receipt is on their checkout page.</p>
            <button type="button" className="mc-primary" onClick={reset}>New sale</button>
          </section>
        ) : link && (invoiceStatus === "Expired" || invoiceStatus === "Invalid" || invoiceStatus === "Refunded") ? (
          <section className="pos-result" aria-live="polite">
            <h2 className="pos-paid-title">{invoiceStatus === "Refunded" ? "Refunded" : "Expired"}</h2>
            <p className="pos-amount">{charged}</p>
            <p className="mc-muted">
              {invoiceStatus === "Refunded"
                ? "This sale was refunded. Start a new sale to charge again."
                : "This checkout can no longer be paid. Start a new sale for a fresh QR."}
            </p>
            <button type="button" className="mc-primary" onClick={reset}>New sale</button>
          </section>
        ) : link ? (
          <section className="pos-result">
            <p className="pos-amount">{charged}</p>
            {note && <p className="mc-muted">{note}</p>}
            <p className="pos-waiting" aria-live="polite">
              <span className="pos-waiting-dot" aria-hidden="true" />
              {invoiceStatus === "Processing" ? "Payment processing…" : "Waiting for payment…"}
            </p>
            <QrCard
              payload={link}
              label="Checkout QR"
              canvasId="pos-qr"
              caption="Customer scans to pay"
              copyValue={link}
              copyLabel="Copy checkout link"
            />
            <button type="button" className="mc-primary" onClick={reset}>New sale</button>
          </section>
        ) : (
          <>
            <p className="pos-amount" aria-live="polite">{display}</p>
            {showNote && <input className="pos-note" value={note} onChange={(event) => setNote(event.target.value)} placeholder="Note" aria-label="Note" />}
            {error && <p className="mc-error" role="alert">{error}{/sign in/i.test(error) && <> <a href="#signin">Sign in</a> or <a href="#register">create your store</a>.</>}</p>}
            <div className="pos-keys" role="group" aria-label="Amount">
              {KEYS.map((key) => (
                <button key={key} type="button" onClick={() => push(key)} aria-label={key === "00" ? "Double zero" : key}>{key}</button>
              ))}
              <button type="button" onClick={() => setDigits((current) => current.slice(0, -1))} aria-label="Backspace">
                <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
                  <path d="M8 5h12a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H8l-6-7 6-7z" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
                  <path d="M11 9l5 6M16 9l-5 6" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
                </svg>
              </button>
            </div>
            <div className="pos-actions">
              <button type="button" className="mc-text" onClick={() => setShowNote((open) => !open)}>{showNote ? "Hide note" : "Add note"}</button>
              <button type="button" className="pos-charge" disabled={busy} onClick={charge}>{busy ? "Starting…" : "Charge"}</button>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
