import React, { useEffect, useRef, useState } from "react";
import { apiBase, apiFetch, isHeaderSafeCredential, authHeaders, operatorToken, setOperatorToken, validateOperatorToken } from "../lib/api";
import { formatFiat, formatSats, paymentLabel } from "../lib/payment-label";
import { exceptionPaymentLabel, merchantExceptionNotices } from "../lib/payment-exception";
import { friendlyActionError, friendlyOperatorTokenError } from "../lib/action-error";
import { PAY_INSTANT_MERCHANT_NOTE, VAULT_WORDS_WARNING, dashboardVaultCopy } from "../lib/custody-copy";
import { hasLocalKey, loadLocalKey, sessionMnemonicFor } from "../lib/merchant-key-store";
import { LIVE_MODE_BANNER, TEST_MODE_BANNER, TEST_MODE_SETTING_HELP } from "../lib/mode-copy";
import { payInstantPoolView, type PayInstantPool } from "../lib/pay-instant-pool";
import type { ConsoleSection } from "../lib/routes";
import { isDemoApi, signOut, useAuth } from "../lib/auth";
import { AccountSettings, SignInGate } from "./AuthScreens";
import { Logo } from "./Logo";
import { QrCard } from "./QrCard";
import { EmptyNote, WeaveMeter } from "./motifs";
import { DeveloperScreen, ItemsScreen, PaymentLinksScreen, PayoutsScreen } from "./store-screens";
import { VaultSettings } from "./VaultSettings";
import { OperatorAllowances, type PayInstantAllowance } from "./OperatorAllowances";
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
  amountReceivedSats?: string;
  amountRemainingSats?: string;
  excessSats?: string;
  paymentExceptions?: string[];
  settlement?: { txid?: string; explorerUrl?: string; bitcoinExplorerUrl?: string; routeId?: string; simulation?: boolean; late?: boolean; excessSats?: string } | null;
  events?: Array<{ id: string; type: string; at: string; simulation: boolean }>;
  payments?: Array<{
    id: string; rail: string; status: string; amountSats: string;
    amountReceivedSats?: string; amountRemainingSats?: string; excessSats?: string;
    exceptions?: string[]; late?: boolean;
    deposits?: Array<{ txid: string; amountSats: string; bitcoinExplorerUrl?: string; registration?: { vtxoId: string; explorerUrl: string } | null; registrationError?: string }>;
    unmatchedDeposits?: Array<{ txid: string; amountSats?: string; bitcoinExplorerUrl?: string }>;
    txid?: string; explorerUrl?: string; bitcoinExplorerUrl?: string; error?: string | null;
  }>;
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
  payInstantPool?: PayInstantPool;
  payInstantDemo?: PayInstantAllowance;
};

type StoreSettings = { currency?: "sats" | "USD" | "NGN"; sandbox?: boolean };

type DepositRegistration = {
  paymentId: string;
  invoiceId: string;
  amountSats: string;
  vaultAddress: string;
  deposit?: { txid: string; bitcoinExplorerUrl?: string } | null;
  error?: string | null;
  createdAt: string;
};

const NAV: Array<{ href: string; id: ConsoleSection; label: string }> = [
  { href: "#dashboard", id: "dashboard", label: "Dashboard" },
  { href: "#invoices", id: "invoices", label: "Invoices" },
  { href: "#items", id: "items", label: "Items" },
  { href: "#links", id: "links", label: "Payment links" },
  { href: "#payouts", id: "payouts", label: "Payouts" },
  { href: "#settings", id: "settings", label: "Settings" },
  { href: "#developer", id: "developer", label: "API keys" },
];

/* Mobile bottom tab bar (Option B, 10 Dec 2026): five items, Point of sale as
   the raised central action. Payment links and API keys are not tabs — they
   live under Settings / More on mobile (and stay on the desktop rail). */
