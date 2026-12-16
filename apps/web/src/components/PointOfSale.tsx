import React, { useEffect, useRef, useState } from "react";
import { apiFetch, authHeaders } from "../lib/api";
import { formatFiat, formatSats } from "../lib/payment-label";
import { cartLines, cartTotals, formatCartTotal, formatPrice, type CartLine, type StoreItem } from "../lib/pos-cart";
import { LIVE_MODE_BANNER, TEST_MODE_BANNER } from "../lib/mode-copy";
import { Logo } from "./Logo";
import { QrCard } from "./QrCard";
import { ThemeToggle, useTheme } from "./ThemeProvider";

type Settings = { currency?: "sats" | "USD" | "NGN"; sandbox?: boolean; name?: string };

type PosInvoiceStatus = "New" | "Processing" | "Settled" | "Expired" | "Refunded" | "Invalid";

type ChargeResult = {
  id?: string;
  checkoutToken?: string;
  merchantStatus?: PosInvoiceStatus;
  checkoutUrl?: string;
  amountSats: string;
  pricing?: { currency: string; amount: string } | null;
  cart?: { lines: CartLine[] };
};

const TERMINAL: ReadonlySet<string> = new Set(["Settled", "Expired", "Refunded", "Invalid"]);

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "00", "0"] as const;

