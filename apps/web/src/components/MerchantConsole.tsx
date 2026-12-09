import React, { useEffect, useMemo, useState } from "react";
import QRCode from "qrcode";
import { apiFetch, operatorHeaders, operatorToken, setOperatorToken } from "../lib/api";
import { ThemeToggle, useTheme } from "./ThemeProvider";

type InvoiceRow = {
  id: string;
  amountSats: string;
  memo?: string;
  orderId?: string;
  buyerEmail?: string;
  redirectUrl?: string;
  createdAt: string;
  expiresAt: string;
  merchantStatus: string;
  lifecycle: string;
  storeName?: string;
  settlement?: { txid?: string; explorerUrl?: string; bitcoinExplorerUrl?: string; routeId?: string; simulation?: boolean; late?: boolean; vtxoId?: string } | null;
  events?: Array<{ id: string; type: string; at: string; simulation: boolean }>;
  payments?: Array<{ id: string; rail: string; status: string; amountSats: string; txid?: string; explorerUrl?: string; bitcoinExplorerUrl?: string; error?: string | null; unmatchedDeposits?: Array<{ amountSats: string; txid: string; bitcoinExplorerUrl?: string }> }>;
  checkoutToken?: string;
  checkoutUrl?: string;
};

type Overview = {
  storeName?: string;
  invoiceCount?: number;
  settledCount?: number;
  settledSats?: string;
  pendingCount?: number;
  pendingSats?: string;
  refundedSats?: string;
  revenueSats?: string;
};

const STATUSES = ["", "New", "Processing", "Settled", "Expired", "Refunded", "Invalid"];

function sats(value: string | number | undefined): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return "0";
  return Math.round(n).toLocaleString("en-US");
}

