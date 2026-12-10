import React, { useEffect, useState } from "react";
import QRCode from "qrcode";
import { apiFetch, operatorHeaders, operatorToken, setOperatorToken } from "../lib/api";
import { formatFiat, formatSats, paymentLabel } from "../lib/payment-label";
import type { ConsoleSection } from "../lib/routes";
import { DeveloperScreen, PaymentLinksScreen, PayoutsScreen } from "./store-screens";
import { ThemeToggle, useTheme } from "./ThemeProvider";

type InvoiceRow = {
  id: string;
  amountSats: string;
  memo?: string;
  orderId?: string;
  buyerEmail?: string;
  redirectUrl?: string;
  createdAt: string;
  merchantStatus: string;
  storeName?: string;
  settlement?: { txid?: string; explorerUrl?: string; bitcoinExplorerUrl?: string; routeId?: string; simulation?: boolean; late?: boolean } | null;
  events?: Array<{ id: string; type: string; at: string; simulation: boolean }>;
  payments?: Array<{ id: string; rail: string; status: string; amountSats: string; txid?: string; explorerUrl?: string; bitcoinExplorerUrl?: string; error?: string | null }>;
  checkoutUrl?: string;
  sandbox?: boolean;
  pricing?: { currency: string; amount: string } | null;
};

type Overview = {
  storeName?: string;
  settledCount?: number;
  settledSats?: string;
  pendingCount?: number;
  pendingSats?: string;
  revenueSats?: string;
};

type StoreSettings = { currency?: "sats" | "USD" | "NGN"; sandbox?: boolean };

const NAV: Array<{ href: string; id: ConsoleSection; label: string }> = [
  { href: "#dashboard", id: "dashboard", label: "Dashboard" },
  { href: "#invoices", id: "invoices", label: "Invoices" },
  { href: "#links", id: "links", label: "Payment links" },
  { href: "#payouts", id: "payouts", label: "Payouts" },
  { href: "#settings", id: "settings", label: "Settings" },
];

function amountLabel(row: { amountSats: string; pricing?: { currency: string; amount: string } | null }): string {
  if (row.pricing && row.pricing.currency !== "sats") return `${formatFiat(row.pricing.currency, row.pricing.amount)} · ${formatSats(row.amountSats)} sats`;
  return `${formatSats(row.amountSats)} sats`;
}

const FILTERS: Array<{ value: string; label: string }> = [
  { value: "", label: "All" },
  { value: "waiting", label: "Waiting for payment" },
  { value: "Settled", label: "Paid" },
  { value: "Expired", label: "Expired" },
  { value: "Refunded", label: "Refunded" },
];

