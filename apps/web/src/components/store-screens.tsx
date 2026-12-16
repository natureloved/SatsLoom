import React, { useEffect, useState } from "react";
import { apiFetch, authHeaders } from "../lib/api";
import { hasLocalKey, loadLocalKey, sessionMnemonicFor } from "../lib/merchant-key-store";
import type { PreparedTransfer } from "../lib/merchant-signer";
import { formatFiat, formatSats } from "../lib/payment-label";
import { formatPrice, type StoreItem } from "../lib/pos-cart";
import { VAULT_WORDS_WARNING } from "../lib/custody-copy";
import { EmptyNote } from "./motifs";

type Currency = "sats" | "USD" | "NGN";

type LinkRow = {
  id: string;
  title: string;
  kind: "fixed" | "open";
  currency: Currency;
  amount?: string;
  note?: string;
  active: boolean;
};

type PayoutRow = {
  id: string;
  amountSats: string;
  destination: string;
  status: "sent" | "not-sent" | "failed" | "awaiting-signature" | "submitting" | "cancelled" | "expired";
  note: string;
  explorerUrl?: string;
  createdAt?: string;
  prepared?: PreparedTransfer;
};

type Balance = {
  availableSats?: string | null;
  pendingSats?: string;
  lockedSats?: string | null;
  vaultAddress?: string | null;
  note?: string;
};

type ApiKey = {
  id: string;
  label: string;
  prefix: string;
  scopes: string[];
  sandbox: boolean;
  revokedAt?: string;
};

type Delivery = {
  id: string;
  event: string;
  status: number | "error";
  timestamp: string;
  url?: string;
};

const SCOPES: Array<{ id: string; label: string }> = [
  { id: "invoices:write", label: "Create payments" },
  { id: "invoices:read", label: "View payments" },
  { id: "links:write", label: "Payment links" },
  { id: "payouts:read", label: "View payouts" },
  { id: "payouts:write", label: "Send payouts" },
  { id: "webhooks:manage", label: "Webhooks" },
];

function payoutPill(status: string): string {
  if (status === "sent") return "pay-label pay-settled";
  if (status === "failed") return "pay-label pay-invalid";
  if (status === "cancelled" || status === "expired") return "pay-label pay-expired";
  return "pay-label pay-processing";
}

function payoutLabel(status: string): string {
  if (status === "sent") return "Sent";
  if (status === "failed") return "Failed";
  if (status === "awaiting-signature") return "Needs your signature";
  if (status === "submitting") return "Sending";
  if (status === "cancelled") return "Cancelled";
  if (status === "expired") return "Expired";
  return "Not sent";
}

function shortDest(value: string): string {
  if (value.length <= 18) return value;
  return `${value.slice(0, 8)}…${value.slice(-6)}`;
}

