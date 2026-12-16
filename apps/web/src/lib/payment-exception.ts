import { formatSats, paymentLabel } from "./payment-label";

/**
 * BTCPay-style invoice lifecycle exceptions (partial / overpaid / late /
 * registration-blocked) as payer- and merchant-facing copy. The API owns
 * the arithmetic (`paymentExceptions`, `amountReceivedSats`,
 * `amountRemainingSats`, `excessSats` on every invoice view); this module
 * only turns it into guidance, so checkout and console can never disagree
 * about what is owed.
 */

export type PaymentExceptionKind = "partial" | "overpaid" | "late" | "registration-blocked";

export type InvoiceExceptionState = {
  merchantStatus?: string;
  amountSats?: string;
  amountReceivedSats?: string;
  amountRemainingSats?: string;
  excessSats?: string;
  paymentExceptions?: string[];
};

export function hasException(state: InvoiceExceptionState, kind: PaymentExceptionKind): boolean {
  return (state.paymentExceptions ?? []).includes(kind);
}

/** Sats the payer still has to send. Falls back to the full amount. */
export function amountToPaySats(state: InvoiceExceptionState): string {
  if (hasException(state, "partial") && state.amountRemainingSats) return state.amountRemainingSats;
  return state.amountSats ?? "0";
}

/** Status label with the exception folded in ("Partially paid", "Paid · overpaid"). */
export function exceptionPaymentLabel(state: InvoiceExceptionState): string {
  const base = paymentLabel(state.merchantStatus);
  if (hasException(state, "partial")) {
    return state.merchantStatus === "Invalid" ? "Partially paid · expired" : "Partially paid";
  }
  const tags: string[] = [];
  if (hasException(state, "overpaid")) tags.push("overpaid");
  if (hasException(state, "late")) tags.push("late");
  if (hasException(state, "registration-blocked")) tags.push("registration blocked");
  return tags.length > 0 ? `${base} · ${tags.join(" · ")}` : base;
}

export type ExceptionNotice = { kind: PaymentExceptionKind; heading: string; body: string };

/**
 * Checkout guidance for the payer. Partial tells them exactly what remains
 * and that a top-up to the same address completes it; overpaid/late on the
 * receipt reassures them the payment counted and what happens to the excess.
 */
export function checkoutExceptionNotices(state: InvoiceExceptionState): ExceptionNotice[] {
  const notices: ExceptionNotice[] = [];
  const received = formatSats(state.amountReceivedSats);
  const remaining = formatSats(state.amountRemainingSats);
  const excess = formatSats(state.excessSats);
  if (hasException(state, "partial")) {
    notices.push(
      state.merchantStatus === "Invalid"
        ? {
            kind: "partial",
            heading: "Partial payment received",
            body: `The merchant received ${received} sats, but this checkout expired before the remaining ${remaining} sats arrived. Do not send more unless the merchant asks — contact them about the ${received} sats already paid.`,
          }
        : {
            kind: "partial",
            heading: "Partial payment received",
            body: `${received} sats received. Send ${remaining} more sats to complete this payment — a top-up to the same address counts, and paying instantly below covers exactly the remainder.`,
          },
    );
  }
  if (hasException(state, "overpaid")) {
    notices.push({
      kind: "overpaid",
      heading: "Overpaid",
      body: `You paid ${excess} sats more than this invoice. The payment is complete and the excess is recorded on the invoice — ask the merchant about a refund of the difference.`,
    });
  }
  if (hasException(state, "late")) {
    notices.push({
      kind: "late",
      heading: "Paid after expiry",
      body: "Your payment confirmed after this checkout expired. It still counts — the merchant has been credited and the late payment is flagged on the invoice.",
    });
  }
  if (hasException(state, "registration-blocked")) {
    notices.push({
      kind: "registration-blocked",
      heading: "Payment received, registration pending",
      body: "Your sats reached the merchant vault and are recorded on this invoice. Final registration is waiting on the merchant's vault — do not pay again.",
    });
  }
  return notices;
}

/** Merchant-console guidance: what happened and what to do about it. */
export function merchantExceptionNotices(state: InvoiceExceptionState): ExceptionNotice[] {
  const notices: ExceptionNotice[] = [];
  const received = formatSats(state.amountReceivedSats);
  const remaining = formatSats(state.amountRemainingSats);
  const excess = formatSats(state.excessSats);
  if (hasException(state, "partial")) {
    notices.push({
      kind: "partial",
      heading: "Partially paid",
      body: state.merchantStatus === "Invalid"
        ? `${received} sats received, ${remaining} sats never arrived and the invoice expired. The received sats are registered in your vault — refund the customer or agree a top-up and retry the payment watcher from the payment record.`
        : `${received} sats received, ${remaining} sats still owed. The customer can top up to the same vault address or pay the remainder instantly; this invoice settles when the total covers it.`,
    });
  }
  if (hasException(state, "overpaid")) {
    notices.push({
      kind: "overpaid",
      heading: "Overpaid",
      body: `The customer paid ${excess} sats above this invoice. The full received amount is in your vault and the excess is recorded here and in the CSV export — refund the difference if that is your policy.`,
    });
  }
  if (hasException(state, "late")) {
    notices.push({
      kind: "late",
      heading: "Paid late",
      body: "The covering payment confirmed after this invoice expired. It settled normally and is flagged late for your records.",
    });
  }
  if (hasException(state, "registration-blocked")) {
    notices.push({
      kind: "registration-blocked",
      heading: "Registration blocked",
      body: "A claimed deposit cannot be registered yet because an unspent VTXO of the same amount is already in the vault. The sats are in the vault and claimed to this invoice — spend or move the older VTXO, then retry the payment below.",
    });
  }
  return notices;
}
