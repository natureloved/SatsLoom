import { chooseRoute, eligibleRoutes } from "@satsloom/router";
import type { Invoice, LiquidityRoute, Merchant, RouteDecision, RouteQuote, Settlement } from "@satsloom/shared";

export type InvoiceLifecycle =
  | "CREATED"
  | "QUOTED"
  | "PAYMENT_PENDING"
  | "PAYMENT_CONFIRMED"
  | "ROUTE_SELECTED"
  | "SETTLING"
  | "SETTLED"
  | "QUOTE_EXPIRED"
  | "INSUFFICIENT_LIQUIDITY"
  | "SETTLEMENT_FAILED"
  | "FALLBACK_SELECTED"
  | "REFUND_REQUIRED"
  | "REFUNDED";

export type FallbackEvent = {
  fromRouteId: string;
  toRouteId?: string;
  reason: string;
  occurredAt: string;
};

export type InvoiceTimelineEvent = {
  id: string;
  type: string;
  at: string;
  simulation: boolean;
};

/** Outpoint of a Tachi VTXO the merchant can spend to refund an instant payment. */
export type TachiCredit = {
  rail: "tachi-pay-instant" | "tachi-pay-vault";
  fundingTxid: string;
  fundingVout: number;
  vtxoId: string;
  amountSats: string;
};

export type StoreCurrency = "sats" | "USD" | "NGN";

/** Fiat (or sats) price captured when the invoice was created. It does not move after that. */
export type LockedPrice = {
  currency: StoreCurrency;
  /** Major units for USD and NGN (`10.00`), or sats when currency is sats. */
  amount: string;
  amountSats: string;
  /** Price of 1 BTC in `currency`. Null when the invoice is priced in sats. */
  btcPrice: string | null;
  source: string;
  fallback: boolean;
  note?: string;
  lockedAt: string;
};

/** One line of a point-of-sale cart, snapshotted when the invoice is issued. */
export type PosCartLine = {
  itemId: string;
  name: string;
  currency: StoreCurrency;
  /** Price of one, in `currency` (sats, or fiat major units like `10.00`). */
  unitPrice: string;
  quantity: number;
  /** unitPrice × quantity, in `currency`. */
  lineTotal: string;
};

/**
 * The cart behind a POS invoice. Lines keep the name and price they were
 * sold at, so editing or deleting the item later never rewrites the sale.
 * `totals` is the per-currency subtotal; a mixed cart settles in sats.
 */
export type PosCart = {
  lines: PosCartLine[];
  totals: Array<{ currency: StoreCurrency; amount: string }>;
};

export type InvoiceAggregate = {
  invoice: Invoice;
  lifecycle: InvoiceLifecycle;
  decision?: RouteDecision;
  executionStarted: boolean;
  settlement?: Settlement;
  fallbackHistory: FallbackEvent[];
  purpose?: "x402-demo" | "x402-live";
  /** sha256 of the customer checkout token. Never returned by invoice reads. */
  checkoutTokenHash?: string;
  /** Single-use, short-lived codes exchanging for a fresh checkout token
   *  (Xverse app hand-off). Only sha256 hashes are stored. */
  checkoutHandoffs?: Array<{ codeHash: string; expiresAt: string; redeemedAt?: string }>;
  /** Checkout tokens issued by handoff redemption, with expiry. Hashes only. */
  checkoutSessionTokenHashes?: Array<{ tokenHash: string; expiresAt: string }>;
  events?: InvoiceTimelineEvent[];
  /** Sats attributed to this invoice. A shortfall is a partial payment and does not settle. */
  amountReceivedSats?: bigint;
  /** Present once a Tachi payment has credited the merchant, so a refund can spend that VTXO. */
  tachiCredit?: TachiCredit;
  /** Set when the invoice was priced in fiat. The rate stays the one stored here. */
  pricing?: LockedPrice;
  /** Practice invoice. A test payment does not move bitcoin. */
  sandbox?: boolean;
  /** Payment link that created this invoice, when it came from one. */
  paymentLinkId?: string;
  /** Point-of-sale cart that created this invoice, when it came from one. */
  posCart?: PosCart;
  /** Owning merchant store. Absent on pre-accounts invoices: the legacy store. */
  storeId?: string;
};