function when(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export function MerchantConsole({ section }: { section: ConsoleSection }) {
  const { theme, toggle } = useTheme();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [invoices, setInvoices] = useState<InvoiceRow[]>([]);
  const [vault, setVault] = useState<{ vaultAddress?: string; spendableSats?: string | null } | null>(null);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [detail, setDetail] = useState<InvoiceRow | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState("");
  const [orderId, setOrderId] = useState("");
  const [buyerEmail, setBuyerEmail] = useState("");
  const [redirectUrl, setRedirectUrl] = useState("");
  const [issuedLink, setIssuedLink] = useState("");
  const [tokenDraft, setTokenDraft] = useState(operatorToken());
  const [settings, setSettings] = useState<StoreSettings>({ currency: "sats", sandbox: false });

  const load = async (search = query, filter = status) => {
    const headers = operatorHeaders();
    const apiStatus = filter === "waiting" ? "" : filter;
    const [overviewBody, listBody] = await Promise.all([
      apiFetch<Overview>("/api/overview", { headers }),
      apiFetch<{ invoices: InvoiceRow[] }>(`/api/invoices?limit=50${apiStatus ? `&status=${encodeURIComponent(apiStatus)}` : ""}${search ? `&q=${encodeURIComponent(search)}` : ""}`, { headers }),
    ]);
    setOverview(overviewBody.data);
    const rows = listBody.data.invoices ?? [];
    setInvoices(filter === "waiting" ? rows.filter((row) => row.merchantStatus === "New" || row.merchantStatus === "Processing") : rows);
    try {
      setVault((await apiFetch("/api/tachi/merchant-vault")).data);
    } catch {
      setVault(null);
    }
    try {
      setSettings((await apiFetch<StoreSettings>("/api/store/settings", { headers })).data);
    } catch {
      // Settings stay at the last values. The store still lists invoices.
    }
  };

  useEffect(() => {
    const search = section === "invoices" ? query : "";
    const filter = section === "invoices" ? status : "";
    const handle = window.setTimeout(() => {
      load(search, filter).catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
    }, 150);
    return () => window.clearTimeout(handle);
  }, [section, status, query]);

  useEffect(() => {
    const canvas = document.getElementById("issue-qr") as HTMLCanvasElement | null;
    if (!canvas || !issuedLink) return;
    QRCode.toCanvas(canvas, issuedLink, { width: 160, margin: 1, color: { dark: "#17130A", light: "#FFFFFF" } }).catch(() => {});
  }, [issuedLink]);

  const openDetail = async (id: string) => {
    setError("");
    try {
      setDetail((await apiFetch<InvoiceRow>(`/api/invoices/${id}`, { headers: operatorHeaders() })).data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const createInvoice = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const body = await apiFetch<InvoiceRow>("/api/invoices", {
        method: "POST",
        headers: { ...operatorHeaders(), "idempotency-key": `invoice:${crypto.randomUUID()}` },
        body: JSON.stringify({
          ...(settings.currency === "sats" || !settings.currency
            ? { amountSats: amount.trim() }
            : { currency: settings.currency, amount: amount.trim() }),
          memo: description.trim(),
          orderId: orderId.trim() || undefined,
          buyerEmail: buyerEmail.trim() || undefined,
          redirectUrl: redirectUrl.trim() || undefined,
        }),
      });
      const link = body.data.checkoutUrl
        ? `${window.location.origin}/${body.data.checkoutUrl.replace(/^\//, "")}`
        : "";
      setIssuedLink(link);
      setNotice("Invoice ready. Send the customer this link.");
      setCreating(false);
      await load();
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
      await apiFetch(`/api/invoices/${detail.id}/refund`, {
        method: "POST",
        headers: operatorHeaders(),
        body: JSON.stringify({ reason: "Merchant refund" }),
      });
      setNotice("Refunded.");
      await openDetail(detail.id);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const saveSettings = async (next: StoreSettings) => {
    setSettings(next);
    setError("");
    try {
      const saved = await apiFetch<StoreSettings>("/api/store/settings", {
        method: "POST",
        headers: operatorHeaders(),
        body: JSON.stringify({ currency: next.currency, sandbox: next.sandbox }),
      });
      setSettings(saved.data);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const store = overview?.storeName || invoices[0]?.storeName || "SatsLoom";
  const recent = invoices.slice(0, 5);
  const priceUnit = settings.currency === "USD" ? "US dollars" : settings.currency === "NGN" ? "naira" : "sats";

  return (
    <div className="mc-page">
      <header className="mc-top">
        <a className="lp-mark" href="#/">SATS<b>LOOM</b></a>
        <strong className="mc-store">{store}</strong>
        <ThemeToggle theme={theme} onToggle={toggle} />
      </header>
      <nav className="mc-nav" aria-label="Merchant">
        {NAV.map((item) => (
          <a key={item.id} href={item.href} aria-current={section === item.id ? "page" : undefined}>{item.label}</a>
        ))}
      </nav>
      {settings.sandbox && <p className="mc-banner">Test mode. No bitcoin moves.</p>}

      {error && section !== "links" && section !== "payouts" && section !== "developer" && <p className="mc-error" role="alert">{error}</p>}
      {notice && <p className="mc-notice" role="status">{notice}</p>}

      {section === "dashboard" && (
        <main className="mc-narrow">
          <section className="mc-stats" aria-label="Store totals">
            <article>
              <span>Balance</span>
              {vault?.spendableSats != null ? (
                <>
                  <strong>{formatSats(vault.spendableSats)}</strong>
                  <small>sats in your vault</small>
                </>
              ) : (
                <a className="mc-vault-empty" href="#settings">Connect your vault in Settings</a>
              )}
            </article>
            <article>
              <span>Paid</span>
              <strong>{formatSats(overview?.revenueSats ?? overview?.settledSats)}</strong>
              <small>{overview?.settledCount ?? 0} invoices</small>
            </article>
            <article>
              <span>Waiting</span>
              <strong>{formatSats(overview?.pendingSats)}</strong>
              <small>{overview?.pendingCount ?? 0} open</small>
            </article>
          </section>
          <section className="mc-panel">
            <div className="mc-panel-head">
              <h2>Recent invoices</h2>
              <span className="mc-links"><a href="#pos">Point of sale</a><a href="#invoices">View all</a></span>
            </div>
            <InvoiceTable rows={recent} onOpen={openDetail} empty="No invoices yet." />
          </section>
        </main>
      )}

      {section === "invoices" && (
        <main className="mc-narrow">
          {!detail && (
            <section className="mc-panel">
              <div className="mc-panel-head">
                <h2>Invoices</h2>
                <button type="button" className="mc-primary" onClick={() => { setCreating((open) => !open); setIssuedLink(""); }}>New invoice</button>
              </div>
              {creating && (
                <form className="mc-form" onSubmit={createInvoice}>
                  <label>Amount ({priceUnit})<input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode={settings.currency === "sats" ? "numeric" : "decimal"} required /></label>
                  <label>Description<input value={description} onChange={(event) => setDescription(event.target.value)} required /></label>
                  <label>Order ID<input value={orderId} onChange={(event) => setOrderId(event.target.value)} /></label>
                  <label>Buyer email<input value={buyerEmail} onChange={(event) => setBuyerEmail(event.target.value)} type="email" /></label>
                  <label>Return URL<input value={redirectUrl} onChange={(event) => setRedirectUrl(event.target.value)} placeholder="https://" /></label>
                  <button type="submit" className="mc-primary" disabled={busy}>{busy ? "Creating…" : "Create"}</button>
                </form>
              )}
              {issuedLink && (
                <div className="mc-issued">
                  <p>Checkout link</p>
                  <code>{issuedLink}</code>
                  <button type="button" onClick={() => navigator.clipboard.writeText(issuedLink)}>Copy</button>
                  <canvas id="issue-qr" aria-label="Checkout QR" />
                </div>
              )}
              <div className="mc-filters">
                <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search" aria-label="Search invoices" />
                <select value={status} onChange={(event) => setStatus(event.target.value)} aria-label="Filter by status">
                  {FILTERS.map((item) => <option key={item.label} value={item.value}>{item.label}</option>)}
                </select>
              </div>
              <InvoiceTable rows={invoices} onOpen={openDetail} empty="No invoices match." />
            </section>
          )}
          {detail && (
            <section className="mc-panel">
              <button type="button" className="mc-text" onClick={() => setDetail(null)}>All invoices</button>
              <h2>{detail.orderId ? `Order ${detail.orderId}` : "Invoice"}</h2>
              <p className="mc-lead">{detail.memo || "Payment"} · {amountLabel(detail)}</p>
              <p><span className={`pay-label pay-${detail.merchantStatus.toLowerCase()}`}>{paymentLabel(detail.merchantStatus)}</span></p>
              {detail.merchantStatus === "Settled" && detail.settlement?.routeId === "tachi-pay-instant" && detail.settlement.simulation === false && (
                <button type="button" className="mc-primary" disabled={busy} onClick={refund}>Refund</button>
              )}
              {detail.settlement?.routeId === "tachi-pay-vault" && detail.settlement.simulation === false && detail.merchantStatus === "Settled" && (
                <p className="mc-muted">Refund this from your wallet. It stays Paid here.</p>
              )}
              <details className="mc-details">
                <summary>Payment details</summary>
                <ul>
                  {(detail.payments ?? []).length === 0 && <li>No payment yet.</li>}
                  {(detail.payments ?? []).map((payment) => (
                    <li key={payment.id}>
                      {formatSats(payment.amountSats)} sats · {payment.status}
                      {payment.explorerUrl && <> · <a href={payment.explorerUrl} target="_blank" rel="noreferrer">Tachi</a></>}
                      {payment.bitcoinExplorerUrl && <> · <a href={payment.bitcoinExplorerUrl} target="_blank" rel="noreferrer">Bitcoin</a></>}
                    </li>
                  ))}
                  {detail.settlement?.txid && <li>Reference {detail.settlement.txid}</li>}
                  {(detail.events ?? []).map((event) => (
                    <li key={event.id}>{when(event.at)} · {event.type.replaceAll(".", " ")}</li>
                  ))}
                </ul>
              </details>
            </section>
          )}
        </main>
      )}

      {section === "settings" && (
        <main className="mc-narrow">
          <section className="mc-panel">
            <h2>Settings</h2>
            <p className="mc-lead">{store}</p>
            <label>Prices in
              <select value={settings.currency || "sats"} onChange={(event) => saveSettings({ ...settings, currency: event.target.value as StoreSettings["currency"] })}>
                <option value="NGN">Nigerian naira</option>
                <option value="USD">US dollars</option>
                <option value="sats">Sats</option>
              </select>
            </label>
            <label className="mc-check">
              <input type="checkbox" checked={settings.sandbox === true} onChange={(event) => saveSettings({ ...settings, sandbox: event.target.checked })} />
              Test mode
            </label>
            <p className="mc-muted">Test payments are practice. No bitcoin moves. The store name is set on the API.</p>
            <h3>Vault</h3>
            {vault?.vaultAddress ? (
              <p className="mc-muted"><code>{vault.vaultAddress}</code></p>
            ) : (
              <p className="mc-muted">No vault yet. Create one to show a balance and accept wallet payments.</p>
            )}
            <button type="button" className="mc-primary" disabled={busy} onClick={() => {
              setBusy(true);
              setError("");
              apiFetch("/api/tachi/merchant-vault", { method: "POST", headers: operatorHeaders(), body: "{}" })
                .then(() => load())
                .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
                .finally(() => setBusy(false));
            }}>Create vault</button>
            <label>Operator token
              <input type="password" value={tokenDraft} autoComplete="off" onChange={(event) => setTokenDraft(event.target.value)} />
            </label>
            <button type="button" className="mc-primary" onClick={() => { setOperatorToken(tokenDraft.trim()); load().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause))); }}>Save</button>
            <p className="mc-links"><a href="#developer">API keys and webhooks</a><a href="#pos">Point of sale</a></p>
          </section>
        </main>
      )}

      {section === "links" && <PaymentLinksScreen currency={settings.currency || "sats"} />}
      {section === "payouts" && <PayoutsScreen />}
      {section === "developer" && <DeveloperScreen />}
    </div>
  );
}

function InvoiceTable({ rows, onOpen, empty }: { rows: InvoiceRow[]; onOpen: (id: string) => void; empty: string }) {
  if (rows.length === 0) return <p className="mc-muted">{empty}</p>;
  return (
    <table className="mc-table">
      <thead>
        <tr><th>Order</th><th>Description</th><th>Amount</th><th>Status</th></tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id} tabIndex={0} onClick={() => { window.location.hash = "invoices"; onOpen(row.id); }} onKeyDown={(event) => {
            if (event.key === "Enter") onOpen(row.id);
          }}>
            <td>{row.orderId || "—"}</td>
            <td>{row.memo || "—"}</td>
            <td>{amountLabel(row)}</td>
            <td>{paymentLabel(row.merchantStatus)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
