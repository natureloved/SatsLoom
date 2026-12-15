/**
 * The demo pay-instant pool, as the operator console shows it.
 *
 * Pay instantly does not spend the customer's own wallet: it spends a
 * finite demo pool (the customer vault's recorded funding VTXO), topped up
 * by an admin in 50,000-sat deposits. The API reports the usable balance
 * and a low warning on the operator-authenticated overview; this module
 * turns that into the dashboard card copy. Honest label first — a merchant
 * rehearsing a demo must see whose sats are moving and how many instant
 * payments are left before the pool runs dry mid-recording.
 */

export type PayInstantPool = {
  vaultPresent: boolean;
  usableSats: string | null;
  thresholdSats: string;
  low: boolean;
  needsTopUp: boolean;
  topUpStatus: string | null;
};

export type PayInstantPoolView = {
  /** "low" and "empty" render as a warning; "ok" is a quiet status line. */
  state: "ok" | "low" | "empty";
  headline: string;
  detail: string;
};

/** Demo invoice size the remaining-payments estimate is quoted in. */
const DEMO_INVOICE_SATS = 5_000;

function formatSats(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

export function payInstantPoolView(pool: PayInstantPool | null | undefined): PayInstantPoolView | null {
  if (!pool || !pool.vaultPresent || pool.usableSats === null) return null;
  const usable = Number(pool.usableSats);
  if (!Number.isFinite(usable)) return null;
  const invoicesLeft = Math.floor(usable / DEMO_INVOICE_SATS);
  const invoiceWord = invoicesLeft === 1 ? "invoice" : "invoices";
  const topUpRunning = pool.topUpStatus === "running";

  if (pool.needsTopUp || usable <= 0) {
    return {
      state: "empty",
      headline: "Demo pay-instant pool is empty",
      detail: topUpRunning
        ? "Pay instantly draws on this shared demo pool, not the customer wallet. A top-up is running — allow about 10 minutes for the signet confirmation before offering pay instantly."
        : "Pay instantly draws on this shared demo pool, not the customer wallet, and it cannot pay right now. An admin top-up adds 50,000 sats; allow about 10 minutes for the signet confirmation.",
    };
  }
  if (pool.low) {
    return {
      state: "low",
      headline: `Demo pay-instant pool is low — ${formatSats(usable)} sats usable`,
      detail:
        `Pay instantly draws on this shared demo pool, not the customer wallet. That is about ${invoicesLeft} more ${formatSats(DEMO_INVOICE_SATS)}-sat ${invoiceWord}, and refunds do not refill it. ` +
        "A top-up only deposits once the current pool VTXO is spent, so plan demo spend to fit, or top up after it drains and allow about 10 minutes for confirmation.",
    };
  }
  return {
    state: "ok",
    headline: `Demo pay-instant pool — ${formatSats(usable)} sats usable`,
    detail: `Pay instantly draws on this shared demo pool, not the customer wallet. About ${invoicesLeft} more ${formatSats(DEMO_INVOICE_SATS)}-sat ${invoiceWord} before it needs an admin top-up; refunds do not refill it.`,
  };
}
