import React, { useCallback, useEffect, useState } from "react";
import { apiFetch, operatorToken } from "../lib/api";
import { friendlyOperatorTokenError } from "../lib/action-error";
import { formatSats } from "../lib/payment-label";
import { isDemoApi } from "../lib/auth";

export type PayInstantAllowance = {
  capped: boolean;
  approved: boolean;
  perInvoiceCapSats: string | null;
  storeAllowanceSats: string | null;
  storeUsedSats: string;
  storeRemainingSats: string | null;
  globalRemainingSats: string | null;
};

type AllowanceStore = {
  store: { id: string; name: string };
  allowance: PayInstantAllowance;
  grant: { perInvoiceCapSats: string; lifetimeCapSats: string; updatedAt: string } | null;
};

type AllowanceView = {
  pool: { vaultPresent: boolean; usableSats: string | null; low: boolean };
  stores: AllowanceStore[];
  audit: Array<{
    id: string;
    storeId: string;
    at: string;
    previous: { perInvoiceCapSats: string; lifetimeCapSats: string } | null;
    next: { perInvoiceCapSats: string; lifetimeCapSats: string } | null;
  }>;
};

/**
 * Operator-only instant allowances. Registered stores start on the
 * shared demo cap; the operator grants a trusted store a larger
 * per-invoice and lifetime cap here. The API refuses grants that
 * promise more than the demo pool holds usable, and a merchant
 * session can never reach this — the operator token gates it.
 */
export function OperatorAllowances() {
  const [view, setView] = useState<AllowanceView | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [drafts, setDrafts] = useState<Record<string, { perInvoice: string; lifetime: string }>>({});
  const [busyStore, setBusyStore] = useState("");
  const [visible, setVisible] = useState(false);

  const headers = useCallback((): Record<string, string> => {
    const token = operatorToken();
    return token ? { authorization: `Bearer ${token}` } : {};
  }, []);

  const load = useCallback(async () => {
    const demo = await isDemoApi();
    if (!operatorToken() && !demo) {
      setVisible(false);
      return;
    }
    setVisible(true);
    try {
      const body = await apiFetch<AllowanceView>("/api/operator/pay-instant-allowances", { headers: headers() });
      setView(body.data);
      setError("");
    } catch (cause) {
      setError(friendlyOperatorTokenError(cause));
    }
  }, [headers]);

  useEffect(() => { void load(); }, [load]);

  if (!visible) return null;

  const grant = async (row: AllowanceStore) => {
    const draft = drafts[row.store.id] ?? {
      perInvoice: row.grant?.perInvoiceCapSats ?? "",
      lifetime: row.grant?.lifetimeCapSats ?? "",
    };
    setBusyStore(row.store.id);
    setError("");
    setNotice("");
    try {
      const body = await apiFetch<AllowanceView & { grant?: unknown }>(
        `/api/operator/pay-instant-allowances/${encodeURIComponent(row.store.id)}`,
        {
          method: "PUT",
          headers: headers(),
          body: JSON.stringify({ perInvoiceCapSats: draft.perInvoice.trim(), lifetimeCapSats: draft.lifetime.trim() }),
        },
      );
      setView(body.data);
      setNotice(`Allowance granted to ${row.store.name}.`);
    } catch (cause) {
      setError(friendlyOperatorTokenError(cause));
    } finally {
      setBusyStore("");
    }
  };

  const revoke = async (row: AllowanceStore) => {
    setBusyStore(row.store.id);
    setError("");
    setNotice("");
    try {
      const body = await apiFetch<AllowanceView>(
        `/api/operator/pay-instant-allowances/${encodeURIComponent(row.store.id)}`,
        { method: "DELETE", headers: headers() },
      );
      setView(body.data);
      setNotice(`${row.store.name} is back on the shared demo allowance.`);
    } catch (cause) {
      setError(friendlyOperatorTokenError(cause));
    } finally {
      setBusyStore("");
    }
  };

  return (
    <section className="mc-pool-card" aria-label="Operator instant allowances">
      <h2>Operator: instant allowances</h2>
      <p>
        Registered stores share a small demo allowance so strangers cannot drain the
        pay-instant pool. Grant a trusted store a larger cap here. Grants cannot
        promise more than the pool holds
        {view?.pool.usableSats != null ? <> — <strong>{formatSats(view.pool.usableSats)} sats usable</strong> right now</> : null}.
      </p>
      {error && <p className="mc-error" role="alert">{error}</p>}
      {notice && <p className="mc-notice" role="status">{notice}</p>}
      {view && view.stores.length === 0 && <p className="mc-muted">No registered stores yet.</p>}
      {view?.stores.map((row) => {
        const draft = drafts[row.store.id] ?? {
          perInvoice: row.grant?.perInvoiceCapSats ?? "",
          lifetime: row.grant?.lifetimeCapSats ?? "",
        };
        return (
          <div key={row.store.id} className="mc-field-group">
            <p>
              <strong>{row.store.name}</strong>{" "}
              {row.allowance.approved
                ? <span className="mc-pill mc-pill-hold">Operator-approved</span>
                : <span className="mc-pill mc-pill-demo">Shared demo cap</span>}
            </p>
            <p className="mc-muted">
              Used {formatSats(row.allowance.storeUsedSats)} of {formatSats(row.allowance.storeAllowanceSats ?? "0")} sats ·
              {" "}{formatSats(row.allowance.storeRemainingSats ?? "0")} left ·
              max {formatSats(row.allowance.perInvoiceCapSats ?? "0")} per invoice
            </p>
            <form className="mc-form" onSubmit={(event) => { event.preventDefault(); void grant(row); }}>
              <label>Per-invoice cap (sats)
                <input
                  inputMode="numeric"
                  value={draft.perInvoice}
                  onChange={(event) => setDrafts({ ...drafts, [row.store.id]: { ...draft, perInvoice: event.target.value } })}
                  placeholder="10000"
                  required
                />
              </label>
              <label>Lifetime cap (sats)
                <input
                  inputMode="numeric"
                  value={draft.lifetime}
                  onChange={(event) => setDrafts({ ...drafts, [row.store.id]: { ...draft, lifetime: event.target.value } })}
                  placeholder="30000"
                  required
                />
              </label>
              <button type="submit" className="mc-primary" disabled={busyStore === row.store.id}>
                {busyStore === row.store.id ? "Saving…" : row.grant ? "Update allowance" : "Grant allowance"}
              </button>
              {row.grant && (
                <button type="button" className="mc-secondary" disabled={busyStore === row.store.id} onClick={() => void revoke(row)}>
                  Revoke
                </button>
              )}
            </form>
          </div>
        );
      })}
      {view && view.audit.length > 0 && (
        <details>
          <summary>Allowance changes</summary>
          <ul className="mc-more-list">
            {view.audit.slice(0, 10).map((entry) => {
              const name = view.stores.find((row) => row.store.id === entry.storeId)?.store.name ?? entry.storeId;
              return (
                <li key={entry.id}>
                  {name}: {entry.previous ? `${formatSats(entry.previous.lifetimeCapSats)} lifetime` : "shared cap"}
                  {" → "}
                  {entry.next ? `${formatSats(entry.next.lifetimeCapSats)} lifetime, ${formatSats(entry.next.perInvoiceCapSats)} per invoice` : "shared cap"}
                  {" · "}{new Date(entry.at).toLocaleString()}
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </section>
  );
}
