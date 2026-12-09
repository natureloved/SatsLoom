import React, { useEffect, useState } from "react";
import QRCode from "qrcode";
import { apiBase, apiFetch, parseCheckoutHash } from "../lib/api";
import {
  WALLET_INSTALL_URLS,
  buildDepositRecipients,
  connectUniSat,
  detectWallets,
  payWithUniSat,
  walletErrorMessage,
  type ConnectedWallet,
  type UniSatLike,
} from "../lib/wallet";
import { ThemeToggle, useTheme } from "./ThemeProvider";

type InvoiceView = {
  id: string;
  amountSats: string;
  memo?: string;
  orderId?: string;
  redirectUrl?: string;
  storeName?: string;
  expiresAt: string;
  merchantStatus: string;
  lifecycle: string;
  settlement?: {
    status?: string;
    txid?: string;
    vtxoId?: string;
    explorerUrl?: string;
    bitcoinExplorerUrl?: string;
    routeId?: string;
    late?: boolean;
    simulation?: boolean;
  } | null;
  payments?: Array<{
    id: string;
    rail: string;
    status: string;
    explorerUrl?: string;
    bitcoinExplorerUrl?: string;
    txid?: string;
    error?: string | null;
    unmatchedDeposits?: Array<{ amountSats: string; bitcoinExplorerUrl?: string; txid: string }>;
  }>;
};

function formatSats(value: string | number | undefined): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return "0";
  return Math.round(n).toLocaleString("en-US");
}

function btcAmount(sats: string): string {
  const n = Number(sats);
  if (!Number.isFinite(n)) return "0";
  return (n / 100_000_000).toFixed(8);
}