export type MerchantInvoiceStatus = "New" | "Processing" | "Settled" | "Expired" | "Refunded" | "Invalid";

const PROCESSING_LIFECYCLES: ReadonlySet<InvoiceLifecycle> = new Set([
  "PAYMENT_PENDING",
  "PAYMENT_CONFIRMED",
  "ROUTE_SELECTED",
  "SETTLING",
  "FALLBACK_SELECTED",
]);

function receivedSats(aggregate: InvoiceAggregate): bigint {
  const raw = aggregate.amountReceivedSats as bigint | string | undefined;
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw)) return BigInt(raw);
  return 0n;
}

/**
 * BTCPay-style payment exceptions. They ride alongside the merchant
 * status, they do not replace it: a Settled invoice can be `overpaid`
 * and/or `late`; an unpaid one with some sats in is `partial` (Processing
 * until expiry, then Invalid — the sats are recorded, never dropped).
 */
export type InvoicePaymentException = "partial" | "overpaid" | "late";

export type InvoicePaymentSummary = {
  amountSats: bigint;
  amountReceivedSats: bigint;
  /** Still owed before the invoice can settle. Zero once covered. */
  amountRemainingSats: bigint;
  /** Received above the invoice amount. Zero unless overpaid. */
  excessSats: bigint;
  exceptions: InvoicePaymentException[];
};

/**
 * The one place partial/over/late arithmetic lives, so the watcher, the
 * API views, CSV and the web copy can never disagree about what is owed.
 * `late` is only asserted when the caller knows the covering payment
 * committed after expiry (settlement.late) — an unpaid expired invoice
 * is Expired/Invalid, not "late".
 */
export function invoicePaymentSummary(input: {
  amountSats: bigint;
  amountReceivedSats: bigint;
  late?: boolean;
}): InvoicePaymentSummary {
  const received = input.amountReceivedSats > 0n ? input.amountReceivedSats : 0n;
  const remaining = received >= input.amountSats ? 0n : input.amountSats - received;
  const excess = received > input.amountSats ? received - input.amountSats : 0n;
  const exceptions: InvoicePaymentException[] = [];
  if (received > 0n && received < input.amountSats) exceptions.push("partial");
  if (excess > 0n) exceptions.push("overpaid");
  if (input.late === true && received >= input.amountSats) exceptions.push("late");
  return {
    amountSats: input.amountSats,
    amountReceivedSats: received,
    amountRemainingSats: remaining,
    excessSats: excess,
    exceptions,
  };
}

/** Summary for an aggregate, honouring a caller-known received total (e.g. claimed vault deposits). */
export function aggregatePaymentSummary(
  aggregate: InvoiceAggregate,
  receivedOverride?: bigint,
): InvoicePaymentSummary {
  const stored = receivedSats(aggregate);
  const received = receivedOverride !== undefined && receivedOverride > stored ? receivedOverride : stored;
  return invoicePaymentSummary({
    amountSats: aggregate.invoice.amountSats,
    amountReceivedSats: received,
    late: aggregate.settlement?.late === true,
  });
}

/**
 * BTCPay-style status for the merchant console.
 *
 * Expired is derived from `expiresAt` while the invoice is still unpaid, so a
 * 15-minute invoice becomes Expired without a separate write. A partial
 * receipt (some sats, not the invoice amount) stays Processing until expiry
 * and then becomes Invalid — it is never Settled. A full payment that lands
 * after expiry is still Settled; callers flag it `settlement.late`.
 */