export function PointOfSale() {
  const { theme, toggle } = useTheme();
  const [settings, setSettings] = useState<Settings>({ currency: "sats" });
  const [mode, setMode] = useState<"items" | "keypad">("keypad");
  const modePicked = useRef(false);
  const [items, setItems] = useState<StoreItem[]>([]);
  const [itemsLoaded, setItemsLoaded] = useState(false);
  const [itemsError, setItemsError] = useState("");
  const [search, setSearch] = useState("");
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [digits, setDigits] = useState("");
  const [note, setNote] = useState("");
  const [showNote, setShowNote] = useState(false);
  const [link, setLink] = useState("");
  const [charged, setCharged] = useState("");
  const [soldLines, setSoldLines] = useState<CartLine[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [invoiceId, setInvoiceId] = useState("");
  const [checkoutToken, setCheckoutToken] = useState("");
  const [invoiceStatus, setInvoiceStatus] = useState<PosInvoiceStatus | "">("");
  const [addOpen, setAddOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newPrice, setNewPrice] = useState("");
  const [newCurrency, setNewCurrency] = useState<"sats" | "USD" | "NGN">("sats");
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState("");
  const [addNotice, setAddNotice] = useState("");
  const fiat = settings.currency === "USD" || settings.currency === "NGN";

  useEffect(() => {
    apiFetch<Settings>("/api/merchant", { headers: authHeaders() }).then((body) => setSettings(body.data)).catch(() => {});
    apiFetch<{ items: StoreItem[] }>("/api/items", { headers: authHeaders() })
      .then((body) => {
        const active = (body.data.items ?? []).filter((item) => item.active);
        setItems(active);
        // A store with items sells from the list; the keypad stays one
        // tap away for anything not on it.
        if (active.length > 0 && !modePicked.current) setMode("items");
      })
      .catch((cause) => setItemsError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setItemsLoaded(true));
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

  const lines = cartLines(items, quantities);
  const totals = cartTotals(lines);
  const cartCount = lines.reduce((sum, line) => sum + line.quantity, 0);
  const visibleItems = search.trim()
    ? items.filter((item) => item.name.toLowerCase().includes(search.trim().toLowerCase()))
    : items;

  const setQuantity = (itemId: string, quantity: number) => {
    setQuantities((current) => {
      const next = { ...current };
      if (quantity <= 0) delete next[itemId];
      else next[itemId] = Math.min(999, quantity);
      return next;
    });
  };

  const pickMode = (next: "items" | "keypad") => {
    modePicked.current = true;
    setMode(next);
    setError("");
  };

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

  const finishCharge = (data: ChargeResult, fallbackLines: CartLine[]) => {
    const href = data.checkoutUrl ? `${window.location.origin}/${data.checkoutUrl.replace(/^\//, "")}` : "";
    setLink(href);
    setInvoiceId(data.id ?? "");
    setCheckoutToken(data.checkoutToken ?? "");
    setInvoiceStatus(data.merchantStatus ?? "New");
    setSoldLines(data.cart?.lines ?? fallbackLines);
    setCharged(data.pricing && data.pricing.currency !== "sats"
      ? `${formatFiat(data.pricing.currency, data.pricing.amount)} · ${formatSats(data.amountSats)} sats`
      : `${formatSats(data.amountSats)} sats`);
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
      const body = await apiFetch<ChargeResult>("/api/invoices", {
        method: "POST",
        headers: { ...authHeaders(), "idempotency-key": `pos-${crypto.randomUUID()}` },
        body: JSON.stringify(fiat
          ? { currency: settings.currency, amount, memo: note.trim() || "Point of sale" }
          : { amountSats: amount, memo: note.trim() || "Point of sale" }),
      });
      finishCharge(body.data, []);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  // The till sends item ids and quantities only; the server recomputes
  // the total from the store's items and snapshots it on the invoice.
  const chargeCart = async () => {
    if (lines.length === 0) {
      setError("Add at least one item to the cart.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const body = await apiFetch<ChargeResult>("/api/pos/cart", {
        method: "POST",
        headers: { ...authHeaders(), "idempotency-key": `pos-cart-${crypto.randomUUID()}` },
        body: JSON.stringify({
          lines: lines.map((line) => ({ itemId: line.itemId, quantity: line.quantity })),
          note: note.trim() || undefined,
        }),
      });
      finishCharge(body.data, lines);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const openAdd = () => {
    setNewCurrency(settings.currency || "sats");
    setAddError("");
    setAddNotice("");
    setAddOpen(true);
  };

  // Adding from the till itself: a merchant mid-sale should never have
  // to leave POS, hunt through Settings, and come back. The new item
  // lands in the grid immediately, ready to tap into the cart.
  const createItem = async (event: React.FormEvent) => {
    event.preventDefault();
    setAddBusy(true);
    setAddError("");
    try {
      const body = await apiFetch<StoreItem>("/api/items", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ name: newName.trim(), currency: newCurrency, price: newPrice.trim() }),
      });
      const created = body.data;
      setItems((current) => [...current.filter((item) => item.id !== created.id), created]);
      setSearch("");
      setNewName("");
      setNewPrice("");
      setAddOpen(false);
      setAddNotice(`${created.name} added — tap it to put it in the cart.`);
    } catch (cause) {
      setAddError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setAddBusy(false);
    }
  };

  const addForm = addOpen && (
    <form className="pos-add-form" onSubmit={createItem} aria-label="Add item">
      <h2>Add item</h2>
      {addError && <p className="mc-error" role="alert">{addError}</p>}
      <label>Name<input value={newName} onChange={(event) => setNewName(event.target.value)} placeholder="Garri" required autoFocus /></label>
      <div className="item-price-row">
        <label>Price<input value={newPrice} onChange={(event) => setNewPrice(event.target.value)} inputMode={newCurrency === "sats" ? "numeric" : "decimal"} placeholder={newCurrency === "sats" ? "2100" : "10.00"} required /></label>
        <label>Priced in
          <select value={newCurrency} onChange={(event) => setNewCurrency(event.target.value as "sats" | "USD" | "NGN")}>
            <option value="sats">Sats</option>
            <option value="NGN">Nigerian naira (₦)</option>
            <option value="USD">US dollars ($)</option>
          </select>
        </label>
      </div>
      <div className="pos-add-actions">
        <button type="submit" className="mc-primary" disabled={addBusy}>{addBusy ? "Saving…" : "Add item"}</button>
        <button type="button" className="mc-text" onClick={() => setAddOpen(false)}>Cancel</button>
      </div>
    </form>
  );

  const reset = () => {
    setDigits("");
    setQuantities({});
    setSearch("");
    setNote("");
    setLink("");
    setCharged("");
    setSoldLines([]);
    setError("");
    setInvoiceId("");
    setCheckoutToken("");
    setInvoiceStatus("");
  };

  const display = fiat
    ? formatFiat(settings.currency || "USD", amountText())
    : `${formatSats(amountText())} sats`;

  const soldList = soldLines.length > 0 && (
    <ul className="pos-sold-lines">
      {soldLines.map((line) => (
        <li key={line.itemId}>
          <span>{line.quantity}× {line.name}</span>
          <strong>{formatPrice(line.currency, line.lineTotal)}</strong>
        </li>
      ))}
    </ul>
  );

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
      <main className={`pos-main${!link && mode === "items" ? " pos-main-items" : ""}`}>
        {link && invoiceStatus === "Settled" ? (
          <section className="pos-result pos-paid" aria-live="polite">
            <span className="pos-paid-mark" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="34" height="34">
                <path d="M4 12.5l5.2 5L20 6.5" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
            <h2 className="pos-paid-title">Paid</h2>
            <p className="pos-amount">{charged}</p>
            {soldList}
            {note && <p className="mc-muted">{note}</p>}
            <p className="mc-muted">{settings.sandbox ? "Test payment marked paid. Nothing settled on Tachi signet." : "Settled on Tachi signet."} The customer receipt is on their checkout page.</p>
            <button type="button" className="mc-primary" onClick={reset}>New sale</button>
          </section>
        ) : link && (invoiceStatus === "Expired" || invoiceStatus === "Invalid" || invoiceStatus === "Refunded") ? (
          <section className="pos-result" aria-live="polite">
            <h2 className="pos-paid-title">{invoiceStatus === "Refunded" ? "Refunded" : "Expired"}</h2>
            <p className="pos-amount">{charged}</p>
            {soldList}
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
            {soldList}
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
            <div className="pos-modes" role="tablist" aria-label="Sale type">
              <button type="button" role="tab" aria-selected={mode === "items"} className={mode === "items" ? "is-active" : undefined} onClick={() => pickMode("items")}>
                Items{cartCount > 0 ? ` · ${cartCount}` : ""}
              </button>
              <button type="button" role="tab" aria-selected={mode === "keypad"} className={mode === "keypad" ? "is-active" : undefined} onClick={() => pickMode("keypad")}>
                Keypad
              </button>
            </div>
            {error && <p className="mc-error" role="alert">{error}{/sign in/i.test(error) && <> <a href="#signin">Sign in</a> or <a href="#register">create your store</a>.</>}</p>}
            {mode === "items" ? (
              <>
                {itemsError ? (
                  <p className="mc-error" role="alert">{itemsError}{/sign in/i.test(itemsError) && <> <a href="#signin">Sign in</a> or <a href="#register">create your store</a>.</>}</p>
                ) : !itemsLoaded ? (
                  <p className="mc-muted" role="status">Loading your items…</p>
                ) : items.length === 0 ? (
                  <>
                    <section className="pos-empty">
                      <h2>No items yet</h2>
                      <p className="mc-muted">Add what you sell once, then tap items into a cart here instead of typing amounts.</p>
                      <button type="button" className="mc-primary pos-empty-cta" onClick={openAdd}>+ Add item</button>
                      <button type="button" className="mc-text" onClick={() => pickMode("keypad")}>Use the keypad instead</button>
                    </section>
                    {addForm}
                  </>
                ) : (
                  <>
                    {addNotice && <p className="mc-notice" role="status">{addNotice}</p>}
                    {addForm}
                    {items.length > 8 && (
                      <input className="pos-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search items" aria-label="Search items" />
                    )}
                    {visibleItems.length === 0 && (
                      <p className="mc-muted">Nothing matches “{search}”.</p>
                    )}
                    {(
                      <div className="pos-item-grid">
                        {visibleItems.map((item) => {
                          const quantity = quantities[item.id] ?? 0;
                          return (
                            <div key={item.id} className={`pos-item${quantity > 0 ? " is-in-cart" : ""}`}>
                              <button
                                type="button"
                                className="pos-item-add"
                                aria-label={`Add ${item.name}, ${formatPrice(item.currency, item.price)}`}
                                onClick={() => setQuantity(item.id, quantity + 1)}
                              >
                                <span className="pos-item-name">{item.name}</span>
                                <span className="pos-item-price">{formatPrice(item.currency, item.price)}</span>
                              </button>
                              {quantity > 0 && (
                                <div className="pos-stepper">
                                  <button type="button" aria-label={`Remove one ${item.name}`} onClick={() => setQuantity(item.id, quantity - 1)}>−</button>
                                  <span aria-label={`${quantity} in cart`}>{quantity}</span>
                                  <button type="button" aria-label={`Add one ${item.name}`} onClick={() => setQuantity(item.id, quantity + 1)}>+</button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                        <button type="button" className="pos-add-tile" onClick={openAdd} aria-label="Add a new item">
                          <span className="pos-add-tile-plus" aria-hidden="true">+</span>
                          <span>Add item</span>
                        </button>
                      </div>
                    )}
                    <section className="pos-cart" aria-label="Cart">
                      {lines.length === 0 ? (
                        <p className="mc-muted pos-cart-empty">Tap an item to start the cart.</p>
                      ) : (
                        <>
                          <ul className="pos-cart-lines">
                            {lines.map((line) => (
                              <li key={line.itemId}>
                                <span className="pos-cart-line-name">{line.quantity}× {line.name}</span>
                                <strong>{formatPrice(line.currency, line.lineTotal)}</strong>
                              </li>
                            ))}
                          </ul>
                          <input className="pos-note" value={note} onChange={(event) => setNote(event.target.value)} placeholder="Note (optional)" aria-label="Note" />
                          {totals.some((total) => total.currency !== "sats") && (
                            <p className="mc-muted pos-cart-hint">Fiat converts to sats at the rate locked when you charge.</p>
                          )}
                        </>
                      )}
                      <div className="pos-cart-bar">
                        <div className="pos-cart-total">
                          <span>Total</span>
                          <strong aria-live="polite">{lines.length > 0 ? formatCartTotal(lines) : "—"}</strong>
                        </div>
                        {lines.length > 0 && (
                          <button type="button" className="mc-text" onClick={() => { setQuantities({}); setNote(""); }}>Clear</button>
                        )}
                        <button type="button" className="pos-charge pos-cart-charge" disabled={busy || lines.length === 0} onClick={chargeCart}>
                          {busy ? "Starting…" : "Charge"}
                        </button>
                      </div>
                    </section>
                  </>
                )}
              </>
            ) : (
              <>
                <p className="pos-amount" aria-live="polite">{display}</p>
                {showNote && <input className="pos-note" value={note} onChange={(event) => setNote(event.target.value)} placeholder="Note" aria-label="Note" />}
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
          </>
        )}
      </main>
    </div>
  );
}
