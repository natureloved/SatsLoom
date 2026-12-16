/**
 * Instant checkout: an invoice paid with an owner-signed Tachi transfer
 * (TxTransfer) from the demo customer vault to the merchant's x-only key.
 * No L1 transaction, no block confirmation on the payment leg — the transfer
 * commits on the Tachi ledger in seconds, and the invoice is marked paid
 * with the transfer hash, the merchant VTXO id, and the Tachi Explorer
 * links as the evidence. There is deliberately no mempool.space link
 * anywhere in this flow: the payment is a Tachi transaction, and the Tachi
 * Explorer is the verification.
 *
 * The payment output goes to the merchant's x-only public key and the
 * change output goes back to the customer vault's own x-only key (the
 * 2026-11-30 fix — never to a vault P2TR address, whose output key nobody
 * holds). Both new VTXOs are owned by keys their holders can spend: the
 * merchant can re-spend their payment with their own signature, and the
 * change becomes the next payment's input, so one top-up funds payments
 * until its balance runs out. The panel shows the customer vault's live
 * spendable balance and disables the pay button when it cannot cover the
 * amount.
 *
 * Creating the payment intent is an operator action (admin token, like the
 * fund flow).
 */
import React, { useEffect, useRef, useState } from "react";

type PayInstantPayment = {
  id: string;
  invoiceId: string;
  amountSats: string;
  vaultAddress: string;
  merchantXOnlyKey: string;
  customerVaultAddress: string;
  status: "paying" | "paid" | "failed";
  stage: string;
  transfer: {
    hash: string;
    explorerUrl: string;
    merchantVtxoId: string;
    changeVtxoId: string | null;
    epoch: number;
    feeSats: string;
  } | null;
  error: string | null;
};

type CustomerVaultState = {
  vaultAddress: string;
  spendable: { spendableSats: string; vtxos: Array<{ id: string; amountSats: string }> } | null;
  topUp: { status: string; stage: string; depositTxid: string | null; error: string | null } | null;
};

type Props = {
  /** Fired once, when a payment settles — the parent shows the toast with the link. */
  onPaid?: (label: string, url: string) => void;
};