export function merchantInvoiceStatus(
  aggregate: InvoiceAggregate,
  now = Date.now(),
  extras?: { partial?: boolean },
): MerchantInvoiceStatus {
  if (aggregate.lifecycle === "REFUNDED" || aggregate.invoice.status === "refunded") return "Refunded";
  if (aggregate.lifecycle === "SETTLED") return "Settled";
  if (
    aggregate.lifecycle === "SETTLEMENT_FAILED" ||
    aggregate.lifecycle === "INSUFFICIENT_LIQUIDITY" ||
    aggregate.lifecycle === "REFUND_REQUIRED" ||
    aggregate.invoice.status === "failed"
  ) {
    return "Invalid";
  }
  const expired = aggregate.lifecycle === "QUOTE_EXPIRED" || Date.parse(aggregate.invoice.expiresAt) <= now;
  const received = receivedSats(aggregate);
  const partial = extras?.partial === true || (received > 0n && received < aggregate.invoice.amountSats);
  if (partial) return expired ? "Invalid" : "Processing";
  // Covered (exact or overpaid) but not yet settled — e.g. registration
  // still running or blocked. Never New/Expired: money is in.
  if (received >= aggregate.invoice.amountSats && received > 0n) return expired ? "Invalid" : "Processing";
  if (PROCESSING_LIFECYCLES.has(aggregate.lifecycle)) return "Processing";
  if (expired) return "Expired";
  return "New";
}

export type SettlementExecution = {
  txid?: string;
  vtxoId?: string;
  explorerUrl?: string;
  simulation: boolean;
};

export function createInvoiceAggregate(invoice: Invoice): InvoiceAggregate {
  return { invoice, lifecycle: "CREATED", executionStarted: false, fallbackHistory: [] };
}

export function markQuoted(aggregate: InvoiceAggregate): InvoiceAggregate {
  if (aggregate.lifecycle !== "CREATED") return aggregate;
  aggregate.lifecycle = "QUOTED";
  aggregate.invoice.status = "pending";
  return aggregate;
}

export function confirmPayment(aggregate: InvoiceAggregate, now = Date.now()): { aggregate: InvoiceAggregate; idempotent: boolean } {
  if (aggregate.invoice.status === "confirmed") return { aggregate, idempotent: true };
  if (aggregate.lifecycle === "SETTLED") return { aggregate, idempotent: true };
  if (aggregate.invoice.status !== "pending") {
    throw new Error(`Cannot confirm an invoice with status ${aggregate.invoice.status}`);
  }
  if (Date.parse(aggregate.invoice.expiresAt) <= now) {
    aggregate.lifecycle = "QUOTE_EXPIRED";
    throw new Error("Invoice expired before payment confirmation");
  }
  aggregate.invoice.status = "confirmed";
  aggregate.lifecycle = "PAYMENT_CONFIRMED";
  return { aggregate, idempotent: false };
}

export function selectSettlementRoute(
  aggregate: InvoiceAggregate,
  quote: RouteQuote,
  merchant: Merchant,
  now = Date.now(),
): RouteDecision {
  if (aggregate.executionStarted && aggregate.decision) return aggregate.decision;
  if (aggregate.lifecycle === "SETTLED" || aggregate.lifecycle === "REFUNDED") {
    throw new Error("Invoice is already in a terminal state; route selection is closed");
  }
  if (aggregate.lifecycle === "SETTLEMENT_FAILED" || aggregate.lifecycle === "REFUND_REQUIRED") {
    throw new Error("Settlement has a terminal failure state; reconcile it before selecting another route");
  }
  if (aggregate.invoice.status !== "confirmed") throw new Error("Payment must be confirmed before route selection");
  const decision = chooseRoute(aggregate.invoice, quote, merchant, now);
  aggregate.decision = decision;
  aggregate.lifecycle = "ROUTE_SELECTED";
  return decision;
}

/** Only use this error when the adapter can guarantee the failed attempt moved no funds. */
export class RetryableSettlementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryableSettlementError";
  }
}