export function MerchantCheckout() {
  const { theme, toggle } = useTheme();
  const route = parseCheckoutHash();
  const [invoice, setInvoice] = useState<InvoiceView | null>(null);
  const [error, setError] = useState("");
  const [payError, setPayError] = useState("");
  const [busy, setBusy] = useState<"instant" | "vault" | "wallet" | "">("");
  const [remaining, setRemaining] = useState(0);
  const [vaultAddress, setVaultAddress] = useState("");
  const [paymentId, setPaymentId] = useState("");
  const [wallet, setWallet] = useState<ConnectedWallet | null>(null);
  const [wallets, setWallets] = useState({ xverse: false, unisat: false });
  const [copied, setCopied] = useState("");
  const [redirectLeft, setRedirectLeft] = useState<number | null>(null);

  const token = route?.token ?? "";

  const load = async () => {
    if (!route) return;
    const body = await apiFetch<InvoiceView>(`/api/invoices/${route.invoiceId}`);
    setInvoice(body.data);
    setError("");
  };

  useEffect(() => {
    setWallets(detectWallets(window));
    if (!route) {
      setError("This checkout link is missing an invoice id.");
      return;
    }
    load().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
    const events = new EventSource(`${apiBase()}/api/invoices/${route.invoiceId}/events`);
    const refresh = () => { load().catch(() => {}); };
    events.addEventListener("snapshot", refresh);
    events.addEventListener("invoice.settled", refresh);
    events.addEventListener("invoice.refunded", refresh);
    events.addEventListener("payment.confirmed", refresh);
    const poll = window.setInterval(refresh, 4000);
    return () => {
      events.close();
      window.clearInterval(poll);
    };
  }, [route?.invoiceId]);

  useEffect(() => {
    if (!invoice?.expiresAt || invoice.merchantStatus === "Settled" || invoice.merchantStatus === "Refunded") return;
    const tick = () => setRemaining(Math.max(0, Math.ceil((Date.parse(invoice.expiresAt) - Date.now()) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [invoice?.expiresAt, invoice?.merchantStatus]);

  useEffect(() => {
    const target = invoice?.merchantStatus === "Settled" ? invoice.redirectUrl : "";
    if (!target) {
      setRedirectLeft(null);
      return;
    }
    setRedirectLeft(8);
    const id = window.setInterval(() => {
      setRedirectLeft((current) => {
        if (current === null) return null;
        if (current <= 1) {
          window.location.assign(target);
          return 0;
        }
        return current - 1;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [invoice?.merchantStatus, invoice?.redirectUrl]);

  useEffect(() => {
    const canvas = document.getElementById("checkout-qr") as HTMLCanvasElement | null;
    if (!canvas || !vaultAddress || !invoice) return;
    const uri = `bitcoin:${vaultAddress}?amount=${btcAmount(invoice.amountSats)}`;
    QRCode.toCanvas(canvas, uri, { width: 196, margin: 1, color: { dark: "#17130A", light: "#FFFFFF" } }).catch(() => {});
  }, [vaultAddress, invoice?.amountSats, invoice?.merchantStatus]);

  const checkoutAuth: Record<string, string> = token ? { authorization: `Checkout ${token}` } : {};

  const payInstant = async () => {
    if (!invoice) return;
    setBusy("instant");
    setPayError("");
    try {
      const started = await apiFetch(`/api/tachi/invoices/${invoice.id}/pay-instant`, { method: "POST", headers: checkoutAuth, body: "{}" });
      setPaymentId(started.data.id);
      for (let i = 0; i < 40; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const payment = await apiFetch(`/api/tachi/invoices/${invoice.id}/pay-instant/${started.data.id}`);
        if (payment.data.status === "paid" || payment.data.status === "failed") {
          if (payment.data.status === "failed") setPayError(payment.data.error ?? "Instant payment failed.");
          break;
        }
      }
      await load();
    } catch (cause) {
      setPayError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy("");
    }
  };

  const startVault = async () => {
    if (!invoice) return;
    setBusy("vault");
    setPayError("");
    try {
      const started = await apiFetch(`/api/tachi/invoices/${invoice.id}/pay-vault`, { method: "POST", headers: checkoutAuth, body: "{}" });
      setPaymentId(started.data.id);
      setVaultAddress(started.data.vaultAddress ?? "");
      await load();
    } catch (cause) {
      setPayError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy("");
    }
  };

  const copy = async (value: string, label: string) => {
    await navigator.clipboard.writeText(value);
    setCopied(label);
    window.setTimeout(() => setCopied(""), 1600);
  };

  const payWallet = async (provider: "xverse" | "unisat") => {
    if (!invoice || !vaultAddress) return;
    setBusy("wallet");
    setPayError("");
    try {
      const amountSats = Number(invoice.amountSats);
      if (provider === "unisat") {
        const unisat = (window as unknown as { unisat?: UniSatLike }).unisat;
        if (!unisat) throw new Error("UniSat is not installed.");
        const connected = wallet?.provider === "unisat" ? wallet : await connectUniSat(unisat);
        setWallet(connected);
        await payWithUniSat(unisat, { vaultAddress, amountSats });
      } else {
        const satsConnect = await import("sats-connect");
        const response = await satsConnect.request("sendTransfer", {
          recipients: buildDepositRecipients(vaultAddress, amountSats),
        });
        if (response.status === "error") throw new Error(response.error.message);
      }
      setPayError("");
    } catch (cause) {
      setPayError(walletErrorMessage(cause));
    } finally {
      setBusy("");
    }
  };

  const status = invoice?.merchantStatus ?? "New";
  const settled = status === "Settled" || status === "Refunded";
  const clock = `${String(Math.floor(remaining / 60)).padStart(2, "0")}:${String(remaining % 60).padStart(2, "0")}`;
  const deposit = invoice?.payments?.find((payment) => payment.bitcoinExplorerUrl);

  return (
    <div className="co-page">
      <header className="co-bar">
        <a className="co-brand" href="#invoices">SATS<b>LOOM</b></a>
        <ThemeToggle theme={theme} onToggle={toggle} />
      </header>
      <main className="co-card">
        {error && <p className="co-error" role="alert">{error}</p>}
        {invoice && (
          <>
            <p className="co-store">{invoice.storeName || "SatsLoom"}</p>
            <p className="co-amount">{formatSats(invoice.amountSats)} <span>sats</span></p>
            <p className="co-btc">{btcAmount(invoice.amountSats)} BTC · signet</p>
            {invoice.memo && <p className="co-memo">{invoice.memo}</p>}
            <dl className="co-meta">
              {invoice.orderId && <><dt>Order</dt><dd>{invoice.orderId}</dd></>}
              <dt>Status</dt>
              <dd><span className={`co-status co-${status.toLowerCase()}`}>{status}{invoice.settlement?.late ? " · late" : ""}</span></dd>
              {!settled && <><dt>Expires</dt><dd>{remaining > 0 ? clock : "Expired"}</dd></>}
            </dl>

            {settled ? (
              <section className="co-receipt" aria-label="Receipt">
                <h2>Receipt</h2>
                <p>{status === "Refunded" ? "This payment was refunded." : "Payment received. The merchant invoice is settled."}</p>
                {invoice.settlement?.explorerUrl && invoice.settlement.txid && (
                  <p><a href={invoice.settlement.explorerUrl} target="_blank" rel="noreferrer">Tachi explorer · {invoice.settlement.txid.slice(0, 16)}…</a></p>
                )}
                {invoice.settlement?.bitcoinExplorerUrl && (
                  <p><a href={invoice.settlement.bitcoinExplorerUrl} target="_blank" rel="noreferrer">Bitcoin explorer · deposit</a></p>
                )}
                {deposit?.bitcoinExplorerUrl && deposit.bitcoinExplorerUrl !== invoice.settlement?.bitcoinExplorerUrl && (
                  <p><a href={deposit.bitcoinExplorerUrl} target="_blank" rel="noreferrer">Bitcoin explorer · deposit</a></p>
                )}
                {invoice.settlement?.vtxoId && <p className="co-dim">VTXO {invoice.settlement.vtxoId.slice(0, 16)}…</p>}
                {invoice.redirectUrl && redirectLeft !== null && (
                  <p>
                    Returning to the store in {redirectLeft}s.{" "}
                    <button type="button" className="co-text" onClick={() => setRedirectLeft(null)}>Stay on this receipt</button>
                    {" · "}
                    <a href={invoice.redirectUrl}>Return now</a>
                  </p>
                )}
              </section>
            ) : (
              <div className="co-pays">
                <section>
                  <h2>Pay instantly</h2>
                  <p>Owner-signed Tachi transfer from the store&apos;s funded customer vault. It commits on the ledger in seconds. Signet only.</p>
                  <button type="button" className="co-primary" disabled={busy !== ""} onClick={payInstant}>
                    {busy === "instant" ? "Paying…" : "Pay instantly"}
                  </button>
                </section>
                <section>
                  <h2>Pay from your wallet</h2>
                  <p>Send exactly {formatSats(invoice.amountSats)} sats on Bitcoin signet to the merchant vault. Xverse or UniSat signs in the wallet. Keys stay there.</p>
                  {!vaultAddress ? (
                    <button type="button" className="co-primary" disabled={busy !== ""} onClick={startVault}>
                      {busy === "vault" ? "Preparing…" : "Show payment address"}
                    </button>
                  ) : (
                    <>
                      <canvas id="checkout-qr" aria-label="Bitcoin payment QR" />
                      <p className="co-address">
                        <code>{vaultAddress}</code>
                        <button type="button" className="co-text" onClick={() => copy(vaultAddress, "address")}>{copied === "address" ? "Copied" : "Copy"}</button>
                      </p>
                      <div className="co-wallets">
                        {wallets.xverse ? (
                          <button type="button" disabled={busy !== ""} onClick={() => payWallet("xverse")}>Pay with Xverse</button>
                        ) : (
                          <a href={WALLET_INSTALL_URLS.xverse} target="_blank" rel="noreferrer">Install Xverse</a>
                        )}
                        {wallets.unisat ? (
                          <button type="button" disabled={busy !== ""} onClick={() => payWallet("unisat")}>Pay with UniSat</button>
                        ) : (
                          <a href={WALLET_INSTALL_URLS.unisat} target="_blank" rel="noreferrer">Install UniSat</a>
                        )}
                      </div>
                      {paymentId && <p className="co-dim">Watching for the deposit. This page updates when it settles.</p>}
                    </>
                  )}
                </section>
              </div>
            )}
            {payError && <p className="co-error" role="alert">{payError}</p>}
            {!token && <p className="co-dim">This link has no checkout token. In production the pay buttons need the token from the merchant&apos;s checkout link.</p>}
          </>
        )}
      </main>
    </div>
  );
}