export function PaymentLinksScreen({ currency }: { currency: Currency }) {
  const [links, setLinks] = useState<LinkRow[]>([]);
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<"fixed" | "open">("fixed");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setLinks((await apiFetch<{ links: LinkRow[] }>("/api/payment-links", { headers: authHeaders() })).data.links ?? []);
  };

  useEffect(() => {
    load().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, []);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await apiFetch("/api/payment-links", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ title, kind, currency, amount: kind === "fixed" ? amount : undefined, note: note || undefined }),
      });
      setTitle("");
      setAmount("");
      setNote("");
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const share = (id: string) => `${window.location.origin}${window.location.pathname}#pay/${id}`;

  return (
    <main className="mc-narrow">
      {error && <p className="mc-error" role="alert">{error}</p>}
      <section className="mc-panel">
        <h2>Payment links</h2>
        <p className="mc-muted">Share a link for a product, a tip, or a donation. Opening it starts a payment.</p>
        <form className="mc-form" onSubmit={create}>
          <label>Name<input value={title} onChange={(event) => setTitle(event.target.value)} required /></label>
          <label>Price
            <select value={kind} onChange={(event) => setKind(event.target.value as "fixed" | "open")}>
              <option value="fixed">Fixed price</option>
              <option value="open">Customer enters the amount</option>
            </select>
          </label>
          {kind === "fixed" && <label>Amount<input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="decimal" required /></label>}
          <label>Note<input value={note} onChange={(event) => setNote(event.target.value)} /></label>
          <button type="submit" className="mc-primary" disabled={busy}>{busy ? "Saving…" : "Create link"}</button>
        </form>
        {links.length === 0 ? <EmptyNote>No links yet.</EmptyNote> : (
          <ul className="mc-list">
            {links.map((link) => (
              <li key={link.id} className={link.active ? undefined : "mc-row-dim"}>
                <strong>{link.title}</strong>
                <span>{link.kind === "open" ? "Customer enters the amount" : link.currency === "sats" ? `${formatSats(link.amount)} sats` : formatFiat(link.currency, link.amount || "0")}{link.active ? "" : " · Stopped"}</span>
                {link.active && (
                  <span className="mc-links">
                    <button type="button" className="mc-text" onClick={() => navigator.clipboard.writeText(share(link.id))}>Copy link</button>
                    <button type="button" className="mc-text mc-text-danger" onClick={() => {
                      apiFetch(`/api/payment-links/${link.id}/disable`, { method: "POST", headers: authHeaders(), body: "{}" })
                        .then(() => load())
                        .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
                    }}>Stop</button>
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}

const CURRENCY_OPTIONS: Array<{ id: Currency; label: string }> = [
  { id: "sats", label: "Sats" },
  { id: "NGN", label: "Nigerian naira (₦)" },
  { id: "USD", label: "US dollars ($)" },
];

/**
 * The store's sellable list for the point of sale. Prices follow the
 * store's pricing: sats, or fiat converted at the rate locked when the
 * sale is charged. Hiding an item takes it off the till without
 * deleting it; past sales keep the name and price they were sold at.
 */
export function ItemsScreen({ currency }: { currency: Currency }) {
  const [items, setItems] = useState<StoreItem[]>([]);
  const [name, setName] = useState("");
  const [price, setPrice] = useState("");
  const [itemCurrency, setItemCurrency] = useState<Currency>(currency);
  const [editingId, setEditingId] = useState("");
  const [editName, setEditName] = useState("");
  const [editPrice, setEditPrice] = useState("");
  const [editCurrency, setEditCurrency] = useState<Currency>("sats");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setItems((await apiFetch<{ items: StoreItem[] }>("/api/items", { headers: authHeaders() })).data.items ?? []);
  };

  useEffect(() => {
    load().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, []);

  useEffect(() => { setItemCurrency(currency); }, [currency]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await work();
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const create = (event: React.FormEvent) => {
    event.preventDefault();
    void run(async () => {
      await apiFetch("/api/items", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ name: name.trim(), currency: itemCurrency, price: price.trim() }),
      });
      setName("");
      setPrice("");
      setNotice("Item added. It is on the point of sale now.");
    });
  };

  const startEdit = (item: StoreItem) => {
    setEditingId(item.id);
    setEditName(item.name);
    setEditPrice(item.price);
    setEditCurrency(item.currency);
  };

  const saveEdit = (event: React.FormEvent) => {
    event.preventDefault();
    void run(async () => {
      await apiFetch(`/api/items/${editingId}`, {
        method: "PATCH",
        headers: authHeaders(),
        body: JSON.stringify({ name: editName.trim(), currency: editCurrency, price: editPrice.trim() }),
      });
      setEditingId("");
      setNotice("Item saved.");
    });
  };

  return (
    <main className="mc-narrow">
      {error && <p className="mc-error" role="alert">{error}</p>}
      {notice && <p className="mc-notice" role="status">{notice}</p>}
      <section className="mc-panel">
        <h2>Items</h2>
        <p className="mc-muted">What you sell at the <a href="#pos">point of sale</a>. Tap items into a cart there and charge the total — no keypad maths at the till.</p>
        <form className="mc-form" onSubmit={create}>
          <label>Name<input value={name} onChange={(event) => setName(event.target.value)} placeholder="Coffee" required /></label>
          <div className="item-price-row">
            <label>Price<input value={price} onChange={(event) => setPrice(event.target.value)} inputMode={itemCurrency === "sats" ? "numeric" : "decimal"} placeholder={itemCurrency === "sats" ? "2100" : "10.00"} required /></label>
            <label>Priced in
              <select value={itemCurrency} onChange={(event) => setItemCurrency(event.target.value as Currency)}>
                {CURRENCY_OPTIONS.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
              </select>
            </label>
          </div>
          <button type="submit" className="mc-primary" disabled={busy}>{busy ? "Saving…" : "Add item"}</button>
        </form>
        {items.length === 0 ? <EmptyNote>No items yet — add your first one above.</EmptyNote> : (
          <ul className="mc-list item-list">
            {items.map((item) => (
              <li key={item.id} className={item.active ? undefined : "mc-row-dim"}>
                {editingId === item.id ? (
                  <form className="mc-form item-edit" onSubmit={saveEdit}>
                    <label>Name<input value={editName} onChange={(event) => setEditName(event.target.value)} required /></label>
                    <div className="item-price-row">
                      <label>Price<input value={editPrice} onChange={(event) => setEditPrice(event.target.value)} inputMode={editCurrency === "sats" ? "numeric" : "decimal"} required /></label>
                      <label>Priced in
                        <select value={editCurrency} onChange={(event) => setEditCurrency(event.target.value as Currency)}>
                          {CURRENCY_OPTIONS.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
                        </select>
                      </label>
                    </div>
                    <span className="mc-links">
                      <button type="submit" className="mc-primary" disabled={busy}>Save</button>
                      <button type="button" className="mc-text" onClick={() => setEditingId("")}>Cancel</button>
                    </span>
                  </form>
                ) : (
                  <>
                    <strong className="item-name">{item.name}</strong>
                    <span className="item-price">{formatPrice(item.currency, item.price)}{item.active ? "" : " · Hidden from till"}</span>
                    <span className="mc-links item-actions">
                      <button type="button" className="mc-text" onClick={() => startEdit(item)}>Edit</button>
                      <button type="button" className="mc-text" disabled={busy} onClick={() => void run(async () => {
                        await apiFetch(`/api/items/${item.id}`, {
                          method: "PATCH",
                          headers: authHeaders(),
                          body: JSON.stringify({ active: !item.active }),
                        });
                      })}>{item.active ? "Hide" : "Show"}</button>
                      <button type="button" className="mc-text mc-text-danger" disabled={busy} onClick={() => void run(async () => {
                        await apiFetch(`/api/items/${item.id}`, { method: "DELETE", headers: authHeaders() });
                        setNotice(`${item.name} deleted. Past sales keep their prices.`);
                      })}>Delete</button>
                    </span>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}

export function PayoutsScreen() {
  const [balance, setBalance] = useState<Balance | null>(null);
  const [rows, setRows] = useState<PayoutRow[]>([]);
  const [amount, setAmount] = useState("");
  const [destination, setDestination] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [custody, setCustody] = useState("");
  const [xOnlyKey, setXOnlyKey] = useState("");
  const [words, setWords] = useState("");
  const [passphrase, setPassphrase] = useState("");

  const load = async () => {
    const headers = authHeaders();
    const [balanceBody, history, vaultBody] = await Promise.all([
      apiFetch<Balance>("/api/merchant/balance", { headers }),
      apiFetch<PayoutRow[]>("/api/merchant/payouts", { headers }),
      apiFetch<{ custody?: string; xOnlyKey?: string }>("/api/tachi/merchant-vault", { headers }).catch(() => ({ data: { custody: "", xOnlyKey: "" } })),
    ]);
    setBalance(balanceBody.data);
    setRows(history.data ?? []);
    setCustody(vaultBody.data?.custody ?? "");
    setXOnlyKey(vaultBody.data?.xOnlyKey ?? "");
  };

  useEffect(() => {
    load().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, []);

  const withdraw = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const body = await apiFetch<PayoutRow>("/api/merchant/payouts", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ amountSats: amount.trim(), destination: destination.trim() }),
      });
      if (body.data.status === "awaiting-signature" && body.data.prepared) {
        let mnemonic = sessionMnemonicFor(xOnlyKey);
        if (!mnemonic && words.trim()) mnemonic = words.trim();
        if (!mnemonic && passphrase && hasLocalKey(xOnlyKey)) mnemonic = await loadLocalKey(xOnlyKey, passphrase);
        if (!mnemonic) throw new Error("Enter your words, or the passphrase for the copy saved in this browser.");
        const { signPreparedTransfer, xOnlyFromMnemonic } = await import("../lib/merchant-signer");
        if (xOnlyFromMnemonic(mnemonic) !== body.data.prepared.merchantXOnlyKey) {
          throw new Error("These words are for a different key.");
        }
        const signedTxHex = await signPreparedTransfer(mnemonic, body.data.prepared);
        const sent = await apiFetch<PayoutRow>(`/api/merchant/payouts/${body.data.id}/submit`, {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ signedTxHex }),
        });
        setNotice(sent.data.status === "sent" ? "Sent." : sent.data.note);
        setWords("");
      } else {
        setNotice(body.data.status === "sent" ? "Sent." : body.data.note);
      }
      setAmount("");
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      await load().catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="mc-narrow">
      {error && <p className="mc-error" role="alert">{error}</p>}
      {notice && <p className="mc-notice" role="status">{notice}</p>}
      <section className="mc-stats" aria-label="Vault">
        <article>
          <span>Available</span>
          <strong>{balance?.availableSats != null ? formatSats(balance.availableSats) : "—"}</strong>
          <small>sats you can send</small>
        </article>
        <article>
          <span>Waiting</span>
          <strong>{formatSats(balance?.pendingSats)}</strong>
          <small>not paid yet</small>
        </article>
        <article>
          <span>Not withdrawable</span>
          <strong>{balance?.lockedSats != null ? formatSats(balance.lockedSats) : "—"}</strong>
          <small>locked in the vault, not sent from here</small>
        </article>
      </section>
      <section className="mc-panel">
        <h2>Withdraw</h2>
        {!balance?.vaultAddress && <p className="mc-muted"><a href="#settings">Connect your vault in Settings</a></p>}
        {custody === "merchant" && <p><span className="mc-pill mc-pill-hold">You hold your keys</span></p>}
        {custody === "server" && <p><span className="mc-pill mc-pill-demo">Demo vault (SatsLoom holds keys, signet only)</span></p>}
        <form className="mc-form" onSubmit={withdraw}>
          <label>Amount (sats)<input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="numeric" required /></label>
          <label>Send to<input value={destination} onChange={(event) => setDestination(event.target.value)} placeholder="64-character public key" required /></label>
          {custody === "merchant" && !sessionMnemonicFor(xOnlyKey) && (
            <>
              <label>Vault words
                <input value={words} onChange={(event) => setWords(event.target.value)} autoComplete="off" spellCheck={false} placeholder="Words, if needed" />
              </label>
              <p className="mc-muted">{VAULT_WORDS_WARNING}</p>
              {hasLocalKey(xOnlyKey) && (
                <label>Passphrase for the saved copy
                  <input type="password" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} autoComplete="current-password" />
                </label>
              )}
            </>
          )}
          <button type="submit" className="mc-primary" disabled={busy}>{busy ? "Sending…" : "Withdraw"}</button>
        </form>
        <p className="mc-muted">A public key is a Tachi transfer, signed on this device when you hold the key — registered on-chain deposits spend the same way. A Bitcoin address is not paid from here.</p>
        <h3>History</h3>
        {rows.length === 0 ? <EmptyNote>No withdrawals yet.</EmptyNote> : (
          <table className="mc-table">
            <thead><tr><th>Amount</th><th>To</th><th>Status</th></tr></thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td>{formatSats(row.amountSats)}</td>
                  <td>{row.explorerUrl ? <a href={row.explorerUrl} target="_blank" rel="noreferrer">{shortDest(row.destination)}</a> : shortDest(row.destination)}</td>
                  <td title={row.note}><span className={payoutPill(row.status)}>{payoutLabel(row.status)}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}

export function DeveloperScreen() {
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [label, setLabel] = useState("");
  const [scopes, setScopes] = useState<string[]>(["invoices:write"]);
  const [secret, setSecret] = useState("");
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const headers = authHeaders();
    const [keyBody, hookBody, settings] = await Promise.all([
      apiFetch<{ keys: ApiKey[] }>("/api/keys", { headers }),
      apiFetch<Delivery[]>("/api/webhooks", { headers }),
      apiFetch<{ webhookUrl?: string }>("/api/store/settings", { headers }),
    ]);
    setKeys(keyBody.data.keys ?? []);
    setDeliveries(hookBody.data ?? []);
    setWebhookUrl(settings.data.webhookUrl ?? "");
  };

  useEffect(() => {
    load().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, []);

  const toggle = (id: string) => {
    setScopes((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  };

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const body = await apiFetch<ApiKey & { secret: string }>("/api/keys", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ label, scopes }),
      });
      setSecret(body.data.secret);
      setLabel("");
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const origin = window.location.origin;
  const snippet = `<script src="${origin}/pay.js" data-api="${origin}" data-checkout="${origin}" async></script>\n<button class="satsloom-button" data-amount="1500" data-currency="NGN" data-description="Drip coffee" data-key="YOUR_KEY">Pay with SatsLoom</button>`;

  return (
    <main className="mc-narrow">
      {error && <p className="mc-error" role="alert">{error}</p>}
      <section className="mc-panel">
        <h2>API keys</h2>
        <p className="mc-muted">The secret is shown once. A test-mode key only works while test mode is on.</p>
        <form className="mc-form" onSubmit={create}>
          <label>Name<input value={label} onChange={(event) => setLabel(event.target.value)} required /></label>
          <fieldset className="mc-scopes">
            <legend>Can</legend>
            {SCOPES.map((scope) => (
              <label key={scope.id} className="mc-check">
                <input type="checkbox" checked={scopes.includes(scope.id)} onChange={() => toggle(scope.id)} />
                {scope.label}
              </label>
            ))}
          </fieldset>
          <button type="submit" className="mc-primary" disabled={busy}>{busy ? "Creating…" : "Create key"}</button>
        </form>
        {secret && (
          <div className="mc-issued">
            <p>Copy this key now. It will not be shown again.</p>
            <code>{secret}</code>
            <button type="button" onClick={() => navigator.clipboard.writeText(secret)}>Copy</button>
          </div>
        )}
        <ul className="mc-list">
          {keys.map((key) => (
            <li key={key.id} className={key.revokedAt ? "mc-row-dim" : undefined}>
              <strong>{key.label}</strong>
              <span>{key.prefix}… · {key.sandbox ? "Test" : "Live"}{key.revokedAt ? " · Revoked" : ""}</span>
              {!key.revokedAt && (
                <button type="button" className="mc-text mc-text-danger" onClick={() => {
                  apiFetch(`/api/keys/${key.id}/revoke`, { method: "POST", headers: authHeaders(), body: "{}" })
                    .then(() => load())
                    .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
                }}>Revoke</button>
              )}
            </li>
          ))}
        </ul>
      </section>
      <section className="mc-panel">
        <h2>Webhooks</h2>
        <form className="mc-form" onSubmit={(event) => {
          event.preventDefault();
          setBusy(true);
          setError("");
          apiFetch("/api/store/settings", {
            method: "POST",
            headers: authHeaders(),
            body: JSON.stringify({ webhookUrl: webhookUrl.trim() }),
          }).then(() => load()).catch((cause) => setError(cause instanceof Error ? cause.message : String(cause))).finally(() => setBusy(false));
        }}>
          <label>Delivery address<input value={webhookUrl} onChange={(event) => setWebhookUrl(event.target.value)} placeholder="https://" /></label>
          <button type="submit" className="mc-primary" disabled={busy}>Save</button>
        </form>
        <p className="mc-muted">The address has to be on the server allow list. Each delivery is signed.</p>
        {deliveries.length === 0 ? <p className="mc-muted">No deliveries yet.</p> : (
          <ul className="mc-list">
            {deliveries.slice().reverse().slice(0, 20).map((row) => (
              <li key={row.id}>
                <strong>{row.event}</strong>
                <span><span className={typeof row.status === "number" && row.status >= 200 && row.status < 300 ? "mc-delivery-ok" : "mc-delivery-bad"}>{String(row.status)}</span> · {new Date(row.timestamp).toLocaleString()}</span>
                <button type="button" className="mc-text" onClick={() => {
                  apiFetch(`/api/webhooks/${row.id}/redeliver`, { method: "POST", headers: authHeaders(), body: "{}" })
                    .then(() => load())
                    .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
                }}>Send again</button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="mc-panel">
        <h2>Pay button</h2>
        <p className="mc-muted">Paste this on any site. Use a key that can create payments. <a href="/example-store.html">Example store</a></p>
        <pre className="mc-snippet">{snippet}</pre>
      </section>
    </main>
  );
}