const TABS: Array<{ href: string; id: string; label: string; fab?: boolean; icon: React.ReactNode }> = [
  {
    href: "#dashboard", id: "dashboard", label: "Dashboard",
    icon: (<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="13.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="3.5" y="13.5" width="7" height="7" rx="1.5" /><rect x="13.5" y="13.5" width="7" height="7" rx="1.5" /></svg>),
  },
  {
    href: "#invoices", id: "invoices", label: "Invoices",
    icon: (<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M6 3.5h9L19 7.5v13a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 20.5v-15A1.5 1.5 0 0 1 6.5 4Z" /><path d="M14.5 3.5v4.5H19" /><path d="M9 12h6M9 16h4" /></svg>),
  },
  {
    href: "#pos", id: "pos", label: "Point of sale", fab: true,
    icon: (<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>),
  },
  {
    href: "#payouts", id: "payouts", label: "Payouts",
    icon: (<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h11A2.5 2.5 0 0 1 19 7.5v9a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 3 16.5Z" /><path d="M16 12h.01M3 9.5h16" /></svg>),
  },
  {
    href: "#settings", id: "settings", label: "Settings",
    icon: (<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3.2" /><path d="M12 2.8v2.6M12 18.6v2.6M2.8 12h2.6M18.6 12h2.6M5.5 5.5l1.8 1.8M16.7 16.7l1.8 1.8M18.5 5.5l-1.8 1.8M7.3 16.7l-1.8 1.8" /></svg>),
  },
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
  { value: "Invalid", label: "Could not complete" },
  { value: "partial", label: "Partially paid" },
  { value: "overpaid", label: "Overpaid" },
  { value: "late", label: "Paid late" },
];

function when(iso?: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export function MerchantConsole({ section }: { section: ConsoleSection }) {
  const { theme, toggle } = useTheme();
  const auth = useAuth();
  const [demo, setDemo] = useState<boolean | null>(null);
  const [operatorTick, setOperatorTick] = useState(0);
  useEffect(() => { void isDemoApi().then(setDemo); }, []);
  const hasAccess = auth.status === "signed-in" || Boolean(operatorToken()) || demo === true;
  const gateChecking = auth.status === "checking" || (auth.status === "signed-out" && !operatorToken() && demo === null);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [invoices, setInvoices] = useState<InvoiceRow[]>([]);
  const [vault, setVault] = useState<{ vaultAddress?: string | null; derivedVaultAddress?: string | null; keyAddress?: string; xOnlyKey?: string; custody?: string; custodyLabel?: string; spendableSats?: string | null } | null>(null);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [detail, setDetail] = useState<InvoiceRow | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [refundError, setRefundError] = useState("");
  const [refundWords, setRefundWords] = useState("");
  const [refundPassphrase, setRefundPassphrase] = useState("");
  const [refundDestination, setRefundDestination] = useState("");
  const [registrations, setRegistrations] = useState<DepositRegistration[]>([]);
  const [regWords, setRegWords] = useState("");
  const [regPassphrase, setRegPassphrase] = useState("");
  const [regError, setRegError] = useState("");
  const [regBusyId, setRegBusyId] = useState("");
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState("");
  const [orderId, setOrderId] = useState("");
  const [buyerEmail, setBuyerEmail] = useState("");
  const [redirectUrl, setRedirectUrl] = useState("");
  const [issuedLink, setIssuedLink] = useState("");
  const [copiedRef, setCopiedRef] = useState(false);
  const [tokenDraft, setTokenDraft] = useState(operatorToken());
  const [tokenMsg, setTokenMsg] = useState<{ kind: "error" | "notice"; text: string } | null>(null);
  const [tokenSaving, setTokenSaving] = useState(false);
  const [settings, setSettings] = useState<StoreSettings>({ currency: "sats", sandbox: false });
  const [settingsKnown, setSettingsKnown] = useState(false);
  const seen = useRef<Map<string, string> | null>(null);
  const [fresh, setFresh] = useState<string[]>([]);

  const load = async (search = query, filter = status) => {
    const headers = authHeaders();
    const apiStatus = filter === "waiting" ? "" : filter;
    const [overviewBody, listBody] = await Promise.all([
      apiFetch<Overview>("/api/overview", { headers }),
      apiFetch<{ invoices: InvoiceRow[] }>(`/api/invoices?limit=50${apiStatus ? `&status=${encodeURIComponent(apiStatus)}` : ""}${search ? `&q=${encodeURIComponent(search)}` : ""}`, { headers }),
    ]);
    setOverview(overviewBody.data);
    const rows = listBody.data.invoices ?? [];
    setInvoices(filter === "waiting" ? rows.filter((row) => row.merchantStatus === "New" || row.merchantStatus === "Processing") : rows);
    try {
      setVault((await apiFetch("/api/tachi/merchant-vault", { headers })).data);
    } catch {
      setVault(null);
    }
    try {
      const regs = await apiFetch<{ registrations: DepositRegistration[] }>("/api/merchant/deposit-registrations", { headers });
      setRegistrations(regs.data.registrations ?? []);
    } catch {
      setRegistrations([]);
    }
    try {
      setSettings((await apiFetch<StoreSettings>("/api/store/settings", { headers })).data);
      setSettingsKnown(true);
    } catch {
      // Settings stay at the last values. The store still lists invoices.
    }
  };

  useEffect(() => {
    const nextFresh: string[] = [];
    if (seen.current) {
      for (const row of invoices) {
        const prev = seen.current.get(row.id);
        if (prev && prev !== "Settled" && row.merchantStatus === "Settled") nextFresh.push(row.id);
        if (!prev && row.merchantStatus === "Settled") nextFresh.push(row.id);
      }
    }
    const map = new Map<string, string>();
    for (const row of invoices) map.set(row.id, row.merchantStatus);
    seen.current = map;
    if (nextFresh.length === 0) return;
    setFresh(nextFresh);
    const id = window.setTimeout(() => setFresh([]), 700);
    return () => window.clearTimeout(id);
  }, [invoices]);

  useEffect(() => {
    if (!hasAccess) return;
    const search = section === "invoices" ? query : "";
    const filter = section === "invoices" ? status : "";
    const handle = window.setTimeout(() => {
      load(search, filter).catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
    }, 150);
    return () => window.clearTimeout(handle);
  }, [section, status, query, hasAccess, operatorTick, auth.status]);

  const openDetail = async (id: string) => {
    setError("");
    try {
      setDetail((await apiFetch<InvoiceRow>(`/api/invoices/${id}`, { headers: authHeaders() })).data);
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
        headers: { ...authHeaders(), "idempotency-key": `invoice:${crypto.randomUUID()}` },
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

  const [exporting, setExporting] = useState(false);
  const exportCsv = async () => {
    setExporting(true);
    setError("");
    try {
      const params = new URLSearchParams();
      if (status && status !== "waiting") params.set("status", status);
      if (query.trim()) params.set("q", query.trim());
      const suffix = params.toString() ? `?${params.toString()}` : "";
      const response = await fetch(`${apiBase()}/api/invoices/export.csv${suffix}`, {
        headers: authHeaders(),
      });
      if (!response.ok) {
        let message = `Export failed (${response.status})`;
        try {
          const body = await response.json();
          message = body?.error ?? body?.data?.error ?? message;
        } catch { /* keep the status message */ }
        throw new Error(message);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "satsloom-invoices.csv";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setNotice("Invoices exported as CSV.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setExporting(false);
    }
  };

  const resolveMnemonic = async (words: string, passphrase: string): Promise<string> => {
    const xOnlyKey = vault?.xOnlyKey ?? "";
    let mnemonic = xOnlyKey ? sessionMnemonicFor(xOnlyKey) : null;
    if (!mnemonic && words.trim()) mnemonic = words.trim();
    if (!mnemonic && passphrase && xOnlyKey && hasLocalKey(xOnlyKey)) {
      mnemonic = await loadLocalKey(xOnlyKey, passphrase);
    }
    if (!mnemonic) throw new Error("Enter your vault words, or the passphrase for the copy saved in this browser.");
    return mnemonic;
  };

  const signRegistration = async (row: DepositRegistration) => {
    setRegBusyId(row.paymentId);
    setRegError("");
    try {
      const preparedBody = await apiFetch<any>(`/api/merchant/deposit-registrations/${row.paymentId}/prepare`, {
        method: "POST",
        headers: authHeaders(),
        body: "{}",
      });
      if (preparedBody.data.alreadyRegistered) {
        setNotice("Deposit registered — invoice paid.");
        await load();
        return;
      }
      const mnemonic = await resolveMnemonic(regWords, regPassphrase);
      const { signDepositRegistration } = await import("../lib/merchant-signer");
      const signedTxHex = await signDepositRegistration(mnemonic, preparedBody.data.prepared);
      await apiFetch(`/api/merchant/deposit-registrations/${row.paymentId}/submit`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ signedTxHex, prepared: preparedBody.data.prepared }),
      });
      setRegWords("");
      setNotice("Deposit registered — invoice paid.");
      await load();
    } catch (cause) {
      setRegError(cause instanceof Error ? cause.message : String(cause));
      await load().catch(() => {});
    } finally {
      setRegBusyId("");
    }
  };

  const refund = async () => {
    if (!detail) return;
    setBusy(true);
    setRefundError("");
    try {
      const body = await apiFetch<any>(`/api/invoices/${detail.id}/refund`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          reason: "Merchant refund",
          ...(refundDestination.trim() ? { destinationXOnly: refundDestination.trim() } : {}),
        }),
      });
      if (body.data.status === "awaiting-signature" && body.data.prepared) {
        const mnemonic = await resolveMnemonic(refundWords, refundPassphrase);
        const { signPreparedTransfer } = await import("../lib/merchant-signer");
        const signedTxHex = await signPreparedTransfer(mnemonic, body.data.prepared);
        await apiFetch(`/api/invoices/${detail.id}/refund/submit`, {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ signedTxHex }),
        });
        setRefundWords("");
      }
      setNotice("Refunded.");
      await openDetail(detail.id);
      await load();
    } catch (cause) {
      setRefundError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const retryVaultPayment = async (paymentId: string) => {
    if (!detail) return;
    setBusy(true);
    setError("");
    try {
      await apiFetch(`/api/tachi/invoices/${detail.id}/pay-vault/${paymentId}/retry`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({}),
      });
      setNotice("Watcher restarted — it keeps every deposit already claimed to this invoice.");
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
        headers: authHeaders(),
        body: JSON.stringify({ currency: next.currency, sandbox: next.sandbox }),
      });
      setSettings(saved.data);
      setSettingsKnown(true);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const store = (auth.status === "signed-in" ? auth.store.name : undefined) || overview?.storeName || invoices[0]?.storeName || "SatsLoom";
  const recent = invoices.slice(0, 5);
  const priceUnit = settings.currency === "USD" ? "US dollars" : settings.currency === "NGN" ? "naira" : "sats";

  const paidSats = Number(overview?.revenueSats ?? overview?.settledSats ?? 0);
  const waitingSats = Number(overview?.pendingSats ?? 0);
  const poolView = payInstantPoolView(overview?.payInstantPool);

  return (
    <div className="loom mc-page">
      <a className="skip" href="#console-main">Skip to content</a>
      <aside className="loom-rail">
        <a className="loom-brand" href="#/">
          <Logo size={32} />
          <span>SatsLoom</span>
        </a>
        <ThemeToggle theme={theme} onToggle={toggle} className="rail-theme-toggle" />
        <nav className="mc-nav" aria-label="Merchant">
          {NAV.map((item) => (
            <a key={item.id} href={item.href} aria-current={section === item.id ? "page" : undefined}>{item.label}</a>
          ))}
        </nav>
        <a className="rail-pos" href="#pos">Point of sale</a>
      </aside>
      <div className="loom-main" id="console-main">
      <header className="mc-top">
        <strong className="mc-store">{store}</strong>
        <span className="mc-top-actions">
          {vault?.custody === "merchant" && (
            <span className="mc-wallet-pill">Vault key connected · signet</span>
          )}
          {auth.status === "signed-in" && (
            <span className="mc-account-chip"><span className="mc-account-email">{auth.account.email}</span>
              <button type="button" className="mc-text" onClick={() => { void signOut().then(() => { window.location.hash = "signin"; }); }}>Sign out</button>
            </span>
          )}
          <ThemeToggle theme={theme} onToggle={toggle} className="mc-top-toggle" />
        </span>
      </header>
      {settingsKnown && (settings.sandbox
        ? <p className="mc-banner">{TEST_MODE_BANNER}</p>
        : <p className="mc-banner mc-banner-live">{LIVE_MODE_BANNER}</p>)}

      {gateChecking && <main className="mc-narrow"><p className="mc-muted" role="status">Checking your session…</p></main>}
      {!gateChecking && !hasAccess && (
        <main className="mc-narrow">
          <SignInGate onOperatorSaved={() => setOperatorTick((n) => n + 1)} />
        </main>
      )}
      {hasAccess && error && section !== "links" && section !== "items" && section !== "payouts" && section !== "developer" && <p className="mc-error" role="alert">{error}</p>}
      {notice && <p className="mc-notice" role="status">{notice}</p>}

      {hasAccess && section === "dashboard" && (
        <main className="mc-narrow">
          <section className="stat-band" aria-label="Store totals">
            <div className="stat-lead">
              {vault?.spendableSats != null ? (
                <>
                  <span>Balance</span>
                  <strong>{formatSats(vault.spendableSats)}</strong>
                  <small>sats you can send</small>
                  {vault?.custodyLabel && <span className={vault.custody === "merchant" ? "mc-pill mc-pill-hold" : "mc-pill mc-pill-demo"}>{vault.custodyLabel}</span>}
                </>
              ) : (
                <>
                  <span>Paid</span>
                  <strong>{formatSats(overview?.revenueSats ?? overview?.settledSats)}</strong>
                  <small>sats settled</small>
                  <a className="mc-vault-empty" href="#start">Connect vault key</a>
                </>
              )}
            </div>
            <div className="stat-side">
              {vault?.spendableSats != null && (
                <p><span>Paid</span><strong>{formatSats(overview?.revenueSats ?? overview?.settledSats)}</strong></p>
              )}
              <p><span>Waiting</span><strong>{formatSats(overview?.pendingSats)}</strong></p>
              <WeaveMeter paid={Number.isFinite(paidSats) ? paidSats : 0} waiting={Number.isFinite(waitingSats) ? waitingSats : 0} />
              <small>{overview?.settledCount ?? 0} settled · {overview?.pendingCount ?? 0} open</small>
            </div>
          </section>
          {poolView && (
            <section
              className={poolView.state === "ok" ? "mc-pool-card" : "mc-pool-card mc-pool-low"}
              aria-label="Demo pay-instant pool"
              role={poolView.state === "ok" ? undefined : "alert"}
            >
              <h2>{poolView.headline}</h2>
              <p>{poolView.detail}</p>
            </section>
          )}
          {overview?.payInstantDemo?.capped && (
            <section className="mc-pool-card" aria-label="Your instant allowance">
              <h2>Instant allowance — {formatSats(overview.payInstantDemo.storeRemainingSats ?? "0")} sats left</h2>
              <p>
                Customers can pay instantly from the demo pool up to{" "}
                {formatSats(overview.payInstantDemo.perInvoiceCapSats ?? "0")} sats per invoice.
                This store has used {formatSats(overview.payInstantDemo.storeUsedSats)} of{" "}
                {formatSats(overview.payInstantDemo.storeAllowanceSats ?? "0")} sats
                {overview.payInstantDemo.approved
                  ? " under its operator-approved allowance."
                  : " under the shared demo allowance. The operator can approve a larger allowance for trusted stores."}
              </p>
            </section>
          )}
          {registrations.length > 0 && (
            <section className="mc-pool-card mc-pool-low" aria-label="Deposits waiting for your signature" role="alert">
              <h2>Deposit waiting for your signature</h2>
              <p>
                A customer paid on-chain to your vault and the deposit confirmed. Register it by
                signing with your SatsLoom vault words — the invoice shows Paid once you sign.
                Your words stay on this device and are never sent.
              </p>
              {registrations.map((row) => (
                <div key={row.paymentId}>
                  <p>
                    <strong>{formatSats(row.amountSats)} sats</strong>
                    {row.deposit?.bitcoinExplorerUrl && (
                      <> · <a href={row.deposit.bitcoinExplorerUrl} target="_blank" rel="noreferrer">deposit on Bitcoin explorer ↗</a></>
                    )}
                  </p>
                  {row.error && <p className="mc-error" role="alert">{row.error}</p>}
                  <button type="button" className="mc-primary" disabled={regBusyId === row.paymentId} onClick={() => signRegistration(row)}>
                    {regBusyId === row.paymentId ? "Registering…" : "Sign and register deposit"}
                  </button>
                </div>
              ))}
              {vault?.xOnlyKey && !sessionMnemonicFor(vault.xOnlyKey) && (
                <form className="mc-form" onSubmit={(event) => event.preventDefault()}>
                  <label>Vault words
                    <input value={regWords} onChange={(event) => setRegWords(event.target.value)} autoComplete="off" spellCheck={false} placeholder="Words, if needed" />
                  </label>
                  <p className="mc-muted">{VAULT_WORDS_WARNING}</p>
                  {hasLocalKey(vault.xOnlyKey) && (
                    <label>Passphrase for the saved copy
                      <input type="password" value={regPassphrase} onChange={(event) => setRegPassphrase(event.target.value)} autoComplete="current-password" />
                    </label>
                  )}
                </form>
              )}
              {regError && <p className="mc-error" role="alert">{regError}</p>}
            </section>
          )}
          <p className="mc-muted">{PAY_INSTANT_MERCHANT_NOTE}</p>
          {(vault?.xOnlyKey || vault?.vaultAddress) && (
            <section className="mc-vault-card" aria-label="Your Tachi vault">
              <h2>Your Tachi vault</h2>
              {vault?.spendableSats != null && (
                <p className="mc-vault-balance">
                  {formatSats(vault.spendableSats)} <small>sats · signet</small>
                </p>
              )}
              <p>{dashboardVaultCopy(vault?.custody)}</p>
              {vault?.xOnlyKey && (
                <div className="mc-vault-row">
                  <span>vault key</span>
                  <b>
                    x-only · {vault.xOnlyKey.slice(0, 6)}…{vault.xOnlyKey.slice(-4)}
                  </b>
                </div>
              )}
              {(vault?.vaultAddress || vault?.derivedVaultAddress) && (
                <div className="mc-vault-row">
                  <span>{vault?.custody === "merchant" ? "deposit address" : "vault address"}</span>
                  <b>
                    {(vault.vaultAddress || vault.derivedVaultAddress)!.slice(0, 10)}…{(vault.vaultAddress || vault.derivedVaultAddress)!.slice(-6)}
                  </b>
                </div>
              )}
              {vault?.custodyLabel && (
                <div className="mc-vault-row">
                  <span>custody</span>
                  <b>{vault.custodyLabel}</b>
                </div>
              )}
            </section>
          )}
          <section className="mc-panel">
            <div className="mc-panel-head">
              <h2>Recent invoices</h2>
              <span className="mc-links"><a href="#pos">Point of sale</a><a href="#invoices">View all</a></span>
            </div>
            <InvoiceTable rows={recent} onOpen={openDetail} empty="Nothing here yet — create your first invoice." fresh={fresh} />
          </section>
        </main>
      )}

      {hasAccess && section === "invoices" && (
        <main className="mc-narrow">
          {!detail && (
            <section className="mc-panel">
              <div className="mc-panel-head">
                <h2>Invoices</h2>
                <span className="mc-links">
                  <button type="button" className="mc-secondary" disabled={exporting} onClick={exportCsv}>{exporting ? "Exporting…" : "Export CSV"}</button>
                  <button type="button" className="mc-primary" onClick={() => { setCreating((open) => !open); setIssuedLink(""); }}>New invoice</button>
                </span>
              </div>
              {creating && (
                <form className="mc-form" onSubmit={createInvoice}>
                  <label>Amount ({priceUnit})<input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode={settings.currency === "sats" ? "numeric" : "decimal"} required /></label>
                  <label>Description<input value={description} onChange={(event) => setDescription(event.target.value)} required /></label>
                  <label>Order ID<input value={orderId} onChange={(event) => setOrderId(event.target.value)} /></label>
                  <label>Buyer email (optional)<input value={buyerEmail} onChange={(event) => setBuyerEmail(event.target.value)} type="email" /><span className="mc-field-hint">Stored on the invoice for your records and CSV export. SatsLoom does not email receipts — the customer receipt is shown on the checkout page after payment.</span></label>
                  <label>Return URL<input value={redirectUrl} onChange={(event) => setRedirectUrl(event.target.value)} placeholder="https://" /></label>
                  <button type="submit" className="mc-primary" disabled={busy}>{busy ? "Creating…" : "Create"}</button>
                </form>
              )}
              {issuedLink && (
                <div className="mc-issued">
                  <p>Checkout link</p>
                  <QrCard
                    payload={issuedLink}
                    label="Checkout QR"
                    canvasId="issue-qr"
                    caption="Customer scans to pay"
                    copyValue={issuedLink}
                    copyDisplay={issuedLink}
                    copyLabel="Copy checkout link"
                  />
                </div>
              )}
              <div className="mc-filters">
                <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search" aria-label="Search invoices" />
                <select value={status} onChange={(event) => setStatus(event.target.value)} aria-label="Filter by status">
                  {FILTERS.map((item) => <option key={item.label} value={item.value}>{item.label}</option>)}
                </select>
              </div>
              <InvoiceTable rows={invoices} onOpen={openDetail} empty="Nothing matches — try a different search." fresh={fresh} />
            </section>
          )}
          {detail && (
            <section className="mc-panel inv-detail">
              <button type="button" className="mc-text inv-back" onClick={() => setDetail(null)}>← All invoices</button>
              <div className="inv-head">
                <h2>{detail.orderId ? `Order ${detail.orderId}` : "Invoice"}</h2>
                <span className={`pay-label pay-${detail.merchantStatus.toLowerCase()}`}>{exceptionPaymentLabel(detail)}</span>
              </div>
              <p className="inv-amount">{amountLabel(detail)}</p>
              {detail.memo && <p className="inv-memo">{detail.memo}</p>}
              {merchantExceptionNotices(detail).map((notice) => (
                <section key={notice.kind} className="inv-exception" role="status" aria-label={notice.heading}>
                  <h3>{notice.heading}</h3>
                  <p>{notice.body}</p>
                </section>
              ))}
              {(detail.events ?? []).length > 0 && (
                <ol className="inv-timeline">
                  {(detail.events ?? []).map((event) => (
                    <li key={event.id}>
                      <span className="inv-dot" aria-hidden="true" />
                      <span className="inv-event">{event.type.replaceAll(/[._]/g, " ")}</span>
                      <time>{when(event.at)}</time>
                    </li>
                  ))}
                </ol>
              )}
              <h3 className="inv-details-title">Payment details</h3>
              <dl className="inv-rows">
                {(detail.payments ?? []).length === 0 && (
                  <div className="inv-row"><dt>Payment</dt><dd>No payment yet.</dd></div>
                )}
                {(detail.payments ?? []).map((payment) => (
                  <div className="inv-row" key={payment.id}>
                    <dt>Received</dt>
                    <dd>
                      {formatSats(payment.amountReceivedSats ?? payment.amountSats)} of {formatSats(payment.amountSats)} sats · {payment.status}
                      {(payment.exceptions ?? []).length > 0 && <> · {payment.exceptions!.join(" · ")}</>}
                      {payment.amountRemainingSats && payment.amountRemainingSats !== "0" && (
                        <> · {formatSats(payment.amountRemainingSats)} sats still owed</>
                      )}
                      {payment.excessSats && payment.excessSats !== "0" && (
                        <> · {formatSats(payment.excessSats)} sats excess</>
                      )}
                      {payment.explorerUrl && <> · <a href={payment.explorerUrl} target="_blank" rel="noreferrer">Tachi explorer ↗</a></>}
                      {payment.bitcoinExplorerUrl && <> · <a href={payment.bitcoinExplorerUrl} target="_blank" rel="noreferrer">Bitcoin explorer ↗</a></>}
                      {(payment.deposits ?? []).map((deposit) => (
                        <span key={deposit.txid} className="inv-deposit">
                          Deposit {formatSats(deposit.amountSats)} sats
                          {deposit.bitcoinExplorerUrl && <> · <a href={deposit.bitcoinExplorerUrl} target="_blank" rel="noreferrer">Bitcoin ↗</a></>}
                          {deposit.registration
                            ? <> · registered</>
                            : <> · not registered yet{deposit.registrationError ? ` — ${deposit.registrationError}` : ""}</>}
                        </span>
                      ))}
                      {(payment.unmatchedDeposits ?? []).map((deposit) => (
                        <span key={deposit.txid} className="inv-deposit">
                          Unmatched deposit {formatSats(deposit.amountSats)} sats in vault (not claimed to this invoice)
                          {deposit.bitcoinExplorerUrl && <> · <a href={deposit.bitcoinExplorerUrl} target="_blank" rel="noreferrer">Bitcoin ↗</a></>}
                        </span>
                      ))}
                      {payment.error && <span className="inv-deposit">{payment.error}</span>}
                      {payment.rail === "tachi-pay-vault" && payment.status === "failed" && (
                        <span className="inv-deposit">
                          <button type="button" className="mc-secondary" disabled={busy} onClick={() => retryVaultPayment(payment.id)}>
                            Retry watcher
                          </button>
                        </span>
                      )}
                    </dd>
                  </div>
                ))}
                {detail.settlement?.txid && (
                  <div className="inv-row">
                    <dt>Reference</dt>
                    <dd className="inv-ref">
                      <code title={detail.settlement.txid}>{detail.settlement.txid}</code>
                      <button
                        type="button"
                        className="inv-copy"
                        onClick={() => {
                          navigator.clipboard.writeText(detail.settlement!.txid!).catch(() => {});
                          setCopiedRef(true);
                          window.setTimeout(() => setCopiedRef(false), 1800);
                        }}
                      >{copiedRef ? "Copied" : "Copy"}</button>
                      {detail.settlement.explorerUrl && (
                        <a href={detail.settlement.explorerUrl} target="_blank" rel="noreferrer">View ↗</a>
                      )}
                    </dd>
                  </div>
                )}
              </dl>
              {detail.merchantStatus === "Settled" && detail.settlement?.simulation === false
                && (detail.settlement.routeId === "tachi-pay-instant" || detail.settlement.routeId === "tachi-pay-vault") && (
                <div className="inv-actions">
                  <h3 className="inv-details-title">Refund</h3>
                  {detail.settlement.routeId === "tachi-pay-instant" ? (
                    <p className="mc-muted">
                      Instant pay came from SatsLoom's demo pool, so a blank destination refunds the
                      pool. Enter the customer's public key to refund them directly instead.
                    </p>
                  ) : (
                    <p className="mc-muted">
                      This customer paid on-chain from their own wallet. Ask them for their Tachi
                      x-only public key and enter it — the refund settles on the Tachi ledger, not
                      back on-chain. Or send it from your own signet wallet outside SatsLoom; then
                      this invoice stays Paid here.
                    </p>
                  )}
                  <form className="mc-form" onSubmit={(event) => { event.preventDefault(); void refund(); }}>
                    <label>Customer public key{detail.settlement.routeId === "tachi-pay-instant" ? " (optional)" : ""}
                      <input value={refundDestination} onChange={(event) => setRefundDestination(event.target.value)} autoComplete="off" spellCheck={false} placeholder="64 hex characters" />
                    </label>
                    {vault?.custody === "merchant" && vault.xOnlyKey && !sessionMnemonicFor(vault.xOnlyKey) && (
                      <>
                        <label>Vault words
                          <input value={refundWords} onChange={(event) => setRefundWords(event.target.value)} autoComplete="off" spellCheck={false} placeholder="Words, if needed" />
                        </label>
                        <p className="mc-muted">{VAULT_WORDS_WARNING}</p>
                        {hasLocalKey(vault.xOnlyKey) && (
                          <label>Passphrase for the saved copy
                            <input type="password" value={refundPassphrase} onChange={(event) => setRefundPassphrase(event.target.value)} autoComplete="current-password" />
                          </label>
                        )}
                      </>
                    )}
                    {vault?.custody === "merchant" && (
                      <p className="mc-muted">You sign this refund on your device. Nothing is broadcast until you tap Refund and sign.</p>
                    )}
                    <button type="submit" className="mc-primary" disabled={busy}>{busy ? "Refunding…" : "Refund"}</button>
                  </form>
                  {refundError && <p className="mc-error" role="alert">{refundError}</p>}
                </div>
              )}
            </section>
          )}
        </main>
      )}

      {hasAccess && section === "settings" && (
        <main className="mc-narrow">
          <section className="mc-panel mc-settings">
            <div className="mc-settings-head">
              <h2>Settings</h2>
              <p className="mc-lead">{store}</p>
            </div>
            <label>Prices in
              <select value={settings.currency || "sats"} onChange={(event) => saveSettings({ ...settings, currency: event.target.value as StoreSettings["currency"] })}>
                <option value="NGN">Nigerian naira</option>
                <option value="USD">US dollars</option>
                <option value="sats">Sats</option>
              </select>
            </label>
            <div className="mc-check-group">
              <label className="mc-check">
                <input type="checkbox" checked={settings.sandbox === true} onChange={(event) => saveSettings({ ...settings, sandbox: event.target.checked })} />
                <span>Test mode</span>
              </label>
              <p className="mc-muted">{TEST_MODE_SETTING_HELP}</p>
            </div>
            <VaultSettings
              vault={vault}
              busy={busy}
              onBusy={setBusy}
              onError={setError}
              onConnected={() => { load().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause))); }}
            />
            {auth.status === "signed-in" && <AccountSettings account={auth.account} store={auth.store} />}
            {(
            <div className="mc-field-group">
              <label>Operator token (legacy demo store admin and instant allowances)
                <input type="password" value={tokenDraft} autoComplete="off" onChange={(event) => setTokenDraft(event.target.value)} />
              </label>
              {tokenMsg && <p className={tokenMsg.kind === "error" ? "mc-error" : "mc-notice"} role={tokenMsg.kind === "error" ? "alert" : "status"}>{tokenMsg.text}</p>}
              <button type="button" className="mc-primary" disabled={tokenSaving} onClick={() => {
                const token = tokenDraft.trim();
                if (token && !isHeaderSafeCredential(token)) {
                  setTokenMsg({ kind: "error", text: "That does not look like an operator token. Paste only the token itself, not a snippet or formatted text." });
                  return;
                }
                if (!token) {
                  setError("");
                  setOperatorToken("");
                  setOperatorTick((n) => n + 1);
                  setTokenMsg({ kind: "notice", text: "Operator token cleared." });
                  return;
                }
                // Validate before saving: green only when the API
                // accepts the token, so a bad paste is named here
                // instead of surfacing as a sign-in error below.
                setTokenSaving(true);
                setTokenMsg(null);
                validateOperatorToken(token).then(() => {
                  setError("");
                  setOperatorToken(token);
                  setOperatorTick((n) => n + 1);
                  setTokenMsg({ kind: "notice", text: "Operator token accepted and saved for this tab. Instant allowances are below." });
                  load().catch((cause) => setTokenMsg({ kind: "error", text: `Token accepted, but the store did not reload: ${friendlyActionError(cause)}` }));
                }).catch((cause) => {
                  setTokenMsg({ kind: "error", text: friendlyOperatorTokenError(cause) });
                }).finally(() => setTokenSaving(false));
              }}>{tokenSaving ? "Checking token…" : "Save"}</button>
            </div>
            )}
            <OperatorAllowances key={operatorTick} />
            <section className="mc-more" aria-label="More">
              <h3>More</h3>
              <ul className="mc-more-list">
                <li><a href="#items">Items <span className="mc-more-chev" aria-hidden="true">›</span></a></li>
                <li><a href="#links">Payment links <span className="mc-more-chev" aria-hidden="true">›</span></a></li>
                <li><a href="#developer">API keys and webhooks <span className="mc-more-chev" aria-hidden="true">›</span></a></li>
                <li><a href="#pos">Point of sale <span className="mc-more-chev" aria-hidden="true">›</span></a></li>
              </ul>
              <p className="mc-muted">Items, payment links and API keys live here on mobile — they are on the side rail on desktop.</p>
            </section>
          </section>
        </main>
      )}

      {hasAccess && section === "items" && <ItemsScreen currency={settings.currency || "sats"} />}
      {hasAccess && section === "links" && <PaymentLinksScreen currency={settings.currency || "sats"} />}
      {hasAccess && section === "payouts" && <PayoutsScreen />}
      {hasAccess && section === "developer" && <DeveloperScreen />}
      </div>
      <nav className="mc-tabbar" aria-label="Merchant">
        {TABS.map((tab) => {
          const active = section === tab.id || (tab.id === "settings" && (section === "items" || section === "links" || section === "developer"));
          return (
            <a key={tab.id} href={tab.href} className={tab.fab ? "mc-tab mc-tab-fab" : "mc-tab"} aria-current={active ? "page" : undefined} aria-label={tab.label}>
              {tab.icon}
              <span>{tab.label}</span>
            </a>
          );
        })}
      </nav>
    </div>
  );
}

function InvoiceTable({ rows, onOpen, empty, fresh = [] }: { rows: InvoiceRow[]; onOpen: (id: string) => void; empty: string; fresh?: string[] }) {
  if (rows.length === 0) return <EmptyNote>{empty}</EmptyNote>;
  return (
    <table className="mc-table">
      <thead>
        <tr><th>Order</th><th>Description</th><th>Amount</th><th>Status</th></tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr
            key={row.id}
            className={fresh.includes(row.id) ? "is-weaving" : undefined}
            tabIndex={0}
            onClick={() => { window.location.hash = "invoices"; onOpen(row.id); }}
            onKeyDown={(event) => {
              if (event.key === "Enter") onOpen(row.id);
            }}
          >
            <td>{row.orderId || "—"}</td>
            <td>{row.memo || "—"}</td>
            <td className="num">{amountLabel(row)}</td>
            <td><span className={`pay-label pay-${(row.merchantStatus || "new").toLowerCase()}`}>{exceptionPaymentLabel(row)}</span></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