export async function settleInvoice(
  aggregate: InvoiceAggregate,
  quote: RouteQuote,
  merchant: Merchant,
  execute: (route: LiquidityRoute) => Promise<SettlementExecution>,
  now = Date.now(),
): Promise<{ settlement: Settlement; idempotent: boolean }> {
  if (aggregate.settlement?.status === "settled") return { settlement: aggregate.settlement, idempotent: true };
  if ((aggregate.lifecycle === "SETTLEMENT_FAILED" || aggregate.lifecycle === "REFUND_REQUIRED") && aggregate.settlement) {
    return { settlement: aggregate.settlement, idempotent: true };
  }
  if (aggregate.executionStarted) throw new Error("Settlement is already in progress");
  if (aggregate.invoice.status !== "confirmed") throw new Error("Payment must be confirmed before settlement");
  if (Date.parse(quote.quoteExpiresAt) <= now) {
    aggregate.lifecycle = "QUOTE_EXPIRED";
    throw new Error("Settlement quote expired before execution");
  }

  const initialDecision = aggregate.decision ?? selectSettlementRoute(aggregate, quote, merchant, now);
  const initialRouteId = initialDecision.selectedRouteId;
  let route = quote.routes.find((candidate) => candidate.id === initialRouteId);
  const stillEligible = eligibleRoutes(aggregate.invoice, quote, merchant, now).some((candidate) => candidate.id === route?.id);

  if (!route || !stillEligible) {
    const alternatives = eligibleRoutes(aggregate.invoice, quote, merchant, now);
    if (alternatives.length === 0) {
      aggregate.lifecycle = "REFUND_REQUIRED";
      aggregate.settlement = {
        id: crypto.randomUUID(), invoiceId: aggregate.invoice.id, routeId: initialRouteId,
        status: "refund_required", error: "No eligible fallback route", simulation: true,
      };
      return { settlement: aggregate.settlement, idempotent: false };
    }
    const decision = chooseRoute(aggregate.invoice, quote, merchant, now);
    route = quote.routes.find((candidate) => candidate.id === decision.selectedRouteId)!;
    aggregate.decision = decision;
    aggregate.lifecycle = "FALLBACK_SELECTED";
    aggregate.fallbackHistory.push({
      fromRouteId: initialRouteId,
      toRouteId: route.id,
      reason: `Preferred route ${initialRouteId} became ineligible before execution; selected ${route.id}. ${decision.reason}`,
      occurredAt: new Date(now).toISOString(),
    });
  }

  const attemptedRouteIds = new Set<string>();
  let nextRoute = route;
  while (nextRoute) {
    attemptedRouteIds.add(nextRoute.id);
    aggregate.executionStarted = true;
    aggregate.lifecycle = "SETTLING";
    aggregate.settlement = {
      id: aggregate.settlement?.id ?? crypto.randomUUID(),
      invoiceId: aggregate.invoice.id,
      routeId: nextRoute.id,
      status: aggregate.fallbackHistory.length ? "fallback" : "pending",
      simulation: nextRoute.simulation,
    };

    try {
      const result = await execute(nextRoute);
      aggregate.settlement = { ...aggregate.settlement, ...result, status: "settled" };
      aggregate.lifecycle = "SETTLED";
      aggregate.executionStarted = false;
      return { settlement: aggregate.settlement, idempotent: false };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      aggregate.settlement.status = "failed";
      aggregate.settlement.error = message;
      aggregate.executionStarted = false;

      if (!(error instanceof RetryableSettlementError)) {
        aggregate.lifecycle = "SETTLEMENT_FAILED";
        return { settlement: aggregate.settlement, idempotent: false };
      }

      // The adapter explicitly guaranteed this route did not move funds, so it is safe to try another.
      nextRoute.available = false;
      const alternatives = eligibleRoutes(aggregate.invoice, quote, merchant, now)
        .filter((candidate) => !attemptedRouteIds.has(candidate.id));
      if (alternatives.length === 0) {
        aggregate.lifecycle = "REFUND_REQUIRED";
        aggregate.settlement.status = "refund_required";
        aggregate.settlement.error = `No eligible fallback route after ${nextRoute.id} failed safely: ${message}`;
        return { settlement: aggregate.settlement, idempotent: false };
      }

      const previousRouteId = nextRoute.id;
      const decision = chooseRoute(aggregate.invoice, { ...quote, routes: alternatives }, merchant, now);
      nextRoute = alternatives.find((candidate) => candidate.id === decision.selectedRouteId)!;
      aggregate.decision = decision;
      aggregate.lifecycle = "FALLBACK_SELECTED";
      aggregate.fallbackHistory.push({
        fromRouteId: previousRouteId,
        toRouteId: nextRoute.id,
        reason: `Route ${previousRouteId} reported a safe retryable failure (${message}); selected ${nextRoute.id}. ${decision.reason}`,
        occurredAt: new Date(now).toISOString(),
      });
    }
  }

  throw new Error("Settlement ended without a route result");
}