export function PayInstantCheckout({ onPaid }: Props) {
  const [amount, setAmount] = useState("5000");
  const [memo, setMemo] = useState("SatsLoom instant invoice");
  const [adminToken, setAdminToken] = useState("");
  const [customerVault, setCustomerVault] = useState<CustomerVaultState | null>(null);
  const [vaultError, setVaultError] = useState("");
  const [payment, setPayment] = useState<PayInstantPayment | null>(null);
  const [invoiceId, setInvoiceId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [topUpBusy, setTopUpBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const notifiedRef = useRef<string | null>(null);

  const loadCustomerVault = async () => {
    try {
      const response = await fetch("/api/tachi/customer-vault");
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error ?? body.data?.error ?? `Customer vault unavailable (${response.status})`);
      setCustomerVault(body.data);
      setVaultError("");
    } catch (cause) {
      setVaultError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  useEffect(() => {
    void loadCustomerVault();
  }, []);

  // Poll the payment while the transfer commits. The transfer settles in
  // seconds, so a short interval is right; the payment record is the source
  // of truth, not this view.
  useEffect(() => {
    if (!payment || !invoiceId || payment.status !== "paying") return;
    const timer = setInterval(async () => {
      try {
        const response = await fetch(`/api/tachi/invoices/${encodeURIComponent(invoiceId)}/pay-instant/${encodeURIComponent(payment.id)}`);
        const body = await response.json().catch(() => ({}));
        if (response.ok && body.data) {
          setPayment(body.data);
          if (body.data.status !== "paying") void loadCustomerVault();
        }
      } catch {
        // Polling is best-effort; a failed poll leaves the last known state.
      }
    }, 3_000);
    return () => clearInterval(timer);
  }, [payment?.id, payment?.status, invoiceId]);

  // Fire the toast once, when a payment settles — with the transfer link.
  useEffect(() => {
    if (payment?.status === "paid" && payment.transfer && notifiedRef.current !== payment.id) {
      notifiedRef.current = payment.id;
      onPaid?.("Invoice paid instantly to the merchant's key — Tachi transfer committed. Verify on the Tachi Explorer:", payment.transfer.explorerUrl);
    }
  }, [payment, onPaid]);

  const startPayment = async () => {
    setError("");
    setBusy(true);
    try {
      const amountSats = Number(amount);
      if (!Number.isSafeInteger(amountSats) || amountSats <= 0) throw new Error("Enter a positive amount in sats.");
      // A demo invoice first: the instant intent attaches to it.
      const invoiceRes = await fetch("/api/invoices", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amountSats, memo: memo.trim() || undefined }),
      });
      const invoiceBody = await invoiceRes.json().catch(() => ({}));
      if (!invoiceRes.ok) throw new Error(invoiceBody.error ?? invoiceBody.data?.error ?? `Invoice creation failed (${invoiceRes.status})`);
      const createdInvoiceId = invoiceBody.data.id as string;
      setInvoiceId(createdInvoiceId);
      const res = await fetch(`/api/tachi/invoices/${encodeURIComponent(createdInvoiceId)}/pay-instant`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(adminToken ? { authorization: `Bearer ${adminToken}` } : {}),
        },
        body: JSON.stringify({}),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? body.data?.error ?? `Instant payment request failed (${res.status})`);
      notifiedRef.current = null;
      setPayment(body.data);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const startTopUp = async () => {
    setError("");
    setTopUpBusy(true);
    try {
      const res = await fetch("/api/tachi/customer-vault/top-up", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(adminToken ? { authorization: `Bearer ${adminToken}` } : {}),
        },
        body: JSON.stringify({}),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? body.data?.error ?? `Top-up request failed (${res.status})`);
      await loadCustomerVault();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setTopUpBusy(false);
    }
  };

  const copy = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      setTimeout(() => setCopied((current) => (current === label ? null : current)), 2000);
    } catch {
      // Clipboard unavailable; the value is still shown in full.
    }
  };

  const paying = payment !== null && payment.status === "paying";
  const spendableSats = customerVault?.spendable ? BigInt(customerVault.spendable.spendableSats) : null;
  const canPay = spendableSats !== null && amount !== "" && spendableSats >= BigInt(Number(amount) || 0);
  const topUpRunning = customerVault?.topUp?.status === "running";

  return (
    <div className="live-panel panel rv d1" style={{ marginTop: 16 }}>
      <div className="live-panel-head">
        <span className="live-tag"><i></i>INSTANT · DEMO POOL</span>
        <span className="live-net">Settles in seconds · no block wait</span>
      </div>

      <div className="live-form">
        <label className="live-field">
          <span>Amount (sats)</span>
          <input
            type="number"
            min="1"
            inputMode="numeric"
            value={amount}
            onChange={(event) => setAmount(event.target.value.replace(/[^0-9]/g, ""))}
            aria-label="Amount in satoshis"
            disabled={paying}
          />
        </label>
        <label className="live-field grow">
          <span>Memo</span>
          <input
            type="text"
            maxLength={200}
            value={memo}
            onChange={(event) => setMemo(event.target.value)}
            aria-label="Invoice memo"
            disabled={paying}
          />
        </label>
        <button
          className="live-go"
          disabled={busy || paying || !amount || Number(amount) <= 0 || !canPay}
          onClick={() => { void startPayment(); }}
        >
          {busy ? "Starting…" : paying ? "Settling on Tachi…" : "Pay instantly with Tachi"}
        </button>
      </div>

      <div className="live-notes">
        <span>Demo pool: SatsLoom's shared customer vault pays the merchant's key instantly — not a customer wallet. No block confirmations on the payment leg, and the merchant can re-spend it with their own signature.</span>
        <span>Customer vault: {customerVault ? `${customerVault.vaultAddress.slice(0, 12)}… · spendable ${spendableSats === null ? "…" : `${spendableSats.toString()} sats`}` : vaultError || "loading…"} {topUpRunning ? "· top-up running…" : ""}</span>
        <span>The transfer's change goes back to the customer vault's own key, so it funds the next payment — one top-up lasts until its balance runs out. Top up again when the spendable balance cannot cover the amount.</span>
      </div>

      <details className="live-howto">
        <summary>
          How instant settlement works <span>fund once, pay in seconds →</span>
        </summary>
        <ol className="live-steps">
          <li>
            <b>Top the customer vault up.</b> One L1 Bitcoin deposit (50,000 sats, ~10 minutes on signet) funds the vault with a spendable balance. That is the slow leg — it happens once per payment, not per payment attempt.
          </li>
          <li>
            <b>Pay instantly.</b> The demo customer vault (SatsLoom's finite pool, not the customer's wallet) pays the invoice with an owner-signed Tachi transfer to the merchant's x-only key. The transfer commits on the Tachi ledger in seconds — no quorum cosign, no block confirmation.
          </li>
          <li>
            <b>Verify on the Tachi Explorer.</b> The transfer hash, the merchant VTXO, and the epoch are shown below and link to the Tachi Explorer. The payment is a Tachi transaction, so there is no mempool link: the Explorer is the verification.
          </li>
        </ol>
      </details>

      <div className="live-form" style={{ marginTop: 12 }}>
        <label className="live-field grow">
          <span>Admin token (starts the payment / top-up — never stored)</span>
          <input
            type="password"
            value={adminToken}
            onChange={(event) => setAdminToken(event.target.value)}
            placeholder="SATSLOOM_ADMIN_TOKEN"
            autoComplete="off"
            aria-label="Admin token"
          />
        </label>
        <button
          className="live-go"
          disabled={topUpBusy || topUpRunning || !customerVault}
          onClick={() => { void startTopUp(); }}
        >
          {topUpBusy || topUpRunning ? "Top-up running…" : "Top up customer vault"}
        </button>
      </div>

      {vaultError && <div className="live-error" role="status">{vaultError}</div>}
      {error && <div className="live-error" role="status">{error}</div>}
      {payment?.status === "failed" && !error && (
        <div className="live-error" role="status">{payment.error ?? "Payment failed."}</div>
      )}

      {payment && (
        <div className="p2tr-details-box" style={{ marginTop: 12 }}>
          <div className="detail-item">
            <span>Merchant vault:</span>
            <span>
              <code>{payment.vaultAddress}</code>{" "}
              <button type="button" onClick={() => { void copy("vault", payment.vaultAddress); }}>
                {copied === "vault" ? "Copied" : "Copy"}
              </button>
            </span>
          </div>
          <div className="detail-item">
            <span>Merchant key:</span>
            <span>
              <code>{payment.merchantXOnlyKey.slice(0, 16)}…</code>{" "}
              <button type="button" onClick={() => { void copy("key", payment.merchantXOnlyKey); }}>
                {copied === "key" ? "Copied" : "Copy"}
              </button>
            </span>
          </div>
          <div className="detail-item">
            <span>Pay exactly:</span>
            <span>
              <code>{payment.amountSats} sats</code>{" "}
              <button type="button" onClick={() => { void copy("amount", payment.amountSats); }}>
                {copied === "amount" ? "Copied" : "Copy"}
              </button>
            </span>
          </div>
          <div className="detail-item">
            <span>Status:</span>
            <code>{payment.status} · {payment.stage}</code>
          </div>
          {payment.transfer && (
            <>
              <div className="detail-item">
                <span>Transfer:</span>
                <span>
                  <a href={payment.transfer.explorerUrl} target="_blank" rel="noreferrer">{payment.transfer.hash.slice(0, 16)}… ↗</a>
                  {` · epoch ${payment.transfer.epoch} · fee ${payment.transfer.feeSats} sats`}
                </span>
              </div>
              <div className="detail-item">
                <span>Merchant VTXO:</span>
                <span>
                  <code>{payment.transfer.merchantVtxoId.slice(0, 16)}…</code>
                  {` · ${payment.amountSats} sats owned by the merchant's key`}
                </span>
              </div>
            </>
          )}
          {payment.error && (
            <div className="detail-item">
              <span>Error:</span>
              <code>{payment.error}</code>
            </div>
          )}
          {payment.status === "paid" && (
            <div className="detail-item">
              <span>Result:</span>
              <span>Invoice paid instantly — the merchant holds a VTXO for {payment.amountSats} sats, owned by their own key, so they can spend it with their own signature. Verify the transfer on the Tachi Explorer via the link above.</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
