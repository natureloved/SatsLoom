import React, { useCallback, useEffect, useRef, useState } from "react";
import { apiBase, apiFetch, parseCheckoutHash, redeemCheckoutHandoffCode } from "../lib/api";
import { formatFiat, formatSats, paymentLabel } from "../lib/payment-label";
import { TEST_PAYMENT_NOTE } from "../lib/mode-copy";
import { payInstantCheckoutNote } from "../lib/custody-copy";
import { Logo } from "./Logo";
import { ThemeToggle, useTheme } from "./ThemeProvider";
import { QrCard } from "./QrCard";
import { CountdownRing } from "./motifs";
import { ReceiptVaultMotion } from "./ReceiptVaultMotion";
import {
  buildDepositRecipients,
  detectWallets,
  switchXverseToTachiSignet,
  walletErrorMessage,
  WALLET_INSTALL_URLS,
} from "../lib/wallet";
import { useXverseRoute } from "../lib/use-xverse-route";
import { XVERSE_CHECKOUT_ENABLED } from "../lib/features";
import { checkoutQrPayload, closedCheckoutCopy, isPayableCheckout } from "../lib/checkout-qr";
import { amountToPaySats, checkoutExceptionNotices, exceptionPaymentLabel, hasException } from "../lib/payment-exception";

type InvoiceView = {
  id: string;
  amountSats: string;
  memo?: string;
  orderId?: string;
  redirectUrl?: string;
  storeName?: string;
  expiresAt: string;
  merchantStatus: string;
  amountReceivedSats?: string;
  amountRemainingSats?: string;
  excessSats?: string;
  paymentExceptions?: string[];
  sandbox?: boolean;
  payInstantDemo?: {
    capped: boolean;
    approved?: boolean;
    perInvoiceCapSats: string | null;
    storeRemainingSats: string | null;
  } | null;
  merchantCustody?: string | null;
  payVault?: { available: boolean; merchantMustSignRegistration: boolean } | null;
  payments?: Array<{ id: string; rail: string; status: string; stage?: string }> | null;
  pricing?: { currency: string; amount: string; fallback?: boolean; note?: string } | null;
  settlement?: { txid?: string; explorerUrl?: string; bitcoinExplorerUrl?: string; vtxoId?: string } | null;
};