function when(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

export function MerchantConsole() {
  const { theme, toggle } = useTheme();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [invoices, setInvoices] = useState<InvoiceRow[]>([]);
  const [vault, setVault] = useState<{ vaultAddress?: string; spendableSats?: string | null; network?: string } | null>(null);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<InvoiceRow | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [amount, setAmount] = useState("2100");
  const [description, setDescription] = useState("Drip coffee");
  const [orderId, setOrderId] = useState("1042");
  const [buyerEmail, setBuyerEmail] = useState("");
  const [redirectUrl, setRedirectUrl] = useState("");
  const [issued, setIssued] = useState<InvoiceRow | null>(null);
  const [tokenDraft, setTokenDraft] = useState(operatorToken());

  const load = async () => {
    const headers = operatorHeaders();
    const [overviewBody, listBody] = await Promise.all([
      apiFetch<Overview>("/api/overview", { headers }),
      apiFetch<{ invoices: InvoiceRow[] }>(`/api/invoices?limit=100${status ? `&status=${encodeURIComponent(status)}` : ""}${query ? `&q=${encodeURIComponent(query)}` : ""}`, { headers }),
    ]);
    setOverview(overviewBody.data);
    setInvoices(listBody.data.invoices ?? []);
    try {
      const vaultBody = await apiFetch("/api/tachi/merchant-vault");
      setVault(vaultBody.data);
    } catch {
      setVault(null);
    }
  };

  useEffect(() => {
    const handle = window.setTimeout(() => {
      load().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
    }, 200);
    return () => window.clearTimeout(handle);
  }, [status, query]);

  useEffect(() => {
    if (!issued?.checkoutUrl) return;
    const canvas = document.getElementById("issue-qr") as HTMLCanvasElement | null;
    if (!canvas) return;
    const url = `${window.location.origin}/${issued.checkoutUrl.replace(/^\//, "")}`;
    QRCode.toCanvas(canvas, url, { width: 168, margin: 1, color: { dark: "#17130A", light: "#FFFFFF" } }).catch(() => {});
  }, [issued?.checkoutUrl]);

  const openDetail = async (id: string) => {
    setSelectedId(id);
    setError("");
    try {
      const body = await apiFetch<InvoiceRow>(`/api/invoices/${id}`, { headers: operatorHeaders() });
      setDetail(body.data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const createInvoice = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const body = await apiFetch<InvoiceRow>("/api/invoices", {
        method: "POST",
        headers: { ...operatorHeaders(), "idempotency-key": `invoice:${crypto.randomUUID()}` },
        body: JSON.stringify({
          amountSats: amount.trim(),
          memo: description.trim(),
          orderId: orderId.trim() || undefined,
          buyerEmail: buyerEmail.trim() || undefined,
          redirectUrl: redirectUrl.trim() || undefined,
        }),
      });
      setIssued(body.data);
      setNotice("Invoice issued. Send the checkout link to the customer.");
      setSelectedId(body.data.id);
      await load();
      await openDetail(body.data.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const refund = async () => {
    if (!detail) return;
    setBusy(true);
    setError("");
    try {
      const body = await apiFetch(`/api/invoices/${detail.id}/refund`, {
        method: "POST",
        headers: operatorHeaders(),
        body: JSON.stringify({ reason: "Merchant refund" }),
      });
      setNotice(body.data?.executed ? "Refund sent on the Tachi ledger." : "Refund recorded.");
      await openDetail(detail.id);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const checkoutLink = useMemo(() => {
    if (!issued?.checkoutUrl) return "";
    return `${window.location.origin}/${issued.checkoutUrl.replace(/^\//, "")}`;
  }, [issued?.checkoutUrl]);

  const store = overview?.storeName || invoices[0]?.storeName || "SatsLoom";

  return (
    <div className="mc-page">
      <header className="mc-top">
        <div>
          <p className="mc-kicker">Merchant console</p>
          <h1>{store}</h1>
        </div>
        <div className="mc-top-actions">
          <a href="#product">Product notes</a>
          <a href="#lab">Lab</a>
          <ThemeToggle theme={theme} onToggle={toggle} />
        </div>
      </header>

      <section className="mc-stats" aria-label="Store totals">
        <article>
          <span>Vault balance</span>
          <strong>{vault?.spendableSats != null ? `${sats(vault.spendableSats)} sats` : "No vault yet"}</strong>
          <small>{vault?.vaultAddress ? `${vault.vaultAddress.slice(0, 18)}… · signet` : "No merchant vault on this API yet"}</small>
        </article>
        <article>
          <span>Settled revenue</span>
          <strong>{sats(overview?.revenueSats ?? overview?.settledSats)} sats</strong>
          <small>{overview?.settledCount ?? 0} settled</small>
        </article>
        <article>
          <span>Pending</span>
          <strong>{sats(overview?.pendingSats)} sats</strong>
          <small>{overview?.pendingCount ?? 0} open</small>
        </article>
        <article>
          <span>Refunded</span>
          <strong>{sats(overview?.refundedSats)} sats</strong>
          <small>{overview?.invoiceCount ?? invoices.length} invoices</small>
        </article>
      </section>

      {error && <p className="mc-error" role="alert">{error}</p>}
      {notice && <p className="mc-notice" role="status">{notice}</p>}

      <div className="mc-grid">
        <form className="mc-panel" onSubmit={createInvoice}>
          <h2>New invoice</h2>
          <label>Amount (sats)<input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="numeric" required /></label>
          <label>Description<input value={description} onChange={(event) => setDescription(event.target.value)} maxLength={200} required /></label>
          <label>Order ID<input value={orderId} onChange={(event) => setOrderId(event.target.value)} maxLength={64} /></label>
          <label>Buyer email<input value={buyerEmail} onChange={(event) => setBuyerEmail(event.target.value)} type="email" placeholder="optional" /></label>
          <label>Redirect URL<input value={redirectUrl} onChange={(event) => setRedirectUrl(event.target.value)} placeholder="https://store.example/thanks" /></label>
          <button type="submit" className="mc-primary" disabled={busy}>{busy ? "Working…" : "Create invoice"}</button>
          {issued && checkoutLink && (
            <div className="mc-issued">
              <p>Checkout link</p>
              <code>{checkoutLink}</code>
              <button type="button" onClick={() => navigator.clipboard.writeText(checkoutLink)}>Copy link</button>
              <canvas id="issue-qr" aria-label="Checkout QR" />
              <a href={issued.checkoutUrl}>Open checkout</a>
            </div>
          )}
        </form>

        <section className="mc-panel">
          <div className="mc-filters">
            <h2>Invoices</h2>
            <label className="mc-inline">Search
              <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Order, email, id" />
            </label>
            <label className="mc-inline">Status
              <select value={status} onChange={(event) => setStatus(event.target.value)}>
                {STATUSES.map((item) => <option key={item || "all"} value={item}>{item || "All"}</option>)}
              </select>
            </label>
            <button type="button" onClick={() => load().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))}>Refresh</button>
          </div>
          <div className="mc-table-wrap">
            <table className="mc-table">
              <thead>
                <tr><th>Created</th><th>Order</th><th>Description</th><th>Amount</th><th>Status</th></tr>
              </thead>
              <tbody>
                {invoices.length === 0 && <tr><td colSpan={5}>No invoices match.</td></tr>}
                {invoices.map((row) => (
                  <tr
                    key={row.id}
                    className={selectedId === row.id ? "is-selected" : ""}
                    tabIndex={0}
                    onClick={() => openDetail(row.id)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        openDetail(row.id);
                      }
                    }}
                  >
                    <td>{when(row.createdAt)}</td>
                    <td>{row.orderId || "—"}</td>
                    <td>{row.memo || "—"}</td>
                    <td>{sats(row.amountSats)}</td>
                    <td><span className={`co-status co-${row.merchantStatus.toLowerCase()}`}>{row.merchantStatus}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {detail && (
        <section className="mc-panel mc-detail" aria-label="Invoice detail">
          <header>
            <h2>{detail.orderId ? `Order ${detail.orderId}` : detail.id.slice(0, 8)}</h2>
            <span className={`co-status co-${detail.merchantStatus.toLowerCase()}`}>{detail.merchantStatus}{detail.settlement?.late ? " · late" : ""}</span>
          </header>
          <p>{detail.memo} · {sats(detail.amountSats)} sats · {detail.buyerEmail || "no buyer email"}</p>
          {detail.settlement?.simulation === true && <p className="mc-sim">This settlement was recorded by the lab rail. It did not move signet sats.</p>}
          {detail.settlement?.explorerUrl && <p><a href={detail.settlement.explorerUrl} target="_blank" rel="noreferrer">Tachi explorer</a></p>}
          {detail.settlement?.bitcoinExplorerUrl && <p><a href={detail.settlement.bitcoinExplorerUrl} target="_blank" rel="noreferrer">Bitcoin explorer</a></p>}
          <h3>Payments</h3>
          <ul>
            {(detail.payments ?? []).length === 0 && <li>No payment attempt yet.</li>}
            {(detail.payments ?? []).map((payment) => (
              <li key={payment.id}>
                {payment.rail} · {payment.status} · {sats(payment.amountSats)} sats
                {payment.explorerUrl && <> · <a href={payment.explorerUrl} target="_blank" rel="noreferrer">explorer</a></>}
                {payment.bitcoinExplorerUrl && <> · <a href={payment.bitcoinExplorerUrl} target="_blank" rel="noreferrer">bitcoin</a></>}
                {payment.error && <span className="mc-error"> {payment.error}</span>}
                {(payment.unmatchedDeposits ?? []).map((deposit) => (
                  <span key={deposit.txid}> · off-amount {deposit.amountSats} sats (not credited)</span>
                ))}
              </li>
            ))}
          </ul>
          <h3>Events</h3>
          <ol className="mc-events">
            {(detail.events ?? []).map((event) => (
              <li key={event.id}><time dateTime={event.at}>{when(event.at)}</time> {event.type}{event.simulation ? " · simulation" : ""}</li>
            ))}
          </ol>
          {detail.merchantStatus === "Settled" && detail.settlement?.routeId === "tachi-pay-instant" && detail.settlement.simulation === false && (
            <button type="button" className="mc-primary" disabled={busy} onClick={refund}>Refund on Tachi</button>
          )}
          {detail.settlement?.routeId === "tachi-pay-vault" && detail.settlement.simulation === false && (
            <p className="mc-sim">Pay-to-vault refunds are not sent from here. The customer paid from their own signet wallet, and this adapter will not guess a transfer back. The invoice stays Settled.</p>
          )}
        </section>
      )}

      <details className="mc-operator">
        <summary>Operator token</summary>
        <p>Customers never see this. It unlocks the invoice list, refunds, and vault actions when the API is in production. Leave it empty for a local demo.</p>
        <label>Admin token
          <input type="password" value={tokenDraft} autoComplete="off" onChange={(event) => setTokenDraft(event.target.value)} />
        </label>
        <button type="button" onClick={() => { setOperatorToken(tokenDraft.trim()); load().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause))); }}>Save token</button>
      </details>
    </div>
  );
}
