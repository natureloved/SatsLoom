import React, { useEffect, useState } from "react";
import QRCode from "qrcode";
import { apiFetch, operatorHeaders } from "../lib/api";
import { formatFiat, formatSats } from "../lib/payment-label";
import { LIVE_MODE_BANNER, TEST_MODE_BANNER } from "../lib/mode-copy";
import { Logo } from "./Logo";
import { ThemeToggle, useTheme } from "./ThemeProvider";

type Settings = { currency?: "sats" | "USD" | "NGN"; sandbox?: boolean; name?: string };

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
  const fiat = settings.currency === "USD" || settings.currency === "NGN";

  useEffect(() => {
    apiFetch<Settings>("/api/merchant").then((body) => setSettings(body.data)).catch(() => {});
  }, []);

  useEffect(() => {
    const canvas = document.getElementById("pos-qr") as HTMLCanvasElement | null;
    if (!canvas || !link) return;
    QRCode.toCanvas(canvas, link, { width: 260, margin: 1, color: { dark: "#16121C", light: "#FFFFFF" } }).catch(() => {});
  }, [link]);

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
      const body = await apiFetch<{ checkoutUrl?: string; amountSats: string; pricing?: { currency: string; amount: string } }>("/api/invoices", {
        method: "POST",
        headers: { ...operatorHeaders(), "idempotency-key": `pos-${crypto.randomUUID()}` },
        body: JSON.stringify(fiat
          ? { currency: settings.currency, amount, memo: note.trim() || "Point of sale" }
          : { amountSats: amount, memo: note.trim() || "Point of sale" }),
      });
      const href = body.data.checkoutUrl ? `${window.location.origin}/${body.data.checkoutUrl.replace(/^\//, "")}` : "";
      setLink(href);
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
        {link ? (
          <section className="pos-result">
            <p className="pos-amount">{charged}</p>
            {note && <p className="mc-muted">{note}</p>}
            <div className="qr-loom"><canvas id="pos-qr" aria-label="Checkout QR" /></div>
            <p className="mc-muted">Customer scans to pay.</p>
            <button type="button" className="mc-primary" onClick={reset}>New sale</button>
          </section>
        ) : (
          <>
            <p className="pos-amount" aria-live="polite">{display}</p>
            {showNote && <input className="pos-note" value={note} onChange={(event) => setNote(event.target.value)} placeholder="Note" aria-label="Note" />}
            {error && <p className="mc-error" role="alert">{error}</p>}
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