export function MerchantCheckout() {
  const { theme, toggle } = useTheme();
  const route = parseCheckoutHash();
  const [invoice, setInvoice] = useState<InvoiceView | null>(null);
  const [error, setError] = useState("");
  const [payError, setPayError] = useState("");
  const [busy, setBusy] = useState(false);
  const [remaining, setRemaining] = useState(0);
  const [address, setAddress] = useState("");
  const [redirectLeft, setRedirectLeft] = useState<number | null>(null);
  const [copiedKey, setCopiedKey] = useState("");
  const [receiptPlaying, setReceiptPlaying] = useState(false);
  /* Provider injected (extension / Xverse in-app browser) pays in place;
     a phone browser without one hands off to the Xverse app, which
     reopens this checkout in its own
     browser where the provider exists; desktop keeps install guidance. */
  const xverseRoute = useXverseRoute();
  const onReceiptPlaying = useCallback((playing: boolean) => setReceiptPlaying(playing), []);
  const [token, setToken] = useState(route?.token ?? "");
  const redeemedRef = useRef("");

  const load = async () => {
    if (!route) return;
    // Present the checkout token so the read returns full detail (order,
    // redirect); without it the API answers the checkout-safe public view.
    const headers: Record<string, string> = token ? { authorization: `Checkout ${token}` } : {};
    const body = await apiFetch<InvoiceView>(`/api/invoices/${route.invoiceId}`, { headers });
    setInvoice(body.data);
    setError("");
  };

  // Arrived via the Xverse app hand-off: redeem the single-use code for a
  // fresh checkout token (the original token never rode the deep link),
  // then rewrite the hash so reloads keep working.
  useEffect(() => {
    const code = route?.handoffCode;
    if (!route || !code || redeemedRef.current === code) return;
    redeemedRef.current = code;
    redeemCheckoutHandoffCode(route.invoiceId, code)
      .then((fresh) => {
        window.history.replaceState(null, "", `#checkout/${route.invoiceId}/${fresh}`);
        setToken(fresh);
      })
      .catch((cause) => setPayError(cause instanceof Error ? cause.message : String(cause)));
  }, [route?.invoiceId, route?.handoffCode]);

  // Custody comes from the invoice itself (its store), never from a
  // global vault read: an account store's checkout must not inherit
  // the legacy demo store's custody.
  useEffect(() => {
    if (!route) {
      setError("This link is missing a payment.");
      return;
    }
    load().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
    const refresh = () => { load().catch(() => {}); };
    // The event stream carries full invoice detail, so the API requires the
    // checkout token. EventSource cannot set headers, so stream via fetch
    // and keep the token out of the URL. Without a token, polling the
    // checkout-safe public view is the fallback.
    const controller = new AbortController();
    if (token) {
      void (async () => {
        try {
          const response = await fetch(`${apiBase()}/api/invoices/${route.invoiceId}/events`, {
            headers: { authorization: `Checkout ${token}` },
            signal: controller.signal,
          });
          if (!response.ok || !response.body) return;
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let boundary = buffer.indexOf("\n\n");
            while (boundary >= 0) {
              const frame = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              if (/^event: (invoice\.settled|invoice\.refunded)$/m.test(frame)) refresh();
              boundary = buffer.indexOf("\n\n");
            }
          }
        } catch {
          // Stream dropped or aborted; the poll below keeps the page current.
        }
      })();
    }
    const poll = window.setInterval(refresh, 4000);
    return () => {
      controller.abort();
      window.clearInterval(poll);
    };
  }, [route?.invoiceId, token]);

  useEffect(() => {
    if (!invoice?.expiresAt || invoice.merchantStatus === "Settled" || invoice.merchantStatus === "Refunded") return;
    const tick = () => setRemaining(Math.max(0, Math.ceil((Date.parse(invoice.expiresAt) - Date.now()) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [invoice?.expiresAt, invoice?.merchantStatus]);

  useEffect(() => {
    if (invoice?.merchantStatus !== "Settled" || !invoice.redirectUrl) {
      setRedirectLeft(null);
      return;
    }
    setRedirectLeft(8);
    const id = window.setInterval(() => {
      setRedirectLeft((current) => {
        if (current === null) return null;
        if (current <= 1) {
          window.location.assign(invoice.redirectUrl!);
          return 0;
        }
        return current - 1;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [invoice?.merchantStatus, invoice?.redirectUrl]);

  const pay = async () => {
    if (!invoice || !isPayableCheckout(invoice.merchantStatus, invoice.expiresAt)) return;
    setBusy(true);
    setPayError("");
    const headers: Record<string, string> = token ? { authorization: `Checkout ${token}` } : {};
    try {
      let payAddress = address;
      if (!payAddress) {
        const started = await apiFetch(`/api/tachi/invoices/${invoice.id}/pay-vault`, { method: "POST", headers, body: "{}" });
        payAddress = started.data.vaultAddress ?? "";
        setAddress(payAddress);
      }
      if (!payAddress) throw new Error("No payment address yet.");
      const wallets = detectWallets(window);
      const amountSats = Number(amountToPaySats(invoice));
      // Xverse only: it can be asked to add/switch to Tachi signet, so the
      // deposit cannot silently land on public signet. No other wallet is
      // offered — UniSat cannot be switched to Tachi signet at all.
      if (wallets.xverse) {
        const { request, BitcoinNetworkType } = await import("sats-connect");
        await switchXverseToTachiSignet((method, params) =>
          request(method, { ...params, type: BitcoinNetworkType.Signet }),
        );
        const response = await request("sendTransfer", {
          recipients: buildDepositRecipients(payAddress, amountSats),
        });
        if (response.status === "error") throw new Error(response.error.message);
      } else {
        throw new Error("No wallet detected. Install Xverse — SatsLoom will ask it to switch to Tachi signet — to pay with your own sats, or use the demo-pool instant pay above.");
      }
      await load();
    } catch (cause) {
      setPayError(walletErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  /** Start watching the store's vault and show its address for a manual send. */
  const showAddress = async () => {
    if (!invoice || !isPayableCheckout(invoice.merchantStatus, invoice.expiresAt)) return;
    setBusy(true);
    setPayError("");
    const headers: Record<string, string> = token ? { authorization: `Checkout ${token}` } : {};
    try {
      const started = await apiFetch(`/api/tachi/invoices/${invoice.id}/pay-vault`, { method: "POST", headers, body: "{}" });
      if (!started.data.vaultAddress) throw new Error("No payment address yet.");
      setAddress(started.data.vaultAddress);
      await load();
    } catch (cause) {
      setPayError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const testPay = async () => {
    if (!invoice || !isPayableCheckout(invoice.merchantStatus, invoice.expiresAt)) return;
    setBusy(true);
    setPayError("");
    const headers: Record<string, string> = token ? { authorization: `Checkout ${token}` } : {};
    try {
      await apiFetch(`/api/invoices/${invoice.id}/test-pay`, { method: "POST", headers, body: "{}" });
      await load();
    } catch (cause) {
      setPayError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const payInstant = async () => {
    if (!invoice || !isPayableCheckout(invoice.merchantStatus, invoice.expiresAt)) return;
    setBusy(true);
    setPayError("");
    const headers: Record<string, string> = token ? { authorization: `Checkout ${token}` } : {};
    try {
      const started = await apiFetch(`/api/tachi/invoices/${invoice.id}/pay-instant`, { method: "POST", headers, body: "{}" });
      let finished = false;
      for (let i = 0; i < 40; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const payment = await apiFetch(`/api/tachi/invoices/${invoice.id}/pay-instant/${started.data.id}`);
        if (payment.data.status === "paid" || payment.data.status === "failed") {
          if (payment.data.status === "failed") setPayError(payment.data.error ?? "Payment failed.");
          finished = true;
          break;
        }
      }
      if (!finished) setPayError("Payment sent and still confirming. Do not pay again; this page updates by itself.");
      await load();
    } catch (cause) {
      setPayError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const label = invoice ? exceptionPaymentLabel(invoice) : paymentLabel(undefined);
  const done = invoice?.merchantStatus === "Settled" || invoice?.merchantStatus === "Refunded";
  const clock = `${String(Math.floor(remaining / 60)).padStart(2, "0")}:${String(remaining % 60).padStart(2, "0")}`;
  const spanRef = useRef(0);
  if (remaining > spanRef.current) spanRef.current = remaining;
  const clockLabel = remaining > 0 ? `Expires in ${clock}` : "Expired";
  const payable = invoice ? isPayableCheckout(invoice.merchantStatus, invoice.expiresAt) : false;
  const custody = invoice?.merchantCustody ?? "";
  const awaitingMerchantSignature = (invoice?.payments ?? []).some(
    (payment) => payment.stage === "awaiting-merchant-signature" && payment.status === "watching",
  );
  const depositRegistering = (invoice?.payments ?? []).some(
    (payment) => payment.rail === "tachi-pay-vault" && payment.status === "watching"
      && (payment.stage === "deposit-found" || payment.stage === "registering"),
  );
  const closed = invoice && !done && !payable ? closedCheckoutCopy(invoice.merchantStatus) : null;
  const qrPayload = invoice
    ? checkoutQrPayload({
        origin: typeof window !== "undefined" ? window.location.origin : "",
        invoiceId: invoice.id,
        token,
        address,
        amountSats: amountToPaySats(invoice),
      })
    : "";
  const statusChips = (
    <>
      <span className="qr-chip">{label}</span>
      <span className="qr-chip">
        <CountdownRing remaining={remaining} total={Math.max(spanRef.current, remaining, 1)} label={clockLabel} />
      </span>
    </>
  );
  const copyValue = (key: string, value: string) => {
    navigator.clipboard?.writeText(value)?.catch(() => {});
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey(""), 1800);
  };
  // Amount hero + memo, shared by the unpaid checkout and the paid
  // receipt so both states read as one family. The unit sits inline
  // with the number and the block can never push past the card edge.
  const fiat = invoice?.pricing && invoice.pricing.currency !== "sats" ? invoice.pricing : null;
  // On the paid receipt the amount and memo rise in behind Paid while
  // the beads rain (co-rise, loom.css). The content is in the DOM and
  // reachable the whole time; only its paint is staggered.
  const riseStyle = (delayMs: number) =>
    ({ "--rise-delay": `${delayMs}ms` }) as React.CSSProperties;
  const renderAmountBlock = (stagger: boolean) =>
    invoice && (
      <>
        {fiat && (
          <p className={stagger ? "co-amount co-rise" : "co-amount"} style={stagger ? riseStyle(90) : undefined}>
            {formatFiat(fiat.currency, fiat.amount)}
          </p>
        )}
        <p
          className={`${fiat ? "co-sats" : "co-amount"}${stagger ? " co-rise" : ""}`}
          style={stagger ? riseStyle(fiat ? 140 : 90) : undefined}
        >
          {formatSats(invoice.amountSats)} <span>sats</span>
        </p>
        {fiat && (
          <p className={stagger ? "co-memo co-rise" : "co-memo"} style={stagger ? riseStyle(180) : undefined}>
            {fiat.fallback ? (fiat.note || "Price feed was down. This stand-in rate is locked.") : "Rate locked for this payment."}
          </p>
        )}
        {invoice.memo && (
          <p className={stagger ? "co-memo co-rise" : "co-memo"} style={stagger ? riseStyle(180) : undefined}>
            {invoice.memo}
          </p>
        )}
      </>
    );
  // Payment details as label/value rows, same arrangement as the invoice
  // detail (inv-* rows): the reference hash truncates in its chip with
  // Copy + View beside it instead of overflowing the card.
  const hasDetails = Boolean(
    invoice && (invoice.orderId || address || invoice.settlement?.txid || invoice.settlement?.explorerUrl || invoice.settlement?.bitcoinExplorerUrl),
  );
  const detailsRows = invoice && (
    <dl className="inv-rows co-rows">
      {invoice.orderId && (
        <div className="inv-row"><dt>Order</dt><dd>{invoice.orderId}</dd></div>
      )}
      {address && (
        <div className="inv-row">
          <dt>Address</dt>
          <dd className="inv-ref">
            <code title={address}>{address}</code>
            <button type="button" className="inv-copy" onClick={() => copyValue("address", address)}>
              {copiedKey === "address" ? "Copied" : "Copy"}
            </button>
          </dd>
        </div>
      )}
      {invoice.settlement?.txid && (
        <div className="inv-row">
          <dt>Reference</dt>
          <dd className="inv-ref">
            <code title={invoice.settlement.txid}>{invoice.settlement.txid}</code>
            <button type="button" className="inv-copy" onClick={() => copyValue("reference", invoice.settlement!.txid!)}>
              {copiedKey === "reference" ? "Copied" : "Copy"}
            </button>
            {invoice.settlement.explorerUrl && (
              <a href={invoice.settlement.explorerUrl} target="_blank" rel="noreferrer" aria-label="View on Tachi explorer">View ↗</a>
            )}
          </dd>
        </div>
      )}
      {!invoice.settlement?.txid && invoice.settlement?.explorerUrl && (
        <div className="inv-row">
          <dt>Tachi</dt>
          <dd><a href={invoice.settlement.explorerUrl} target="_blank" rel="noreferrer">View on Tachi ↗</a></dd>
        </div>
      )}
      {invoice.settlement?.bitcoinExplorerUrl && (
        <div className="inv-row">
          <dt>Bitcoin</dt>
          <dd><a href={invoice.settlement.bitcoinExplorerUrl} target="_blank" rel="noreferrer">View on Bitcoin ↗</a></dd>
        </div>
      )}
    </dl>
  );

  return (
    <div className="loom co-page">
      <div className="co-topbar">
        <ThemeToggle theme={theme} onToggle={toggle} />
      </div>
      <main className={receiptPlaying ? "co-card is-receipt-playing" : "co-card"}>
        {error && <p className="co-error" role="alert">{error}</p>}
        {invoice && (
          <>
            <div className="co-brandline">
              <Logo size={28} />
              <p className="co-store">{invoice.storeName || "SatsLoom"}</p>
            </div>
            {invoice.sandbox
              ? <p className="co-test">{TEST_PAYMENT_NOTE}</p>
              : payable && <p className="co-live-pill"><i aria-hidden="true" />Live · Tachi signet</p>}
            {!done && renderAmountBlock(false)}
            {!done && checkoutExceptionNotices(invoice)
              .filter((notice) => notice.kind === "partial" || notice.kind === "registration-blocked")
              .map((notice) => (
                <section key={notice.kind} className="co-exception" role="status" aria-label={notice.heading}>
                  <h2>{notice.heading}</h2>
                  <p>{notice.body}</p>
                </section>
              ))}
            {done ? (
              <section className="co-receipt">
                <ReceiptVaultMotion
                  play={invoice.merchantStatus === "Settled"}
                  onPlayingChange={onReceiptPlaying}
                />
                <h2 className="co-rise" style={riseStyle(0)}>{label}</h2>
                {renderAmountBlock(true)}
                {checkoutExceptionNotices(invoice).map((notice) => (
                  <section key={notice.kind} className="co-exception" role="status" aria-label={notice.heading}>
                    <h2>{notice.heading}</h2>
                    <p>{notice.body}</p>
                  </section>
                ))}
                {invoice.merchantStatus === "Settled" && (
                  <p className="co-return-note co-rise" style={riseStyle(220)}>
                    This page is your receipt — screenshot or bookmark it. No email receipt is sent.
                  </p>
                )}
                {invoice.redirectUrl && (
                  <>
                    {redirectLeft !== null && (
                      <p className="co-return-note co-rise" style={riseStyle(300)}>
                        Returning to the store in {redirectLeft}s.
                      </p>
                    )}
                    <a className="co-primary co-return co-rise" style={riseStyle(380)} href={invoice.redirectUrl}>
                      Return to store
                    </a>
                  </>
                )}
              </section>
            ) : closed ? (
              <section className="co-closed" aria-label={closed.heading}>
                <h2>{closed.heading}</h2>
                <p>{closed.body}</p>
              </section>
            ) : invoice.sandbox ? (
              <>
                <QrCard
                  payload={qrPayload}
                  label="Payment QR"
                  canvasId="pay-qr"
                  caption="Scan to pay"
                  copyValue={address || undefined}
                  copyLabel="Copy payment address"
                >
                  {statusChips}
                </QrCard>
                <button type="button" className="co-primary" disabled={busy} onClick={testPay}>{busy ? "Marking…" : "Mark as paid (test)"}</button>
              </>
            ) : (
              <>
                {awaitingMerchantSignature && (
                  <p className="co-memo" role="status">
                    Your deposit confirmed. The merchant registers it by signing with their key —
                    this page shows Paid once they sign. You do not need to pay again.
                  </p>
                )}
                {depositRegistering && !awaitingMerchantSignature && (
                  <p className="co-memo" role="status">Deposit found — registering it on Tachi. This page updates by itself.</p>
                )}
                <QrCard
                  payload={qrPayload}
                  label="Payment QR"
                  canvasId="pay-qr"
                  caption="Scan to pay"
                  copyValue={address || undefined}
                  copyLabel="Copy payment address"
                >
                  {statusChips}
                </QrCard>
                <div className="co-choice">
                  <button type="button" className="co-primary" disabled={busy} onClick={payInstant}>
                    {hasException(invoice, "partial")
                      ? `Pay remaining ${formatSats(invoice.amountRemainingSats)} sats instantly`
                      : "Pay instantly with Tachi"}
                  </button>
                  <p>{payInstantCheckoutNote(Boolean(invoice.payInstantDemo?.capped))} Confirms in seconds.</p>
                  {invoice.payInstantDemo?.capped && (
                    <p>
                      Demo pool: this store can settle up to{" "}
                      {formatSats(invoice.payInstantDemo.storeRemainingSats ?? "0")} more sats instantly
                      (max {formatSats(invoice.payInstantDemo.perInvoiceCapSats ?? "0")} per invoice).
                      {invoice.payInstantDemo.approved ? "Operator-approved allowance." : "Larger invoices pay on-chain."}
                    </p>
                  )}
                </div>
                {invoice.payVault?.available && !XVERSE_CHECKOUT_ENABLED && (
                  <div className="co-choice">
                    {address ? (
                      <>
                        <p>
                          Send {formatSats(amountToPaySats(invoice))} sats{hasException(invoice, "partial") ? " more" : ""} to
                          this address from a wallet on Tachi signet:
                        </p>
                        <p className="inv-ref">
                          <code title={address}>{address}</code>
                          <button type="button" className="inv-copy" onClick={() => copyValue("pay-address", address)}>
                            {copiedKey === "pay-address" ? "Copied" : "Copy"}
                          </button>
                        </p>
                        <p>Public Bitcoin signet looks the same but will not credit.</p>
                      </>
                    ) : (
                      <>
                        <button type="button" className="co-secondary" disabled={busy} onClick={showAddress}>
                          {busy ? "Getting address…" : "Pay on-chain"}
                        </button>
                        <p>Shows the store's address, for wallets on Tachi signet. Takes about one block.</p>
                      </>
                    )}
                  </div>
                )}
                {invoice.payVault?.available && XVERSE_CHECKOUT_ENABLED && (
                  <div className="co-choice">
                    {xverseRoute.route === "app" ? (
                      <>
                        {xverseRoute.appUrl ? (
                        <a
                          className="co-secondary"
                          href={xverseRoute.appUrl}
                          onClick={(event) => {
                            /* Provider injected late: pay here instead of leaving. */
                            if (detectWallets(window).xverse) {
                              event.preventDefault();
                              void pay();
                            }
                          }}
                        >
                          Open in Xverse app
                        </a>
                        ) : (
                          <button type="button" className="co-primary" disabled>
                            {xverseRoute.appUrlPending ? "Preparing Xverse app…" : "Open in Xverse app"}
                          </button>
                        )}
                        {xverseRoute.appUrlError && <p className="co-error" role="alert">{xverseRoute.appUrlError}</p>}
                        <p>Send {formatSats(amountToPaySats(invoice))} sats{hasException(invoice, "partial") ? " more" : ""}.</p>
                        <p>
                          Paying continues inside the Xverse app: this checkout opens in the Xverse
                          browser, then tap Pay with Xverse and approve the Tachi signet switch there.
                        </p>
                        <p>
                          No Xverse app yet?{" "}
                          <a href={WALLET_INSTALL_URLS.xverse} target="_blank" rel="noreferrer">Get Xverse</a>,
                          then come back and tap Open in Xverse app.
                        </p>
                      </>
                    ) : (
                      <>
                        <button type="button" className="co-secondary" disabled={busy} onClick={pay}>{busy ? "Paying…" : "Pay with Xverse"}</button>
                        <p>Send {formatSats(amountToPaySats(invoice))} sats{hasException(invoice, "partial") ? " more" : ""}.</p>
                        {xverseRoute.route === "install" && (
                          <p>
                            No Xverse yet?{" "}
                            <a href={WALLET_INSTALL_URLS.xverse} target="_blank" rel="noreferrer">Get Xverse</a>,
                            then reload this checkout.
                          </p>
                        )}
                      </>
                    )}
                  </div>
                )}
                {custody === "merchant" && (
                  <p className="co-memo">
                    On-chain pay goes to the merchant's own vault. After your deposit confirms, the
                    merchant registers it by signing with their key — Paid appears once they sign.
                  </p>
                )}
                {invoice.payVault && !invoice.payVault.available && (
                  <p className="co-memo">On-chain pay is not set up for this store yet.</p>
                )}
              </>
            )}
            {payError && <p className="co-error" role="alert">{payError}</p>}
            {hasDetails && (done ? (
              <section className="co-details co-rise" style={riseStyle(520)} aria-label="Payment details">
                <h3 className="co-details-title">Payment details</h3>
                {detailsRows}
              </section>
            ) : (
              <details className="mc-details co-details-fold">
                <summary>Payment details</summary>
                {detailsRows}
              </details>
            ))}
          </>
        )}
      </main>
    </div>
  );
}
