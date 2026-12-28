import "dotenv/config";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import {
  aggregatePaymentSummary,
  confirmPayment,
  createInvoiceAggregate,
  markQuoted,
  merchantInvoiceStatus,
  selectSettlementRoute,
  settleInvoice,
  type InvoiceAggregate,
  type LockedPrice,
  type PosCart,
} from "@satsloom/domain";
import {
  InvoiceWatcher,
  PaymentCorrespondence,
  buildLightningRailFromEnv,
  decodeInvoice,
  type PaymentObservation,
  type PaymentRequest,
} from "@satsloom/rails";
import type { Invoice, Merchant, RouteQuote, Settlement } from "@satsloom/shared";
import { jsonSafe } from "@satsloom/shared";
import { checkoutTokenMatches, hashCheckoutToken, newCheckoutToken, presentedCheckoutToken, webhookSimulation } from "./checkout-auth.ts";
import {
  issuePasswordReset,
  resetPasswordWithCode,
  LEGACY_STORE_ID,
  authRateLimited,
  changePassword,
  ensureLegacyStore,
  listStores,
  loadAccounts,
  loginAccount,
  publicAccount,
  publicStore,
  registerAccount,
  renameStore,
  revokeSession,
  storeNameOf,
} from "./accounts.ts";
import {
  getPayInstantGrant,
  listPayInstantGrantAudit,
  listPayInstantGrants,
  loadPayInstantGrants,
  revokePayInstantGrant,
  setPayInstantGrant,
  validateGrantCaps,
} from "./pay-instant-grants.ts";
import { bearerTokenOf, isOperatorAllowanceRoute, resolveAuth, type AuthContext } from "./request-auth.ts";
import {
  PAYOUT_PREPARE_TTL_MS,
  addExtraCredit,
  bindVtxoReservation,
  enabledWebhookEndpoints,
  extraCredits,
  getStoreSettings,
  getWebhookEndpoint,
  loadCommerce,
  markVtxoSpent,
  recordStoreId,
  releaseVtxoReservation,
  reserveVtxo,
  reservedVtxoIds,
  spentVtxoIds,
  webhookEndpointSecret,
} from "./commerce.ts";
import { dedupeCredits, selectCredits } from "./merchant-payout.ts";
import { estimateClientTransferFeeSats, prepareClientTransfer, submitClientTransfer } from "./payout-prepare.ts";
import { deriveMerchantVaultAddress } from "./deposit-registration.ts";
import { postWebhookTarget, validatedEndpointUrl, validatedLegacyWebhookUrl } from "./webhook-target.ts";
import { quoteFiat, registerCommerceRoutes } from "./commerce-routes.ts";
import { webhookPoster } from "./webhook-poster.ts";
import { webhookSignature } from "./webhook-sign.ts";
import { databaseUrl, flushDurableSync, hydrateDurableFiles, pingDurableSync } from "./durable-sync.ts";
import { PersistentStore, type IdempotencyRecord, type WebhookLog, type WebhookOutboxEntry } from "./storage.ts";
import { IdempotencyReservations, type IdempotentOutcome } from "./idempotency.ts";
import { buildInvoiceCsv } from "./invoice-csv.ts";
import { reconcileLightningRequests, restoreLightningRequests, serializeLightningRequest } from "./lightning-requests.ts";
import { WebhookOutbox } from "./webhook-outbox.ts";
import { executeTachiRefund, PAY_VAULT_REFUND_NEEDS_KEY, PAY_VAULT_REFUND_NO_CREDIT } from "./tachi-refund.ts";
import {
  continueTachiFundJob,
  getTachiFundJob,
  isTachiFundEnabled,
  parseFundDepositSats,
  restoreTachiFundJobs,
  startTachiFundJob,
} from "./tachi-fund.ts";
import {
  connectMerchantPublicKey,
  ensureMerchantVault,
  getMerchantVault,
  getMerchantVaultRuntime,
  restoreMerchantVault,
} from "./tachi-merchant-vault.ts";
import { TachiSdkAdapter } from "@satsloom/tachi-adapter";
import {
  getCustomerTopUp,
  getCustomerVaultRuntime,
  getCustomerVault,
  getCustomerVaultSpendable,
  getPayInstantPoolStatus,
  restoreCustomerVault,
  startCustomerVaultTopUp,
} from "./tachi-customer-vault.ts";
import {
  getTachiPayInstantPayment,
  listTachiPayInstantPayments,
  payInstantDemoAllowance,
  payInstantDemoRefusal,
  restoreTachiPayInstantPayments,
  startTachiPayInstantPayment,
  type TachiPayInstantPayment,
} from "./tachi-pay-instant.ts";
import { isPrivateOrLoopbackIp, resolveClientIp } from "./client-ip.ts";
import {
  cancelTachiPayVaultPaymentsForInvoice,
  getTachiPayVaultPayment,
  isTachiPayVaultInFlight,
  listAwaitingMerchantSignature,
  listTachiPayVaultPayments,
  prepareMerchantRegistration,
  recordRegisteredDepositCredits,
  restoreTachiPayVaultPayments,
  retryTachiPayVaultPayment,
  settleAlreadyRegistered,
  startTachiPayVaultPayment,
  submitMerchantRegistration,
  tachiPayVaultDeadlineMs,
  type PublicTachiPayVaultPayment,
} from "./tachi-pay-vault.ts";

export { PersistentStore } from "./storage.ts";
export type { IdempotencyRecord, StoreData, WebhookLog } from "./storage.ts";

export const app = Fastify({
  logger: process.env.NODE_ENV !== "test",
  // On Vercel the platform overwrites X-Forwarded-For with the client
  // IP, so forwarded headers are trustworthy there. On Render (and
  // anywhere else) only honour them when the socket peer is our own
  // private proxy hop; a public caller connecting directly cannot
  // spoof request.ip. Auth rate limiting does not rely on request.ip
  // at all: it resolves candidate + connecting IPs in client-ip.ts,
  // because the Vercel-rewrite -> Render chain needs both.
  trustProxy: process.env.VERCEL === "1"
    ? true
    : (address: string) => isPrivateOrLoopbackIp(address),
  bodyLimit: 64 * 1024,
});

const mode = "live" as const;
const demoMode = process.env.SATSLOOM_DEMO_MODE === "true" ||
  (process.env.SATSLOOM_DEMO_MODE !== "false" && process.env.NODE_ENV !== "production");
const adminToken = process.env.SATSLOOM_ADMIN_TOKEN ?? "";
const proofSecret = process.env.SATSLOOM_PROOF_SECRET ?? (process.env.NODE_ENV === "production" ? "" : randomBytes(32).toString("hex"));
const defaultStoreFile = fileURLToPath(new URL("../data/satsloom.json", import.meta.url));
const storeFile = process.env.NODE_ENV === "test"
  ? undefined
  : process.env.SATSLOOM_DATA_FILE ?? (process.env.VERCEL === "1" ? undefined : defaultStoreFile);
// Postgres, when configured, is the copy that survives a free-host restart.
// Hydrate the data directory before the JSON store and the vault files are read.
if (databaseUrl()) {
  await hydrateDurableFiles();
  // Accounts and commerce state load at module import, before hydration
  // rewrites their files from Postgres; reload so the restored documents
  // are what this process serves (and later persists) instead of the
  // pre-hydration snapshot.
  loadAccounts();
  loadCommerce();
  loadPayInstantGrants();
}
const store = new PersistentStore(storeFile);
const loaded = store.load();

/* ------------------------------------------------------------- rail selection */
/**
 * Live payments become available as soon as a node is configured; the simulation routes stay
 * available behind demo mode. Both live side by side, and every response envelope states which
 * rail produced it, so a caller cannot be confused about whether real value moved.
 */
let resolvedRail;
try {
  resolvedRail = buildLightningRailFromEnv();
} catch (error) {
  // A strictly-configured but broken node takes the live routes offline loudly, not the whole
  // API: the demo/simulation surface keeps working and live routes report 503 with the reason.
  resolvedRail = {
    source: "fixture" as const,
    rail: buildLightningRailFromEnv({ ...process.env, SATSLOOM_RAIL: "fixture" }).rail,
    fellBack: true,
    fallbackReason: (error as Error).message,
  };
}
const activeRail = resolvedRail.rail;
const railConfigError = resolvedRail.fellBack ? resolvedRail.fallbackReason : undefined;
const railUnavailable = () => railConfigError !== undefined || resolvedRail.source !== "lnd";
/** Payment requests keyed by payment hash, so the watcher can re-check without a database. */
const paymentRequests = new Map<string, PaymentRequest>();
/**
 * Both directions of the hash <-> invoice correspondence, so the credit path (arriving keyed by
 * payment hash) and the read path (arriving keyed by invoice id) each resolve to the other side
 * with a plain call. A single-direction map here is a silent credit blocker, which is exactly
 * the bug this type exists to prevent.
 */
const correspondence = new PaymentCorrespondence();
/**
 * Macaroon -> invoice id for live x402 challenges. Written only when a real payment is
 * credited, so an entry here is evidence that value actually moved.
 */
const liveMacaroons = new Map<string, string>();
const watcher = new InvoiceWatcher({
  rail: activeRail,
  onChange: (observation: PaymentObservation) => onRailObservation(observation),
  onError: (error, context) => {
    app.log?.warn?.({ err: error, railRequestId: context.railRequestId, failures: context.consecutiveFailures },
      "lightning rail observation failed");
  },
});

const storeName = (process.env.SATSLOOM_STORE_NAME ?? "SatsLoom").trim().slice(0, 80) || "SatsLoom";
const merchant: Merchant = {
  id: "merchant-demo",
  name: storeName,
  settlementPolicy: {
    maxFeeSats: 1_000n,
    maxSettlementSeconds: 600,
    feeWeight: 0.2,
    latencyWeight: 0.35,
    exitRiskWeight: 0.35,
    liquidityPenalty: 0.1,
  },
};

// Pre-accounts data belongs to the legacy store, owned by the operator.
ensureLegacyStore(storeName);

const aggregates: Map<string, InvoiceAggregate> = loaded.aggregates;
const quotes: Map<string, RouteQuote> = loaded.quotes;
const transactions: Map<string, Settlement> = loaded.transactions;
const refunds: Map<string, any> = loaded.refunds;
const payouts: Map<string, any> = loaded.payouts;
const webhookUrls = loaded.webhookUrls;
const webhookLogs: WebhookLog[] = loaded.webhookLogs;
const idempotencyRecords = loaded.idempotencyRecords;
const settlementJobs = new Map<string, Promise<Awaited<ReturnType<typeof settleInvoice>>>>();
const eventClients = new Map<string, Set<any>>();
const liquidity = {
  vtxoSats: 100_000n,
  providerSats: 250_000n,
  onchainSats: 1_000_000n,
  reservedSats: loaded.reservedLiquiditySats,
};
const maximumBitcoinSats = 21_000_000n * 100_000_000n;
/**
 * Reliability state persisted in the store document: Lightning requests so a
 * restart restores their watches, and the webhook outbox so deliveries
 * survive restarts and receiver outages.
 */
const lightningRequests = loaded.lightningRequests;
const webhookOutbox = new WebhookOutbox(loaded.webhookOutbox);
const reliability = { lightningRequests, webhookOutbox: webhookOutbox.entries };
const restoredLightning = restoreLightningRequests(lightningRequests.values(), paymentRequests, correspondence);
for (const { invoiceId, request } of restoredLightning) {
  // A credited x402 challenge keeps its macaroon across restarts too.
  if (aggregates.get(invoiceId)?.purpose === "x402-live" && payouts.has(invoiceId)) {
    liveMacaroons.set(`m_${invoiceId.slice(0, 8)}_${request.paymentHash.slice(0, 12)}`, invoiceId);
  }
}

function persist() {
  store.saveDebounced(
    aggregates,
    quotes,
    transactions,
    refunds,
    payouts,
    webhookLogs,
    webhookUrls,
    idempotencyRecords,
    liquidity.reservedSats,
    reliability,
  );
}

/** Flush now, for state a crash must not lose (Lightning requests, webhook outbox). */
function persistNow() {
  store.flush(aggregates, quotes, transactions, refunds, payouts, webhookLogs, webhookUrls, idempotencyRecords, liquidity.reservedSats, reliability);
}

/** Record a live Lightning request durably, then watch it. */
function registerLightningRequest(invoiceId: string, paymentRequest: PaymentRequest) {
  paymentRequests.set(paymentRequest.paymentHash, paymentRequest);
  correspondence.link(paymentRequest.paymentHash, invoiceId);
  lightningRequests.set(paymentRequest.paymentHash, serializeLightningRequest(invoiceId, paymentRequest));
  persistNow();
  watcher.watch({ railRequestId: paymentRequest.paymentHash, expiresAt: paymentRequest.expiresAt, invoiceId });
}

const envelope = (requestId: string, data: unknown, extra: Record<string, unknown> = {}) => ({
  requestId,
  mode,
  demo: demoMode,
  ...extra,
  data: jsonSafe(data),
});

/** Rail facts that must never be asserted by a caller. */
const railSummary = () => {
  const descriptor = activeRail.describe();
  return {
    rail: descriptor.id,
    kind: descriptor.kind,
    network: descriptor.network,
    mode: descriptor.mode,
    live: descriptor.live,
    verified: descriptor.verified,
    custody: descriptor.custody,
    note: descriptor.note,
  };
};

/**
 * The one place a real settlement is credited.
 *
 * Deliberately narrow: the watcher reports an observation, this turns it into a verified
 * preimage-backed payment record, and it refuses anything that does not hash to the committed
 * payment hash. It never invents money, and a second call with the same preimage is a no-op.
 *
 * The credit decision uses the observation already received. Re-querying the
 * node for it would let a transient lookup failure discard a payment the
 * watcher had just observed settled — and the watcher had already stopped
 * watching. Returns false when credit processing failed transiently, so the
 * watcher keeps the target and reports it again on the next poll.
 */
async function onRailObservation(observation: PaymentObservation): Promise<boolean> {
  const paymentHash = observation.paymentHash.toLowerCase();
  const request = paymentRequests.get(paymentHash);
  if (!request) return true; // somebody else's invoice: not ours to credit
  if (observation.state !== "paid") return true;
  const invoiceId = correspondence.invoiceIdFor(paymentHash);
  if (!invoiceId) return true;
  const aggregate = aggregates.get(invoiceId);
  if (!aggregate || aggregate.lifecycle === "SETTLED") return true;

  let verdict = activeRail.creditObserved(request, observation);
  if (!verdict.credited && verdict.reason !== "duplicate") {
    // The supplied observation could not credit (e.g. no preimage revealed
    // yet). One fresh read may carry what it lacked; a failure here is
    // transient until proven otherwise, so keep watching rather than drop
    // an observed paid payment.
    try {
      verdict = await activeRail.credit(request);
    } catch (error) {
      app.log?.warn?.({ err: error, invoiceId }, "settlement credit lookup failed; keeping the watch");
      return false;
    }
  }
  if (!verdict.credited) {
    const transient = verdict.reason === "not_paid"
      || verdict.reason === "unknown_state"
      || verdict.reason === "missing_preimage"
      || verdict.reason === "underpaid";
    app.log?.warn?.({ reason: verdict.reason, detail: verdict.detail, invoiceId, transient }, "settlement refused by the credit path");
    return !transient;
  }
  // The invoice state machine owns the lifecycle; this only records the verified payment.
  try {
    confirmPayment(aggregate);
  } catch {
    // already confirmed, or expired: recording it as verified payment is still correct.
  }
  aggregate.invoice.status = "confirmed";
  aggregate.lifecycle = "PAYMENT_CONFIRMED";
  const received = {
    invoiceId,
    paymentHash,
    preimage: verdict.preimage,
    amountMsat: verdict.amountMsat,
    surplusMsat: verdict.surplusMsat,
    settledAt: verdict.settledAt,
    rail: request.rail,
    network: request.network,
    mode: request.mode,
    verified: true,
    simulation: false,
  };
  payouts.set(invoiceId, { ...received, id: crypto.randomUUID(), storeId: aggregateStoreId(aggregate), amountSats: verdict.amountMsat / 1000n, status: "credited", createdAt: new Date(verdict.settledAt * 1000).toISOString(), verification: "preimage-sha256" });
  // A live x402 challenge is settled: bind a macaroon to it so a retry carrying the preimage can
  // unlock the resource. The macaroon is only issued after credit, so possession of it implies a
  // payment this node actually verified.
  if (aggregates.get(invoiceId)?.purpose === "x402-live") {
    liveMacaroons.set(`m_${invoiceId.slice(0, 8)}_${paymentHash.slice(0, 12)}`, invoiceId);
  }
  publishInvoiceEvent(invoiceId, "payment.received", received);
  persist();
  app.log?.info?.(received, "real lightning payment credited");
  return true;
}

/**
 * Credits a committed Tachi payment as a settled invoice.
 *
 * The lifecycle ends at SETTLED so merchant revenue includes it. The payment
 * is a settlement, not a payout: nothing is written to the payout ledger.
 * A second call is a no-op. If the invoice had already expired, the payment
 * is still settled (the sats arrived) and flagged `late`.
 */
function markTachiInvoiceSettled(
  aggregate: InvoiceAggregate,
  settlement: { routeId: string; txid: string; vtxoId: string; explorerUrl: string; bitcoinExplorerUrl?: string },
  credit: { rail: "tachi-pay-instant" | "tachi-pay-vault"; fundingTxid: string; fundingVout: number; vtxoId: string; amountSats?: bigint } | null,
  accounting?: { amountReceivedSats?: bigint; late?: boolean },
) {
  if (aggregate.lifecycle === "SETTLED" || aggregate.lifecycle === "REFUNDED") return;
  const late = accounting?.late === true
    || (Number.isFinite(Date.parse(aggregate.invoice.expiresAt)) && Date.parse(aggregate.invoice.expiresAt) <= Date.now());
  // What actually arrived, which may exceed the invoice (overpayment) or
  // combine a partial vault deposit with an instant remainder. Never
  // rewound to the invoice amount: the excess stays on the record.
  const received = accounting?.amountReceivedSats !== undefined && accounting.amountReceivedSats > aggregate.invoice.amountSats
    ? accounting.amountReceivedSats
    : aggregate.invoice.amountSats;
  const excess = received > aggregate.invoice.amountSats ? received - aggregate.invoice.amountSats : 0n;
  try {
    confirmPayment(aggregate);
  } catch (error) {
    app.log?.warn?.({ err: error, invoiceId: aggregate.invoice.id }, "confirmPayment failed after a committed Tachi payment; settling because the sats are already in the merchant vault");
    aggregate.invoice.status = "confirmed";
  }
  aggregate.lifecycle = "SETTLED";
  aggregate.invoice.status = "confirmed";
  aggregate.amountReceivedSats = received;
  aggregate.settlement = {
    id: aggregate.settlement?.id ?? crypto.randomUUID(),
    invoiceId: aggregate.invoice.id,
    routeId: settlement.routeId,
    status: "settled",
    txid: settlement.txid,
    vtxoId: settlement.vtxoId,
    explorerUrl: settlement.explorerUrl,
    bitcoinExplorerUrl: settlement.bitcoinExplorerUrl,
    simulation: false,
    late,
    amountReceivedSats: received.toString(),
    excessSats: excess.toString(),
  };
  if (credit?.fundingTxid && credit.vtxoId) {
    aggregate.tachiCredit = {
      rail: credit.rail,
      fundingTxid: credit.fundingTxid,
      fundingVout: credit.fundingVout,
      vtxoId: credit.vtxoId,
      amountSats: (credit.amountSats ?? aggregate.invoice.amountSats).toString(),
    };
  }
  if (settlement.txid) transactions.set(settlement.txid, aggregate.settlement);
  publishInvoiceEvent(aggregate.invoice.id, "invoice.settled", {
    invoiceId: aggregate.invoice.id,
    amountSats: aggregate.invoice.amountSats.toString(),
    orderId: aggregate.invoice.orderId,
    routeId: settlement.routeId,
    txid: settlement.txid,
    vtxoId: settlement.vtxoId,
    explorerUrl: settlement.explorerUrl,
    bitcoinExplorerUrl: settlement.bitcoinExplorerUrl,
    late,
    amountReceivedSats: received.toString(),
    excessSats: excess.toString(),
    exceptions: [
      ...(excess > 0n ? ["overpaid"] : []),
      ...(late ? ["late"] : []),
    ],
    verified: true,
    simulation: false,
  });
}

/**
 * The one place a pay-to-vault settlement is credited — the Tachi counterpart
 * to onRailObservation. The watcher reports a registered deposit, this turns
 * it into a settled invoice with the registration as its settlement
 * evidence. It never invents money: the VTXO id and broadcast hash come from
 * the adapter's registerDeposit, and the invoice is only settled once they
 * exist. A second call for the same payment is a no-op.
 */
async function onTachiPayVaultSettled(payment: PublicTachiPayVaultPayment) {
  const aggregate = aggregates.get(payment.invoiceId);
  if (!aggregate) {
    app.log?.warn?.({ paymentId: payment.id, invoiceId: payment.invoiceId }, "pay-to-vault settled for an unknown invoice; settlement recorded on the payment only");
    return;
  }
  if (!payment.registration) {
    throw new Error(`pay-to-vault payment ${payment.id} has no registration; it cannot settle invoice ${payment.invoiceId}`);
  }
  markTachiInvoiceSettled(aggregate, {
    routeId: "tachi-pay-vault",
    txid: payment.registration.broadcastHash,
    vtxoId: payment.registration.vtxoId,
    explorerUrl: payment.registration.explorerUrl,
    bitcoinExplorerUrl: payment.deposit?.bitcoinExplorerUrl,
  }, (() => {
    // Every registered deposit is a spendable extra credit (recorded at
    // registration; repeated here so a payment registered before that
    // recording existed is backfilled at settlement). The largest one
    // is additionally the invoice's recorded credit — the refund
    // preference and rail marker — and selection dedupes by VTXO id so
    // it is never counted twice. Recording only the largest orphaned
    // every other deposit VTXO from refund/payout selection.
    recordRegisteredDepositCredits(payment);
    const registered = payment.deposits
      .filter((deposit) => deposit.registration && deposit.vout != null)
      .sort((a, b) => (BigInt(b.amountSats) > BigInt(a.amountSats) ? 1 : -1))[0];
    return registered ? {
      rail: "tachi-pay-vault" as const,
      fundingTxid: registered.txid,
      fundingVout: registered.vout!,
      vtxoId: registered.registration!.vtxoId,
      amountSats: BigInt(registered.amountSats),
    } : null;
  })(), {
    amountReceivedSats: BigInt(payment.amountReceivedSats),
    late: payment.late,
  });
  persist();
  app.log?.info?.({ invoiceId: payment.invoiceId, paymentId: payment.id, vtxoId: payment.registration.vtxoId }, "pay-to-vault invoice settled into merchant vault");
}

/**
 * Keeps the invoice record current while a pay-to-vault payment is partial,
 * overpaid-but-registering, or registration-blocked: amount received moves
 * with every claimed deposit, the merchant status derives from it, and an
 * `invoice.payment_exception` event (SSE + webhook) fires on each change so
 * the merchant learns about a partial without polling. Received never
 * rewinds.
 */
async function onTachiPayVaultUpdate(payment: PublicTachiPayVaultPayment) {
  const aggregate = aggregates.get(payment.invoiceId);
  if (!aggregate || aggregate.lifecycle === "SETTLED" || aggregate.lifecycle === "REFUNDED") return;
  const received = BigInt(payment.amountReceivedSats);
  const previous = aggregate.amountReceivedSats ?? 0n;
  if (received > previous) aggregate.amountReceivedSats = received;
  if (received > 0n && aggregate.lifecycle !== "PAYMENT_CONFIRMED") {
    aggregate.lifecycle = "PAYMENT_PENDING";
  }
  publishInvoiceEvent(aggregate.invoice.id, "invoice.payment_exception", {
    invoiceId: aggregate.invoice.id,
    paymentId: payment.id,
    rail: "tachi-pay-vault",
    status: payment.status,
    amountSats: payment.amountSats,
    amountReceivedSats: payment.amountReceivedSats,
    amountRemainingSats: payment.amountRemainingSats,
    excessSats: payment.excessSats,
    exceptions: payment.exceptions,
    deposits: payment.deposits.map((deposit) => ({
      txid: deposit.txid,
      amountSats: deposit.amountSats,
      bitcoinExplorerUrl: deposit.bitcoinExplorerUrl,
      vtxoId: deposit.registration?.vtxoId,
    })),
    error: payment.error,
    verified: true,
    simulation: false,
  });
  persist();
}

const tachiPayVaultHandlers = { onSettled: onTachiPayVaultSettled, onUpdate: onTachiPayVaultUpdate };

/**
 * The instant-payment twin of onTachiPayVaultSettled. The transfer is the
 * settlement evidence here: its hash and the merchant VTXO id come from the
 * adapter's transferToMerchantVault, and the invoice is only confirmed once
 * the daemon has reported the transfer committed. A second call for the same
 * payment is a no-op (the invoice is already confirmed and the settlement
 * already recorded). There is no L1 deposit on this leg, so no deposit txid
 * is recorded.
 */
async function onTachiPayInstantSettled(payment: TachiPayInstantPayment) {
  const aggregate = aggregates.get(payment.invoiceId);
  if (!aggregate) {
    app.log?.warn?.({ paymentId: payment.id, invoiceId: payment.invoiceId }, "instant payment settled for an unknown invoice; settlement recorded on the payment only");
    return;
  }
  if (!payment.transfer) {
    throw new Error(`instant payment ${payment.id} has no transfer; it cannot settle invoice ${payment.invoiceId}`);
  }
  // The payment output is vout 0 (recipient, then change). That outpoint is
  // what a later refund spends. The merchant VTXO is owned by the merchant's
  // x-only key, so the merchant adapter can sign the return transfer.
  // A partial vault deposit may already cover part of this invoice; the
  // instant payment covers the remainder, so received is the sum. The
  // vault watcher is cancelled so a stray top-up cannot double-settle.
  const priorReceived = aggregate.amountReceivedSats ?? 0n;
  markTachiInvoiceSettled(aggregate, {
    routeId: "tachi-pay-instant",
    txid: payment.transfer.hash,
    vtxoId: payment.transfer.merchantVtxoId,
    explorerUrl: payment.transfer.explorerUrl,
  }, {
    rail: "tachi-pay-instant",
    fundingTxid: payment.transfer.hash,
    fundingVout: 0,
    vtxoId: payment.transfer.merchantVtxoId,
    amountSats: BigInt(payment.amountSats),
  }, {
    amountReceivedSats: priorReceived + BigInt(payment.amountSats),
  });
  // The partial deposit VTXO is spendable alongside the instant
  // remainder VTXO: it was recorded as an extra credit at registration,
  // and is repeated here for deposits registered before that recording
  // existed. Without it the partial was orphaned from selection.
  for (const vaultPayment of listTachiPayVaultPayments()) {
    if (vaultPayment.invoiceId === aggregate.invoice.id) {
      recordRegisteredDepositCredits(vaultPayment);
    }
  }
  cancelTachiPayVaultPaymentsForInvoice(
    aggregate.invoice.id,
    "Invoice settled instantly for the remaining amount; this watcher stopped claiming deposits. Any deposit already claimed stays recorded on this payment.",
  );
  persist();
  app.log?.info?.({ invoiceId: payment.invoiceId, paymentId: payment.id, vtxoId: payment.transfer.merchantVtxoId, epoch: payment.transfer.epoch }, "instant payment settled into merchant vault");
}

export function isValidAdminToken(providedToken: string | undefined, expectedToken = adminToken): boolean {
  if (!expectedToken || !providedToken) return false;
  const provided = Buffer.from(providedToken);
  const expected = Buffer.from(expectedToken);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function bearerToken(request: any): string | undefined {
  const authorization = typeof request.headers.authorization === "string" ? request.headers.authorization : "";
  return authorization.match(/^Bearer\s+(.+)$/i)?.[1];
}

function requireAdmin(request: any, reply: any): boolean {
  if (!adminToken) {
    reply.code(503).send(envelope(request.id, null, { error: "Administrative API is disabled: configure SATSLOOM_ADMIN_TOKEN" }));
    return false;
  }
  if (!isValidAdminToken(bearerToken(request))) {
    reply.code(401).header("www-authenticate", "Bearer").send(envelope(request.id, null, { error: "A valid administrative Bearer token is required" }));
    return false;
  }
  return true;
}

/** Auth context the preHandler resolved for this request. */
function authOf(request: any): AuthContext {
  return (request.auth as AuthContext | undefined) ?? { kind: "none", storeId: null };
}

/** The store an invoice belongs to; pre-accounts invoices are legacy. */
function aggregateStoreId(aggregate: InvoiceAggregate): string {
  return aggregate.storeId || LEGACY_STORE_ID;
}

function storeDisplayName(storeId: string): string {
  return storeId === LEGACY_STORE_ID ? merchant.name : storeNameOf(storeId, merchant.name);
}

/**
 * Operator-only routes (fund flow, customer-vault top-up, live liquidity):
 * the admin token, or the test environment's existing bypass. A signed-in
 * merchant gets an honest 403 — their store is not the operator's.
 */
function requireOperator(request: any, reply: any): boolean {
  if (process.env.NODE_ENV === "test") return true;
  if (authOf(request).kind === "admin") return true;
  if (authOf(request).kind === "session" || authOf(request).kind === "apiKey") {
    reply.code(403).send(envelope(request.id, null, { error: "That is operator-only. It is not part of a merchant store." }));
    return false;
  }
  return requireAdmin(request, reply);
}

/**
 * Operator-only allowance grants: the operator token, or the local
 * demo. Unlike requireOperator there is no test bypass and a signed-in
 * merchant is refused outright — a store must never raise its own cap.
 */
function requireOperatorStrict(request: any, reply: any): boolean {
  if (authOf(request).kind === "admin") return true;
  if (demoMode && authOf(request).kind === "demo") return true;
  if (authOf(request).kind === "session" || authOf(request).kind === "apiKey") {
    reply.code(403).send(envelope(request.id, null, { error: "Only the operator can change instant allowances. A store cannot raise its own cap." }));
    return false;
  }
  return requireAdmin(request, reply);
}

/** 404 when a merchant caller reaches for another store's invoice. */
function invoiceForMerchant(request: any, reply: any, invoiceId: string): InvoiceAggregate | null {
  const aggregate = aggregates.get(invoiceId);
  const auth = authOf(request);
  if (!aggregate || (auth.storeId && aggregateStoreId(aggregate) !== auth.storeId)) {
    reply.code(404).send(envelope(request.id, null, { error: "invoice not found" }));
    return null;
  }
  return aggregate;
}

/**
 * A checkout credential is the invoice's original checkout token or an
 * unexpired session token issued by redeeming a single-use handoff code
 * (the Xverse app hand-off never carries the original token through a
 * third-party URL; it carries a 5-minute code exchanged in-app).
 */
function checkoutCredentialMatches(aggregate: InvoiceAggregate | undefined, token: string | null): boolean {
  if (!aggregate || !token) return false;
  if (checkoutTokenMatches(aggregate.checkoutTokenHash, token)) return true;
  const now = Date.now();
  return (aggregate.checkoutSessionTokenHashes ?? []).some(
    (session) => Date.parse(session.expiresAt) > now && checkoutTokenMatches(session.tokenHash, token),
  );
}

/**
 * Paying one invoice needs that invoice's checkout token, or the operator
 * token. The checkout token cannot list invoices, refund, or move any other
 * invoice. Demo mode (local) still allows the pay routes without a token so
 * the existing operator tooling keeps working; production does not.
 */
function authorizeInvoicePayer(request: any, reply: any, invoiceId: string): boolean {
  if (process.env.NODE_ENV === "test") return true;
  const token = presentedCheckoutToken(typeof request.headers.authorization === "string" ? request.headers.authorization : undefined);
  if (checkoutCredentialMatches(aggregates.get(invoiceId), token)) return true;
  if (adminToken && isValidAdminToken(bearerToken(request))) return true;
  const auth = authOf(request);
  const aggregate = aggregates.get(invoiceId);
  if (auth.kind === "session" && aggregate && aggregateStoreId(aggregate) === auth.storeId) return true;
  if (demoMode && auth.kind === "demo") return true;
  reply.code(401).header("www-authenticate", "Checkout").send(envelope(request.id, null, {
    error: "A checkout token for this invoice is required (Authorization: Checkout <token>).",
  }));
  return false;
}

function customerPayInvoiceId(request: any): string | null {
  if (request.method !== "POST") return null;
  const routePath = request.routeOptions?.url ?? "";
  const pay = routePath === "/api/tachi/invoices/:id/pay-instant"
    || routePath === "/api/tachi/invoices/:id/pay-vault"
    || routePath === "/api/tachi/invoices/:id/pay-vault/:paymentId/retry"
    || routePath === "/api/invoices/:id/test-pay";
  if (!pay || typeof request.params?.id !== "string") return null;
  return request.params.id;
}

/**
 * Simulation-only routes require demo mode. In production (demo mode off)
 * they answer 503: a fake payment, a fake settlement, a fake refund, a
 * fake payout, or a signed demo receipt must never be issuable from the
 * live site. Real routes — creating an invoice, opening a checkout
 * session, and the Tachi settlement routes — are not gated here; they work
 * whenever the server is live-configured.
 */
function requireSimulation(request: any, reply: any): boolean {
  if (demoMode) return true;
  reply.code(503).send(envelope(request.id, null, { error: "Live payment execution is not configured; simulated payment endpoints are disabled" }));
  return false;
}

function signDemoReceipt(invoiceId: string, expiresAt: string): string {
  const payload = Buffer.from(JSON.stringify({ v: 1, invoiceId, expiresAt, simulation: true })).toString("base64url");
  const signature = createHmac("sha256", proofSecret).update(payload).digest("base64url");
  return `SatsLoom-Demo ${payload}.${signature}`;
}

function verifyDemoReceipt(authorization: string): { invoiceId: string; expiresAt: string } | null {
  if (!proofSecret) return null;
  const match = authorization.match(/^SatsLoom-Demo\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/);
  if (!match) return null;
  const [, payload, providedSignature] = match;
  const expectedSignature = createHmac("sha256", proofSecret).update(payload).digest();
  const actualSignature = Buffer.from(providedSignature, "base64url");
  if (actualSignature.length !== expectedSignature.length || !timingSafeEqual(actualSignature, expectedSignature)) return null;
  try {
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (decoded.v !== 1 || decoded.simulation !== true || typeof decoded.invoiceId !== "string" || typeof decoded.expiresAt !== "string") return null;
    if (!Number.isFinite(Date.parse(decoded.expiresAt)) || Date.parse(decoded.expiresAt) <= Date.now()) return null;
    return { invoiceId: decoded.invoiceId, expiresAt: decoded.expiresAt };
  } catch {
    return null;
  }
}

function parseSats(value: unknown): bigint | null {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") return null;
  if (typeof value === "number" && (!Number.isSafeInteger(value) || value <= 0)) return null;
  if (typeof value === "string" && !/^\d+$/.test(value.trim())) return null;
  try {
    const amount = BigInt(value);
    return amount > 0n && amount <= maximumBitcoinSats ? amount : null;
  } catch {
    return null;
  }
}

function allowedBrowserOrigin(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  const configured = process.env.WEB_ORIGIN;
  if (configured) return origin === configured ? origin : undefined;
  return /^https?:\/\/(localhost|127\.0\.0\.1):(5173|5174)$/.test(origin) ? origin : undefined;
}

function rateLimitBucketsKey(request: any): string {
  return `${request.ip ?? "unknown"}:${request.routeOptions?.url ?? request.url.split("?")[0]}`;
}
const rateLimitBuckets = new Map<string, { startedAt: number; count: number }>();
function rateLimited(request: any, reply: any, limit: number, windowMs = 60_000): boolean {
  if (process.env.NODE_ENV === "test") return false;
  const now = Date.now();
  const key = rateLimitBucketsKey(request);
  let bucket = rateLimitBuckets.get(key);
  if (!bucket || now - bucket.startedAt >= windowMs) {
    bucket = { startedAt: now, count: 0 };
    rateLimitBuckets.set(key, bucket);
  }
  bucket.count += 1;
  if (rateLimitBuckets.size > 5_000) {
    for (const [bucketKey, value] of rateLimitBuckets) {
      if (now - value.startedAt >= windowMs) rateLimitBuckets.delete(bucketKey);
    }
  }
  if (bucket.count <= limit) return false;
  reply.header("retry-after", String(Math.max(1, Math.ceil((windowMs - (now - bucket.startedAt)) / 1000))));
  reply.code(429).send(envelope(request.id, null, { error: "Rate limit exceeded; retry later" }));
  return true;
}

function idempotencyInput(request: any): { key: string; hash: string } | null {
  const supplied = request.headers["idempotency-key"] ?? request.headers["x-idempotency-key"];
  if (typeof supplied !== "string" || supplied.length < 8 || supplied.length > 200 || !/^[A-Za-z0-9._:-]+$/.test(supplied)) return null;
  return {
    key: supplied,
    hash: createHash("sha256").update(JSON.stringify(request.body ?? {})).digest("hex"),
  };
}

function hasInvalidIdempotencyKey(request: any): boolean {
  const supplied = request.headers["idempotency-key"] ?? request.headers["x-idempotency-key"];
  return supplied !== undefined && idempotencyInput(request) === null;
}

function cachedIdempotentResponse(scope: string, request: any): { response?: unknown; conflict: boolean } {
  const input = idempotencyInput(request);
  if (!input) return { conflict: false };
  const record = idempotencyRecords.get(`${scope}:${input.key}`);
  if (!record) return { conflict: false };
  if (!Number.isFinite(Date.parse(record.createdAt)) || Date.now() - Date.parse(record.createdAt) > 24 * 60 * 60_000) {
    idempotencyRecords.delete(`${scope}:${input.key}`);
    return { conflict: false };
  }
  if (record.requestHash && record.requestHash !== input.hash) return { conflict: true };
  return { response: record.response, conflict: false };
}

function rememberIdempotentResponse(scope: string, request: any, response: unknown) {
  const input = idempotencyInput(request);
  if (!input) return;
  idempotencyRecords.set(`${scope}:${input.key}`, {
    scope,
    requestHash: input.hash,
    response: jsonSafe(response),
    createdAt: new Date().toISOString(),
  });
  if (idempotencyRecords.size > 10_000) {
    const cutoff = Date.now() - 24 * 60 * 60_000;
    for (const [key, record] of idempotencyRecords) {
      if (Date.parse(record.createdAt) < cutoff) idempotencyRecords.delete(key);
      if (idempotencyRecords.size <= 10_000) break;
    }
  }
  persist();
}

const idempotencyReservations = new IdempotencyReservations();

/**
 * Idempotent creation with the key reserved synchronously before any await:
 * concurrent duplicates join the one in-flight creation and receive its
 * outcome (the sequential-replay semantics), a different body conflicts, and
 * a failed creation is not remembered, so a later retry can succeed.
 */
async function withIdempotency(
  scope: string,
  request: any,
  produce: () => Promise<IdempotentOutcome>,
): Promise<IdempotentOutcome> {
  const input = idempotencyInput(request);
  if (!input) return produce();
  const cached = cachedIdempotentResponse(scope, request);
  if (cached.conflict) {
    return { status: 409, body: envelope(request.id, null, { error: "Idempotency-Key was already used with a different request body" }), remember: false };
  }
  if (cached.response) {
    return { status: 200, body: { ...(cached.response as Record<string, unknown>), requestId: request.id }, remember: false };
  }
  const outcome = await idempotencyReservations.run(
    `${scope}:${input.key}`,
    input.hash,
    produce,
    (result) => rememberIdempotentResponse(scope, request, result.body),
  );
  if (outcome === "conflict") {
    return { status: 409, body: envelope(request.id, null, { error: "Idempotency-Key was already used with a different request body" }), remember: false };
  }
  // Joiners and the originator share the outcome; each keeps its own requestId.
  if (outcome.body && typeof outcome.body === "object" && "requestId" in outcome.body) {
    return { ...outcome, body: { ...(outcome.body as Record<string, unknown>), requestId: request.id } };
  }
  return outcome;
}

/**
 * Legacy env-gated destination (store settings webhookUrl / per-invoice
 * webhookUrl): HTTPS, no IP/localhost names, an exact origin match in
 * SATSLOOM_WEBHOOK_ALLOWED_ORIGINS, and SATSLOOM_WEBHOOK_SECRET set.
 * Merchant webhook endpoints (commerce.ts) are the self-serve replacement
 * and need none of this; the legacy path keeps working unchanged for
 * stores already configured with it.
 */
function validatedWebhookUrl(value: string): string | null {
  return validatedLegacyWebhookUrl(
    value,
    (process.env.SATSLOOM_WEBHOOK_ALLOWED_ORIGINS ?? "").split(",").map((entry) => entry.trim()).filter(Boolean),
    Boolean(process.env.SATSLOOM_WEBHOOK_SECRET),
  );
}

function invoicePayments(invoiceId: string) {
  const instant = listTachiPayInstantPayments().filter((payment) => payment.invoiceId === invoiceId);
  const vault = listTachiPayVaultPayments().filter((payment) => payment.invoiceId === invoiceId);
  return [
    ...instant.map((payment) => ({
      id: payment.id,
      rail: "tachi-pay-instant" as const,
      status: payment.status,
      amountSats: payment.amountSats,
      txid: payment.transfer?.hash,
      vtxoId: payment.transfer?.merchantVtxoId,
      explorerUrl: payment.transfer?.explorerUrl,
      epoch: payment.transfer?.epoch,
      simulation: false,
      error: payment.error,
      createdAt: payment.createdAt,
    })),
    ...vault.map((payment) => ({
      id: payment.id,
      rail: "tachi-pay-vault" as const,
      status: payment.status,
      stage: payment.stage,
      custody: payment.custody ?? "server",
      amountSats: payment.amountSats,
      amountReceivedSats: payment.amountReceivedSats,
      amountRemainingSats: payment.amountRemainingSats,
      excessSats: payment.excessSats,
      exceptions: payment.exceptions,
      late: payment.late,
      deposits: payment.deposits,
      txid: payment.registration?.broadcastHash ?? payment.deposit?.txid,
      vtxoId: payment.registration?.vtxoId,
      explorerUrl: payment.registration?.explorerUrl ?? payment.deposit?.explorerUrl,
      bitcoinExplorerUrl: payment.deposit?.bitcoinExplorerUrl,
      unmatchedDeposits: payment.unmatchedDeposits ?? [],
      simulation: false,
      error: payment.error,
      createdAt: payment.createdAt,
    })),
  ].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/**
 * Partial/over/late state for one invoice, from the aggregate's recorded
 * received total and every claimed vault deposit (whichever is further
 * along — a restored watcher may know about a claim the aggregate has not
 * been told about yet). Registration-blocked rides along from the watcher.
 */
function invoicePaymentState(aggregate: InvoiceAggregate) {
  const vaultPayments = listTachiPayVaultPayments().filter(
    (payment) => payment.invoiceId === aggregate.invoice.id,
  );
  const claimed = vaultPayments.reduce(
    (max, payment) => {
      const received = BigInt(payment.amountReceivedSats);
      return received > max ? received : max;
    },
    0n,
  );
  const summary = aggregatePaymentSummary(aggregate, claimed);
  const exceptions: string[] = [...summary.exceptions];
  if (vaultPayments.some((payment) => payment.exceptions.includes("registration-blocked"))) {
    exceptions.push("registration-blocked");
  }
  const merchantStatus = merchantInvoiceStatus(
    // merchantInvoiceStatus reads amountReceivedSats off the aggregate;
    // feed it the claimed-aware total without mutating the record on read.
    { ...aggregate, amountReceivedSats: summary.amountReceivedSats },
    Date.now(),
  );
  return { summary, exceptions, merchantStatus, vaultPayments };
}

/**
 * The non-terminal Tachi payment already running for an invoice, on either
 * rail. The invoice stays pending while a payment settles in the background,
 * so the pay routes check this (and each start function checks its own rail)
 * before launching another transfer or watcher against the same invoice —
 * otherwise two payments could both settle it.
 */
function inFlightTachiPayment(invoiceId: string): { rail: string; id: string } | null {
  const instant = listTachiPayInstantPayments().find(
    (payment) => payment.invoiceId === invoiceId && payment.status === "paying",
  );
  if (instant) return { rail: "tachi-pay-instant", id: instant.id };
  const vault = listTachiPayVaultPayments().find(
    (payment) => payment.invoiceId === invoiceId && isTachiPayVaultInFlight(payment),
  );
  if (vault) return { rail: "tachi-pay-vault", id: vault.id };
  return null;
}

/**
 * Custody of the store that owns this invoice, for checkout copy: the
 * customer page must not read the legacy store's vault and guess.
 * `merchantMustSignRegistration` is the honest own-key on-chain term:
 * the deposit confirms, then the merchant registers it by signing.
 */
function checkoutCustody(aggregate: InvoiceAggregate) {
  const vault = getMerchantVault(aggregateStoreId(aggregate));
  return {
    merchantCustody: vault?.custody ?? null,
    payVault: vault
      ? { available: true, merchantMustSignRegistration: vault.custody === "merchant" }
      : { available: false, merchantMustSignRegistration: false },
  };
}

function invoiceView(aggregate: InvoiceAggregate, detail = false) {
  const payments = detail ? invoicePayments(aggregate.invoice.id) : undefined;
  const { summary, exceptions, merchantStatus } = invoicePaymentState(aggregate);
  return {
    ...aggregate.invoice,
    amountReceivedSats: summary.amountReceivedSats.toString(),
    amountRemainingSats: summary.amountRemainingSats.toString(),
    excessSats: summary.excessSats.toString(),
    paymentExceptions: exceptions,
    storeId: aggregateStoreId(aggregate),
    storeName: storeDisplayName(aggregateStoreId(aggregate)),
    simulation: demoMode,
    lifecycle: aggregate.lifecycle,
    merchantStatus,
    decision: aggregate.decision,
    settlement: aggregate.settlement,
    fallbackHistory: aggregate.fallbackHistory,
    events: aggregate.events ?? [],
    pricing: aggregate.pricing,
    sandbox: aggregate.sandbox === true,
    paymentLinkId: aggregate.paymentLinkId,
    posCart: aggregate.posCart,
    // Demo-pool allowance for this invoice's store, so checkout copy
    // can say honestly whether instant payment can cover it.
    payInstantDemo: payInstantDemoAllowance(aggregateStoreId(aggregate), listTachiPayInstantPayments()),
    ...checkoutCustody(aggregate),
    ...(detail ? { payments } : {}),
  };
}

/**
 * Checkout-safe public view of an invoice. The invoice id travels in the
 * checkout URL, so anyone holding the link can read this — it must never
 * carry customer or order data (buyerEmail, orderId, redirectUrl), payment
 * records, or the event log. Detailed reads need the invoice checkout
 * token, a store key with invoices:read, or the operator token.
 */
function publicInvoiceView(aggregate: InvoiceAggregate) {
  const invoice = aggregate.invoice;
  // The payer needs the exception state to act (send the remainder, stop
  // sending, expect a late settlement) — amounts only, no payment records.
  const { summary, exceptions, merchantStatus } = invoicePaymentState(aggregate);
  return {
    id: invoice.id,
    amountSats: invoice.amountSats,
    memo: invoice.memo,
    status: invoice.status,
    createdAt: invoice.createdAt,
    expiresAt: invoice.expiresAt,
    amountReceivedSats: summary.amountReceivedSats.toString(),
    amountRemainingSats: summary.amountRemainingSats.toString(),
    excessSats: summary.excessSats.toString(),
    paymentExceptions: exceptions,
    storeName: storeDisplayName(aggregateStoreId(aggregate)),
    simulation: demoMode,
    lifecycle: aggregate.lifecycle,
    merchantStatus,
    settlement: aggregate.settlement,
    pricing: aggregate.pricing,
    sandbox: aggregate.sandbox === true,
    paymentLinkId: aggregate.paymentLinkId,
    posCart: aggregate.posCart,
    payInstantDemo: payInstantDemoAllowance(aggregateStoreId(aggregate), listTachiPayInstantPayments()),
    ...checkoutCustody(aggregate),
  };
}

/**
 * Who may read the full invoice detail (customer/order fields, payments,
 * events): the holder of that invoice's checkout token, or a merchant
 * caller (session, store key, operator, demo) whose store owns the
 * invoice. A merchant caller from another store gets neither detail nor
 * the public view on merchant reads — the route answers 404, so invoice
 * ids do not confirm another store's data to a signed-in stranger. The
 * account-free checkout read still earns the checkout-safe public view.
 */
function invoiceReadAuthorized(request: any, aggregate: InvoiceAggregate): boolean {
  const authorization = typeof request.headers.authorization === "string" ? request.headers.authorization : undefined;
  if (checkoutCredentialMatches(aggregate, presentedCheckoutToken(authorization))) return true;
  const auth = authOf(request);
  return auth.storeId !== null && auth.storeId === aggregateStoreId(aggregate);
}

/** True when a merchant caller is reaching into another store. */
function crossStoreMerchant(request: any, aggregate: InvoiceAggregate): boolean {
  const auth = authOf(request);
  if (auth.kind === "none") return false;
  // The anonymous demo context is the legacy merchant for legacy data, but
  // a customer for account stores: their checkout reads stay public-view.
  if (auth.kind === "demo" && aggregateStoreId(aggregate) !== LEGACY_STORE_ID) return false;
  const authorization = typeof request.headers.authorization === "string" ? request.headers.authorization : undefined;
  if (checkoutCredentialMatches(aggregate, presentedCheckoutToken(authorization))) return false;
  return auth.storeId !== aggregateStoreId(aggregate);
}

function createDemoQuote(invoice: Invoice): RouteQuote {
  const now = new Date();
  const expiry = new Date(now.getTime() + 10 * 60_000).toISOString();
  return {
    invoiceId: invoice.id,
    quotedAt: now.toISOString(),
    quoteExpiresAt: expiry,
    routes: [
      { id: "vtxo-fast", source: "vtxo", capacitySats: 100_000n, feeSats: 50n, estimatedSettlementSeconds: 18, expiresAt: expiry, exitRisk: "none", available: true, requiresCooperativeSigning: true, simulation: true },
      { id: "lp-standard", source: "liquidity_provider", capacitySats: 250_000n, feeSats: 250n, estimatedSettlementSeconds: 45, expiresAt: expiry, exitRisk: "low", available: true, requiresCooperativeSigning: false, simulation: true },
      { id: "onchain-exit", source: "onchain_redemption", capacitySats: 1_000_000n, feeSats: 500n, estimatedSettlementSeconds: 600, expiresAt: expiry, exitRisk: "high", timelockBlocks: 1008, available: true, requiresCooperativeSigning: false, simulation: true },
    ],
  };
}

/**
 * Webhook delivery through the durable outbox: the delivery is persisted
 * before the first attempt, retried with bounded backoff, dead-lettered
 * visibly, and resumed on startup. Destination safety and the signing
 * secret are resolved fresh on every attempt: a disabled/deleted endpoint
 * dead-letters at once, a legacy destination that stops being allow-listed
 * stops receiving, and a hostname re-pointed at a private address is
 * refused at delivery time (webhook-target.ts).
 */
let webhookTimer: NodeJS.Timeout | null = null;
const webhookAttemptsInFlight = new Set<string>();

function webhookRetryBaseMs(): number | undefined {
  const parsed = Number(process.env.SATSLOOM_WEBHOOK_RETRY_BASE_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function syncWebhookLog(entry: WebhookOutboxEntry) {
  let log = webhookLogs.find((row) => row.id === entry.id);
  if (!log) {
    log = {
      id: entry.id,
      storeId: entry.storeId ?? LEGACY_STORE_ID,
      endpointId: entry.endpointId,
      eventId: entry.eventId,
      invoiceId: entry.invoiceId,
      event: entry.event,
      url: entry.url,
      deliveryUrl: entry.deliveryUrl,
      status: 0,
      payload: entry.payload,
      timestamp: entry.timestamp,
    };
    webhookLogs.push(log);
    if (webhookLogs.length > 500) webhookLogs.splice(0, webhookLogs.length - 500);
  }
  log.attempts = entry.attempts;
  log.deliveryState = entry.status;
  log.endpointId = entry.endpointId;
  log.nextAttemptAt = entry.status === "pending" ? entry.nextAttemptAt : undefined;
  log.deliveredAt = entry.deliveredAt;
  log.status = entry.status === "dead" ? "error" : (entry.lastStatus ?? (entry.lastError ? "error" : 0));
  log.error = entry.lastError;
}

function scheduleWebhookOutbox() {
  if (webhookTimer) clearTimeout(webhookTimer);
  webhookTimer = null;
  const next = webhookOutbox.nextDueAt();
  if (next === null) return;
  const delay = Math.min(Math.max(next - Date.now(), 0), 60 * 60_000);
  webhookTimer = setTimeout(() => { void processWebhookOutbox(); }, delay);
  webhookTimer.unref?.();
}

async function attemptWebhook(entry: WebhookOutboxEntry): Promise<void> {
  if (entry.status !== "pending" || webhookAttemptsInFlight.has(entry.id)) return;
  webhookAttemptsInFlight.add(entry.id);
  try {
    // Resolve destination + signing secret fresh on every attempt, so
    // disabling/deleting/rotating an endpoint takes effect immediately
    // and a hostname re-pointed at a private address is caught by the
    // delivery-time checks in postWebhookTarget.
    let secret: string;
    let validatedUrl: string;
    if (entry.endpointId) {
      const endpoint = getWebhookEndpoint(entry.endpointId, entry.storeId ?? LEGACY_STORE_ID);
      if (!endpoint) {
        webhookOutbox.recordDead(entry, "Webhook endpoint was deleted before delivery");
        return;
      }
      if (!endpoint.enabled) {
        webhookOutbox.recordDead(entry, "Webhook endpoint is disabled");
        return;
      }
      const checked = validatedEndpointUrl(endpoint.url);
      if (!checked) throw new Error("Webhook endpoint address is no longer an allowed https address");
      validatedUrl = checked;
      secret = webhookEndpointSecret(endpoint);
    } else {
      // Legacy env-gated destination (store/per-invoice webhookUrl).
      const checked = validatedWebhookUrl(entry.deliveryUrl);
      if (!checked) throw new Error("Webhook destination is no longer allow-listed");
      validatedUrl = checked;
      secret = process.env.SATSLOOM_WEBHOOK_SECRET ?? "";
    }
    const simulation = webhookSimulation(entry.payload, demoMode);
    const body = JSON.stringify({
      id: entry.id,
      eventId: entry.eventId,
      event: entry.event,
      invoiceId: entry.invoiceId,
      timestamp: entry.timestamp,
      data: jsonSafe(entry.payload),
      simulation,
    });
    const signature = webhookSignature(secret, body);
    const poster = webhookPoster() ?? postWebhookTarget;
    const status = await poster(validatedUrl, body, {
      "content-type": "application/json",
      "user-agent": "SatsLoom-Webhooks/1.0",
      "x-satsloom-event": entry.event,
      "x-satsloom-delivery": entry.id,
      ...(entry.endpointId ? { "x-satsloom-endpoint": entry.endpointId } : {}),
      "x-satsloom-signature": signature,
    });
    if (status >= 200 && status < 300) {
      webhookOutbox.recordSuccess(entry, status);
    } else if (status >= 300 && status < 400) {
      // Redirects are never followed (they could bounce at an internal
      // target); the receiver must answer 2xx at the configured address.
      webhookOutbox.recordFailure(
        entry,
        `Webhook receiver answered HTTP ${status} (redirects are not followed)`,
        status,
        webhookRetryBaseMs(),
      );
    } else {
      webhookOutbox.recordFailure(entry, `Webhook receiver answered HTTP ${status}`, status, webhookRetryBaseMs());
    }
  } catch (error) {
    webhookOutbox.recordFailure(
      entry,
      error instanceof Error ? error.message : String(error),
      undefined,
      webhookRetryBaseMs(),
    );
  } finally {
    webhookAttemptsInFlight.delete(entry.id);
    syncWebhookLog(entry);
    persist();
    scheduleWebhookOutbox();
  }
}

async function processWebhookOutbox(): Promise<void> {
  for (const entry of webhookOutbox.due()) {
    await attemptWebhook(entry);
  }
  scheduleWebhookOutbox();
}

/** Persist a delivery in the outbox; null when this event already queued for that destination. */
function enqueueWebhook(input: {
  invoiceId: string;
  storeId: string;
  url: string;
  endpointId?: string;
  event: string;
  payload: unknown;
  eventId: string;
  timestamp: string;
}): WebhookOutboxEntry | null {
  const entry = webhookOutbox.enqueue({
    id: crypto.randomUUID(),
    storeId: input.storeId,
    endpointId: input.endpointId,
    eventId: input.eventId,
    invoiceId: input.invoiceId,
    event: input.event,
    url: (() => { try { return new URL(input.url).origin; } catch { return "invalid webhook URL"; } })(),
    deliveryUrl: input.url,
    payload: jsonSafe(input.payload),
    timestamp: input.timestamp,
  });
  if (!entry) return null;
  syncWebhookLog(entry);
  // Durable before the first attempt: a crash here still delivers later.
  persistNow();
  return entry;
}

/** One explicit delivery (redelivery/test): a fresh event, attempted immediately, retried by the outbox. */
async function dispatchWebhook(input: {
  invoiceId: string;
  storeId: string;
  url: string;
  endpointId?: string;
  event: string;
  payload: unknown;
}) {
  const entry = enqueueWebhook({
    ...input,
    eventId: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
  });
  if (entry) await attemptWebhook(entry);
  return entry;
}

function publishInvoiceEvent(invoiceId: string, event: string, data: unknown) {
  const eventId = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const aggregate = aggregates.get(invoiceId);
  const storeId = aggregate ? aggregateStoreId(aggregate) : LEGACY_STORE_ID;
  if (aggregate) {
    const events = aggregate.events ?? [];
    events.push({
      id: eventId,
      type: event,
      at: timestamp,
      simulation: webhookSimulation(data, demoMode),
    });
    aggregate.events = events.slice(-100);
  }
  const clients = eventClients.get(invoiceId);
  if (clients) {
    const message = `event: ${event}\ndata: ${JSON.stringify(jsonSafe(data))}\n\n`;
    for (const client of clients) client.write(message);
  }
  // Self-serve endpoints first, each signed with its own secret.
  const endpoints = enabledWebhookEndpoints(storeId);
  const endpointUrls = new Set(endpoints.map((endpoint) => endpoint.url));
  for (const endpoint of endpoints) {
    const entry = enqueueWebhook({
      invoiceId, storeId, url: endpoint.url, endpointId: endpoint.id, event, payload: data, eventId, timestamp,
    });
    if (entry) void attemptWebhook(entry);
  }
  // Legacy destinations (per-invoice + store settings webhookUrl, signed
  // with the global env secret). A legacy URL that is also an enabled
  // endpoint is skipped so migrating a store does not double-deliver.
  const legacyDestinations = new Set<string>();
  const invoiceUrl = webhookUrls.get(invoiceId);
  if (invoiceUrl) legacyDestinations.add(invoiceUrl);
  const storeUrl = getStoreSettings(storeId).webhookUrl;
  if (storeUrl) legacyDestinations.add(storeUrl);
  for (const destination of legacyDestinations) {
    if (endpointUrls.has(destination)) continue;
    const entry = enqueueWebhook({
      invoiceId, storeId, url: destination, event, payload: data, eventId, timestamp,
    });
    if (entry) void attemptWebhook(entry);
  }
}

app.addHook("onRequest", async (request: any, reply) => {
  if (!request.url.startsWith("/api/") || request.method === "OPTIONS") return;
  const routePath = request.routeOptions?.url ?? request.url.split("?")[0];
  if (rateLimited(request, reply, routePath === "/api/x402/resource" ? 30 : 120)) return reply;
});

/**
 * Auth gate. Every request resolves to a session store, a store API key's
 * store, the operator's legacy store, the demo legacy store (demo mode /
 * tests), or nobody. Customer routes stay account-free: checkout reads,
 * paying an invoice with its checkout token, payment links, the Xverse
 * hand-off, and health/status. Everything merchant-shaped needs a caller
 * with a store; operator-only routes need the admin token. A presented
 * but invalid bearer is denied, never downgraded to demo or public.
 */
const PUBLIC_ROUTES = new Set([
  "GET /api/health",
  "GET /api/health/ready",
  "GET /api/merchant",
  "GET /api/tachi/status",
  "GET /api/tachi/telemetry",
  "GET /api/tachi/validators",
  "GET /api/tachi/customer-vault",
  "GET /api/tachi/invoices/:id/pay-instant/:paymentId",
  "GET /api/tachi/invoices/:id/pay-vault/:paymentId",
  "GET /api/invoices/:id",
  "GET /api/invoices/:id/routes",
  "GET /api/invoices/:id/settlement",
  "GET /api/invoices/:id/events",
  "GET /api/transactions/:txid",
  "GET /api/pay/links/:id",
  "GET /api/x402/resource",
  "POST /api/auth/register",
  "POST /api/auth/login",
  "POST /api/auth/reset-password",
  "POST /api/pay/links/:id",
  "POST /api/invoices/:id/checkout-handoff",
  "POST /api/invoices/:id/checkout-handoff/redeem",
]);

const OPERATOR_ROUTES = new Set([
  "POST /api/tachi/vault/fund",
  "GET /api/tachi/vault/fund/:jobId",
  "POST /api/tachi/vault/fund/:jobId/continue",
  "POST /api/tachi/customer-vault/top-up",
  "POST /api/operator/password-resets",
  // The live Lightning rail is the operator's node, not per-store custody:
  // a merchant session must not issue against it or pay out of it.
  "GET /api/live/liquidity",
  "POST /api/live/invoices",
  "GET /api/live/invoices/:id",
  "POST /api/live/payouts",
]);

app.addHook("preHandler", async (request: any, reply) => {
  if (!request.url.startsWith("/api/") || request.method === "OPTIONS") return;
  const routePath = request.routeOptions?.url ?? request.url.split("?")[0];
  const resolution = resolveAuth(request, { adminToken, demoMode, routePath });
  if (!resolution.ok) {
    reply.code(resolution.status).header("www-authenticate", "Bearer")
      .send(envelope(request.id, null, { error: resolution.error }));
    return reply;
  }
  request.auth = resolution.auth;
  const auth = resolution.auth;

  if (PUBLIC_ROUTES.has(`${request.method} ${routePath}`)) return;

  // Paying one invoice with its checkout token needs no account.
  const payInvoiceId = customerPayInvoiceId(request);
  if (payInvoiceId) {
    const token = presentedCheckoutToken(typeof request.headers.authorization === "string" ? request.headers.authorization : undefined);
    if (checkoutCredentialMatches(aggregates.get(payInvoiceId), token)) return;
  }

  if (OPERATOR_ROUTES.has(`${request.method} ${routePath}`)) {
    if (!requireOperator(request, reply)) return reply;
    return;
  }

  if (auth.kind === "none") {
    reply.code(401).header("www-authenticate", "Bearer")
      .send(envelope(request.id, null, {
        error: isOperatorAllowanceRoute(routePath)
          ? "Operator token needed. Paste SATSLOOM_ADMIN_TOKEN from Render Environment in Settings, then tap Save."
          : "Sign in to continue.",
      }));
    return reply;
  }
});

app.addHook("onClose", async () => {
  if (webhookTimer) clearTimeout(webhookTimer);
  store.flush(aggregates, quotes, transactions, refunds, payouts, webhookLogs, webhookUrls, idempotencyRecords, liquidity.reservedSats, reliability);
  await flushDurableSync();
});

app.addHook("onSend", async (request, reply, payload) => {
  const urlPath = request.url.split("?")[0];
  const originHeader = typeof request.headers.origin === "string" ? request.headers.origin : "";
  if (urlPath === "/api/pay/button" && /^https?:\/\/\S+$/.test(originHeader)) {
    reply.header("access-control-allow-origin", originHeader);
  } else {
    const allowedOrigin = allowedBrowserOrigin(request.headers.origin);
    if (allowedOrigin) reply.header("access-control-allow-origin", allowedOrigin);
  }
  reply.header("vary", "Origin");
  reply.header("access-control-allow-methods", "GET,POST,PATCH,DELETE,OPTIONS");
  reply.header("access-control-allow-headers", "content-type,idempotency-key,x-idempotency-key,authorization,x-402-payment,x-payment-invoice");
  reply.header("access-control-expose-headers", "www-authenticate,x-402-invoice-id,x-402-price-sats,x-402-payment-url");
  return payload;
});
app.options("/*", async (_request, reply) => reply.code(204).send());

/* ------------------------------------------------------------- merchant accounts */

/**
 * Email + password accounts, one store per merchant. Register/login return
 * the session token once; only its sha256 is stored. Errors are generic:
 * login failure is identical for unknown email and wrong password, and a
 * duplicate registration does not say the email is taken.
 */
function authRateLimitReply(request: any, reply: any, emailKey: string): boolean {
  const identity = resolveClientIp({
    headers: request.headers ?? {},
    remoteAddress: request.raw?.socket?.remoteAddress ?? request.ip,
    behindVercel: process.env.VERCEL === "1",
    // Render sets RENDER=true; its Cloudflare edge sets the
    // unforgeable CF-Connecting-IP. Tests simulate the chain, so the
    // header is honoured there too.
    trustCfConnectingIp: process.env.RENDER === "true" || process.env.NODE_ENV === "test",
  });
  if (!authRateLimited(identity, emailKey)) return false;
  reply.header("retry-after", "900");
  reply.code(429).send(envelope(request.id, null, { error: "Too many attempts. Try again later." }));
  return true;
}

function sessionReply(request: any, reply: any, result: Awaited<ReturnType<typeof registerAccount>>, status: number) {
  if (!result.ok) {
    return reply.code(result.status).send(envelope(request.id, null, { error: result.error }));
  }
  return reply.code(status).send(envelope(request.id, {
    account: publicAccount(result.account),
    store: publicStore(result.store),
    sessionToken: result.sessionToken,
    expiresAt: result.expiresAt,
  }));
}

/** The signed-in session, or a 401 already sent. Demo/admin/keys have no account. */
function requireSession(request: any, reply: any) {
  const auth = authOf(request);
  if (auth.kind !== "session") {
    reply.code(401).header("www-authenticate", "Bearer")
      .send(envelope(request.id, null, { error: "Sign in to continue." }));
    return null;
  }
  return auth.session;
}

app.post("/api/auth/register", async (request: any, reply) => {
  const emailKey = typeof request.body?.email === "string" ? request.body.email : "";
  if (authRateLimitReply(request, reply, emailKey)) return;
  const result = await registerAccount({
    email: request.body?.email,
    password: request.body?.password,
    storeName: request.body?.storeName,
  });
  return sessionReply(request, reply, result, 201);
});

app.post("/api/auth/login", async (request: any, reply) => {
  const emailKey = typeof request.body?.email === "string" ? request.body.email : "";
  if (authRateLimitReply(request, reply, emailKey)) return;
  const result = await loginAccount({ email: request.body?.email, password: request.body?.password });
  return sessionReply(request, reply, result, 200);
});

app.post("/api/auth/logout", async (request: any, reply) => {
  if (!requireSession(request, reply)) return;
  revokeSession(bearerTokenOf(request));
  return reply.code(204).send();
});

app.get("/api/auth/me", async (request: any, reply) => {
  const session = requireSession(request, reply);
  if (!session) return;
  return envelope(request.id, {
    account: publicAccount(session.account),
    store: publicStore(session.store),
  });
});

app.post("/api/auth/change-password", async (request: any, reply) => {
  const session = requireSession(request, reply);
  if (!session) return;
  if (authRateLimitReply(request, reply, session.account.email)) return;
  const result = await changePassword(session, {
    currentPassword: request.body?.currentPassword,
    newPassword: request.body?.newPassword,
  });
  if (!result.ok) return reply.code(result.status).send(envelope(request.id, null, { error: result.error }));
  return envelope(request.id, { ok: true });
});

/** Operator issues a one-hour, single-use reset code after checking identity. */
app.post("/api/operator/password-resets", async (request: any, reply) => {
  if (!requireOperatorStrict(request, reply)) return;
  const issued = issuePasswordReset(request.body?.email);
  if (!issued) return reply.code(404).send(envelope(request.id, null, { error: "No account uses that email." }));
  return reply.code(201).header("cache-control", "no-store").send(envelope(request.id, issued));
});

app.post("/api/auth/reset-password", async (request: any, reply) => {
  if (authRateLimitReply(request, reply, "password-reset")) return;
  const result = await resetPasswordWithCode(request.body?.code, request.body?.newPassword);
  if (!result.ok) return reply.code(result.status).send(envelope(request.id, null, { error: result.error }));
  return envelope(request.id, { ok: true });
});

app.patch("/api/auth/store", async (request: any, reply) => {
  const session = requireSession(request, reply);
  if (!session) return;
  const store = renameStore(session, request.body?.name);
  if (!store) return reply.code(400).send(envelope(request.id, null, { error: "Give your store a name." }));
  return envelope(request.id, { store: publicStore(store) });
});

app.get("/api/health", async (request) => {
  // Uptime pings must stay cheap. The rail check is local for the fixture and
  // bounded so a stuck node cannot hold the ping open.
  const railHealth = await new Promise<{ reachable: boolean; detail?: string }>((resolve) => {
    const timer = setTimeout(() => resolve({ reachable: false, detail: "rail health timed out" }), 800);
    activeRail.health().then(
      (health) => {
        clearTimeout(timer);
        resolve(health as { reachable: boolean; detail?: string });
      },
      (error: unknown) => {
        clearTimeout(timer);
        resolve({ reachable: false, detail: error instanceof Error ? error.message : String(error) });
      },
    );
  });
  // What can actually settle a payment here. The Lightning rail is a
  // fixture (no LND node is configured), so live settlement is the Tachi
  // flows — instant transfer and pay-to-vault on Bitcoin signet — when the
  // fund flow is enabled. Never report "simulated-only" while a real
  // settlement route is live, and never claim a Lightning rail that is
  // not configured.
  const tachiEnabled = isTachiFundEnabled();
  const paymentExecution = resolvedRail.source === "lnd"
    ? "lightning-rail"
    : tachiEnabled
      ? "tachi-signet"
      : "simulated-only";
  return envelope(request.id, {
    ok: true,
    service: "satsloom-api",
    // Deployed commit, so deploy drift against main head is exact rather
    // than inferred. Render sets RENDER_GIT_COMMIT; locally it is unknown.
    commit: process.env.RENDER_GIT_COMMIT?.trim() || "unknown",
    paymentExecution,
    tachi: {
      enabled: tachiEnabled,
      network: "signet",
      routes: ["pay-instant", "pay-vault"],
    },
    persisted: Boolean(storeFile) || Boolean(databaseUrl()),
    storage: databaseUrl() ? "postgres" : storeFile ? "json" : "memory",
    rail: railSummary(),
    railHealth,
    railConfigError: railConfigError ?? null,
    persistence: databaseUrl() ? "postgres" : storeFile ? "single-process-local-json" : "ephemeral-process-memory",
    sharedDatabase: Boolean(databaseUrl()),
  });
});

/**
 * Readiness, kept distinct from liveness. /api/health is Render's health
 * check and the uptime ping: it must stay cheap and must not fail when a
 * dependency hiccups, or the host restart-loops a service that could still
 * serve. This endpoint is the honest dependency signal for monitoring:
 * live bounded checks of the Tachi daemon (the settlement path) and
 * persistence, 503 when either is down.
 */
type TachiStatusProbe = () => Promise<{ reachable: boolean; network?: string; version?: string }>;
let tachiStatusProbe: TachiStatusProbe | null = null;
/** Test hook: swap the daemon probe so degraded readiness is testable offline. */
export function setTachiStatusProbeForTests(probe: TachiStatusProbe | null): void {
  tachiStatusProbe = probe;
}

async function probeTachiDaemon(): Promise<{ reachable: boolean; network?: string; version?: string; detail?: string }> {
  const probe = tachiStatusProbe ?? (async () => new TachiSdkAdapter().getStatus());
  try {
    return await Promise.race([
      probe(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("tachi daemon probe timed out")), 1_500)),
    ]);
  } catch (error) {
    return { reachable: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

app.get("/api/health/ready", async (request, reply) => {
  const tachiEnabled = isTachiFundEnabled();
  const [daemon, persistencePing] = await Promise.all([
    tachiEnabled ? probeTachiDaemon() : Promise.resolve(null),
    pingDurableSync(),
  ]);
  const storage = databaseUrl() ? "postgres" : storeFile ? "json" : "memory";
  const persistence = {
    storage,
    // Local JSON/memory persistence has no remote dependency to probe;
    // Postgres readiness is the live ping.
    reachable: storage === "postgres" ? persistencePing.reachable : true,
    ...(persistencePing.detail && storage === "postgres" ? { detail: persistencePing.detail } : {}),
  };
  const tachi = tachiEnabled
    ? { enabled: true, reachable: daemon?.reachable === true, network: daemon?.network ?? "signet", version: daemon?.version, detail: daemon?.detail }
    : { enabled: false, reachable: false, network: "signet" };
  const ready = persistence.reachable && (!tachiEnabled || tachi.reachable);
  return reply.code(ready ? 200 : 503).send(envelope(request.id, {
    ready,
    service: "satsloom-api",
    commit: process.env.RENDER_GIT_COMMIT?.trim() || "unknown",
    checks: { tachi, persistence },
  }));
});

function safeConfiguredOrigin(configured: string | undefined): string | null {
  if (!configured) return null;
  try {
    const url = new URL(configured);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

function configuredTachiOrigin(): string | null {
  return safeConfiguredOrigin(process.env.TACHI_DAEMON_RPC_URL);
}

const tachiStatusUnavailable = {
  reachable: false,
  checked: false,
  network: "regtest",
  mode: "not-queried",
  message: "The public API does not contact the Tachi endpoint; use the opt-in local integration spike.",
};

app.get("/api/tachi/status", async (request) => envelope(request.id, {
  daemon: { ...tachiStatusUnavailable, endpointConfigured: configuredTachiOrigin() !== null },
  validatorCount: 0,
  capabilities: {
    vaultCreation: "opt-in fund flow: POST /api/tachi/vault/fund (env-gated, admin token)",
    vaultVerification: "opt-in adapter spike only",
    deposit: "opt-in fund flow on Bitcoin signet; faucet-funded, fresh disposable vault per run",
    vtxoRegistration: "opt-in fund flow on Bitcoin signet",
    vtxoQuery: "opt-in regtest spike only; not run by this API",
    userPsbtSigning: "opt-in regtest spike only; not run by this API",
    kdhtCooperativeSigning: "unavailable",
    vtxoTransfer: "owner-signed transfer from a funded vault to the merchant's x-only key (POST /api/tachi/invoices/:id/pay-instant): commits on the Tachi ledger in seconds, no L1 wait, no quorum cosign. The received VTXO is owned by the merchant's x-only key, so the merchant can re-spend it with their own signature; the change VTXO is owned by the sender's x-only key, so it funds the next payment.",
    merchantSettlement: "instant pay: the demo customer vault (a finite, operator-funded demo pool, not the customer's wallet) pays an invoice with an owner-signed Tachi transfer to the merchant's x-only key (POST /api/tachi/invoices/:id/pay-instant); the API waits for the commit and marks the invoice paid. No block confirmation on the payment leg. The merchant VTXO is owned by the merchant's key, so the merchant can re-spend it with their own signature. The slower pay-to-vault route (L1 BTC deposit from the customer's own wallet, POST /api/tachi/invoices/:id/pay-vault) settles into the merchant vault on either custody: the demo vault registers server-side, a merchant-held key registers by signing in the console.",
    unilateralExitPreparation: "opt-in regtest spike only; not run by this API",
  },
}));

app.get("/api/tachi/telemetry", async (request) => envelope(request.id, {
  network: "regtest (spike configuration; not queried)",
  daemon: { ...tachiStatusUnavailable, endpointConfigured: configuredTachiOrigin() !== null },
  daemonUrl: configuredTachiOrigin(),
  explorerUrl: safeConfiguredOrigin(process.env.TACHI_EXPLORER_URL),
  timelockBlocks: null,
  validatorCount: 0,
  validators: [],
  primitives: {
    taurusVault: "opt-in fund flow (vault funding / deposit / register on signet), pay-to-vault merchant settlement (BTC signet payment into the merchant's Tachi vault), and instant merchant settlement (owner-signed Tachi transfer from the demo customer vault into the merchant's vault)",
    vtxoExecution: "Instant settlement: owner-signed transfer from the customer vault to the merchant vault, commit awaited, invoice marked paid. Pay-to-vault settlement: deposit watched, registered as a VTXO, invoice marked paid. No cooperative (quorum-cosigned) transfer is executed.",
    satVM: "Not exercised by this service",
    x402: "HTTP 402 challenge with signed simulation receipt, not payment verification",
  },
  fundFlow: {
    enabled: isTachiFundEnabled(),
    start: "POST /api/tachi/vault/fund (env-gated, admin token)",
    status: "GET /api/tachi/vault/fund/:jobId",
    scope: "Vault funding / deposit / register on Bitcoin signet only. Merchant payment runs through the instant transfer (POST /api/tachi/invoices/:id/pay-instant) or the pay-to-vault deposit (POST /api/tachi/invoices/:id/pay-vault); ledger transfers need no quorum — they pay x-only keys, and the quorum cosign (cosignRefund) is only for moving vault BTC back on-chain.",
  },
  payInstant: {
    enabled: isTachiFundEnabled(),
    customerVault: "GET /api/tachi/customer-vault — the demo customer vault, its spendable balance, and its top-up state",
    pool: "GET /api/overview (operator token) — payInstantPool: usable sats in the finite demo pool pay-instant spends from, with a low-pool warning below 20,000 sats. Usable is the recorded funding VTXO, not the spendable total: refund VTXOs are not re-recorded, so pay-instant cannot spend them.",
    topUp: "POST /api/tachi/customer-vault/top-up (env-gated, admin token) — one 50,000-sat L1 deposit from the completed fund run, then register; yields one spendable VTXO",
    start: "POST /api/tachi/invoices/:id/pay-instant (env-gated; checkout token for that invoice, or the operator token; registered stores share a capped rolling 24-hour demo allowance — 2,500 sats per invoice and per store, 5,000 across all registered stores — unless the operator grants a store a larger allowance (GET/PUT/DELETE /api/operator/pay-instant-allowances, operator token); the legacy operator store is uncapped)",
    status: "GET /api/tachi/invoices/:id/pay-instant/:paymentId",
    scope: "Instant merchant settlement: an owner-signed Tachi transfer from the funded customer vault to the merchant's x-only key, commit awaited, invoice marked paid. No block confirmation on the payment leg. The change VTXO is owned by the customer vault's own x-only key, so it becomes the next payment's input — one top-up funds payments until its balance runs out. The merchant VTXO is owned by the merchant's key, so the merchant can re-spend it with their own signature.",
  },
  payVault: {
    enabled: isTachiFundEnabled(),
    merchantVault: "POST /api/tachi/merchant-vault (env-gated, session or operator) — the store demo vault; POST /api/tachi/merchant-vault/connect registers a merchant-held x-only key",
    start: "POST /api/tachi/invoices/:id/pay-vault (env-gated; checkout token for that invoice, or the operator token)",
    status: "GET /api/tachi/invoices/:id/pay-vault/:paymentId",
    scope: "Merchant settlement as BTC signet payment into the merchant's Tachi vault: the customer deposits L1 BTC to the vault address (derived from the merchant public key on own-key custody), the deposit is registered as a VTXO — server-signed on the demo vault, merchant-signed in the console on a merchant-held key (GET/POST /api/merchant/deposit-registrations) — and the invoice is marked paid once registered. This is not a Tachi transfer to a third party.",
  },
}, { simulation: true }));

app.get("/api/tachi/validators", async (request) => envelope(request.id, [], { simulation: true }));

/**
 * Opt-in "Fund Tachi vault" flow (POST /api/tachi/vault/fund).
 *
 * Creates a fresh disposable vault, funds it from the public signet faucet,
 * deposits into the vault P2TR and registers the ledger VTXO — the vault
 * funding / deposit / register scope of the Tachi integration, and nothing
 * more. It is env-gated (SATSLOOM_TACHI_FUND_ENABLED=true) and, outside of
 * tests, requires the admin token, because it spends funds (signet test coins)
 * and claims from a rate-limited public faucet.
 *
 * The run is asynchronous: signet blocks average ~10 minutes, so POST starts
 * the job and returns 202 with a job id; poll GET until it is complete, failed,
 * or awaiting-manual-funding (faucet declined — fund the shown address from a
 * browser and POST continue). Jobs are persisted to a mode-600 file under
 * apps/api/.data/tachi-fund-jobs and restored on server start, so a restart
 * resumes an unfinished run instead of stranding its vault; a serverless
 * deployment that freezes between requests still stalls a running job.
 *
 * Deliberately out of scope: a cooperative (quorum-cosigned) Tachi
 * transfer. That needs 5-of-7 validator signatures and the SDK only
 * exposes cosignRefund. Merchant payment runs through the instant
 * owner-signed transfer (POST /api/tachi/invoices/:id/pay-instant) or the
 * pay-to-vault deposit (POST /api/tachi/invoices/:id/pay-vault) instead.
 */
app.post("/api/tachi/vault/fund", async (request: any, reply) => {
  if (!requireOperator(request, reply)) return;
  if (!isTachiFundEnabled()) {
    return reply.code(503).send(envelope(request.id, null, {
      error: "Tachi vault funding is not enabled: set SATSLOOM_TACHI_FUND_ENABLED=true to opt in. It spends signet test coins from a fresh disposable vault.",
    }));
  }
  let depositSats: bigint;
  try {
    depositSats = parseFundDepositSats(request.body?.depositSats);
  } catch (error) {
    return reply.code(400).send(envelope(request.id, null, { error: error instanceof Error ? error.message : String(error) }));
  }
  const job = startTachiFundJob(depositSats);
  return reply.code(202).send(envelope(request.id, job));
});

app.get("/api/tachi/vault/fund/:jobId", async (request: any, reply) => {
  const job = getTachiFundJob(request.params.jobId);
  if (!job) return reply.code(404).send(envelope(request.id, null, { error: `No Tachi fund job ${request.params.jobId}` }));
  return envelope(request.id, job);
});

app.post("/api/tachi/vault/fund/:jobId/continue", async (request: any, reply) => {
  if (!requireOperator(request, reply)) return;
  if (!isTachiFundEnabled()) {
    return reply.code(503).send(envelope(request.id, null, { error: "Tachi vault funding is not enabled: set SATSLOOM_TACHI_FUND_ENABLED=true to opt in." }));
  }
  let job;
  try {
    job = continueTachiFundJob(request.params.jobId);
  } catch (error) {
    return reply.code(409).send(envelope(request.id, null, { error: error instanceof Error ? error.message : String(error) }));
  }
  if (!job) return reply.code(404).send(envelope(request.id, null, { error: `No Tachi fund job ${request.params.jobId}` }));
  return reply.code(202).send(envelope(request.id, job));
});

/**
 * Pay-to-vault merchant settlement.
 *
 * A customer pays an invoice by depositing L1 BTC (signet) straight into the
 * merchant's Tachi vault; the API watches the vault address, registers the
 * deposit as a VTXO (TxVaultOpen), and marks the invoice paid. This is the
 * alternative to a cooperative Tachi transfer, which needs 5-of-7 quorum
 * cosignatures the SDK does not expose: a deposit is a plain Bitcoin
 * transaction the customer's wallet signs alone. The honest claim is
 * "payment settles into the merchant's Tachi vault" — never a Tachi transfer
 * to a third party.
 *
 * The merchant vault is created once (POST /api/tachi/merchant-vault) and
 * reused for every invoice. A payment intent (POST …/pay-vault) starts a
 * background watcher; poll GET until it is paid or failed. The invoice
 * expiry is NOT extended: the watcher outlives it, partial deposits are
 * claimed and topped up, overpayments settle with the excess recorded, and
 * a covering deposit after expiry settles flagged late (BTCPay-style
 * exceptions). Starting a watcher on an already-expired pending invoice is
 * the reconciliation path for a late deposit; the checkout itself stays
 * closed after expiry. A failed payment can be retried explicitly, keeping
 * its claims.
 *
 * Same-amount limitation: two deposits of the same amount cannot both be
 * *registered* through one merchant vault while the first VTXO is unspent
 * (registration is keyed by amount and the VTXO record carries no deposit
 * txid). The second deposit is claimed to the correct invoice and flagged
 * registration-blocked rather than credited to the wrong VTXO or dropped;
 * retry after the first VTXO is spent settles it.
 */
app.post("/api/tachi/merchant-vault/connect", async (request: any, reply) => {
  const auth = authOf(request);
  if (auth.kind === "apiKey") {
    return reply.code(403).send(envelope(request.id, null, { error: "Store API keys cannot do that. Sign in to the console instead." }));
  }
  const xOnlyKey = typeof request.body?.xOnlyKey === "string" ? request.body.xOnlyKey : "";
  try {
    const vault = connectMerchantPublicKey(xOnlyKey, auth.storeId ?? LEGACY_STORE_ID);
    return envelope(request.id, vault);
  } catch (error) {
    return reply.code(400).send(envelope(request.id, null, { error: error instanceof Error ? error.message : String(error) }));
  }
});

app.post("/api/tachi/merchant-vault", async (request: any, reply) => {
  // Creating a store's demo vault: that store's session, or the operator
  // for the legacy store. Demo-mode anonymous stays refused, as before.
  const auth = authOf(request);
  if (process.env.NODE_ENV !== "test" && auth.kind !== "session" && auth.kind !== "admin") {
    if (auth.kind === "apiKey") {
      return reply.code(403).send(envelope(request.id, null, { error: "Store API keys cannot do that. Sign in to the console instead." }));
    }
    return requireAdmin(request, reply);
  }
  if (!isTachiFundEnabled()) {
    return reply.code(503).send(envelope(request.id, null, {
      error: "Tachi merchant settlement is not enabled: set SATSLOOM_TACHI_FUND_ENABLED=true to opt in. It creates a persistent merchant vault on Bitcoin signet.",
    }));
  }
  try {
    const vault = await ensureMerchantVault(auth.storeId ?? LEGACY_STORE_ID);
    return envelope(request.id, vault);
  } catch (error) {
    return reply.code(502).send(envelope(request.id, null, { error: error instanceof Error ? error.message : String(error) }));
  }
});

app.get("/api/tachi/merchant-vault", async (request: any, reply) => {
  const auth = authOf(request);
  const vault = getMerchantVault(auth.storeId ?? LEGACY_STORE_ID);
  if (!vault) return reply.code(404).send(envelope(request.id, null, { error: "No merchant vault exists yet; create one first (POST /api/tachi/merchant-vault)" }));
  let spendableSats: string | null = null;
  const runtime = getMerchantVaultRuntime(auth.storeId ?? LEGACY_STORE_ID);
  if (runtime) {
    try {
      const vtxos = await runtime.adapter.listUnspentVtxos(runtime.vaultId);
      spendableSats = vtxos.reduce((sum, vtxo) => sum + vtxo.amountSats, 0n).toString();
    } catch (error) {
      app.log?.warn?.({ err: error }, "merchant vault balance unreadable");
    }
  } else if (vault.custody === "merchant" && vault.xOnlyKey && process.env.NODE_ENV !== "test") {
    try {
      const vtxos = await new TachiSdkAdapter().listOwnerVtxos(vault.xOnlyKey);
      spendableSats = vtxos.reduce((sum, vtxo) => sum + vtxo.amountSats, 0n).toString();
    } catch (error) {
      app.log?.warn?.({ err: error }, "merchant key balance unreadable");
    }
  }
  // Merchant-held key: the deposit (vault) address derives from the
  // public key + live quorum. Best-effort on this read — a daemon
  // hiccup must not hide the vault — and never in tests, where no
  // daemon exists. The address a payment actually uses is derived
  // again at pay time and recorded on the payment.
  let derivedVaultAddress: string | null = null;
  if (vault.custody === "merchant" && vault.xOnlyKey && process.env.NODE_ENV !== "test" && isTachiFundEnabled()) {
    try {
      derivedVaultAddress = (await deriveMerchantVaultAddress(vault.xOnlyKey)).vaultAddress;
    } catch (error) {
      app.log?.warn?.({ err: error }, "merchant vault address derivation unreadable");
    }
  }
  return envelope(request.id, { ...vault, spendableSats, derivedVaultAddress });
});

app.post("/api/tachi/invoices/:id/pay-vault", async (request: any, reply) => {
  if (!authorizeInvoicePayer(request, reply, request.params.id)) return;
  const aggregate = aggregates.get(request.params.id);
  if (!aggregate) return reply.code(404).send(envelope(request.id, null, { error: "invoice not found" }));
  if (aggregate.sandbox) {
    return reply.code(409).send(envelope(request.id, null, { error: "This is a test invoice. Use test payment. No bitcoin moves." }));
  }
  if (!isTachiFundEnabled()) {
    return reply.code(503).send(envelope(request.id, null, { error: "Tachi merchant settlement is not enabled: set SATSLOOM_TACHI_FUND_ENABLED=true to opt in." }));
  }
  if (aggregate.invoice.status !== "pending") {
    return reply.code(409).send(envelope(request.id, null, { error: `Invoice is ${aggregate.invoice.status}; only a pending invoice can be paid through the merchant vault` }));
  }
  // No expiry refusal here: a watcher started (or still running) after
  // expiry is how a late deposit is reconciled and settled flagged late.
  // The checkout page offers no payment actions after expiry.
  const { summary: existingSummary, vaultPayments } = invoicePaymentState(aggregate);
  if (existingSummary.amountReceivedSats > 0n) {
    const failed = vaultPayments.find((payment) => payment.status === "failed");
    return reply.code(409).send(envelope(request.id, null, {
      error: failed
        ? `This invoice already has ${existingSummary.amountReceivedSats} sats claimed (${existingSummary.amountRemainingSats} still owed). Retry payment ${failed.id} to keep watching for the remainder instead of starting a second watcher.`
        : `This invoice already has ${existingSummary.amountReceivedSats} sats claimed (${existingSummary.amountRemainingSats} still owed); its existing payment owns the remainder.`,
    }));
  }
  const inFlight = inFlightTachiPayment(aggregate.invoice.id);
  if (inFlight) {
    return reply.code(409).send(envelope(request.id, null, { error: `A ${inFlight.rail} payment for this invoice is already in flight (payment ${inFlight.id}); wait for it to settle or fail before starting another` }));
  }
  const merchantVault = getMerchantVault(aggregateStoreId(aggregate));
  if (!merchantVault) {
    return reply.code(409).send(envelope(request.id, null, { error: "No merchant vault exists yet; create one first (POST /api/tachi/merchant-vault)" }));
  }
  // Merchant-held key: derive the deposit address from the public key
  // and the live quorum before extending expiry or starting anything.
  // The merchant signs the registration in the console after the
  // deposit confirms; checkout copy says the invoice is not Paid
  // until they do.
  let derived;
  if (merchantVault.custody === "merchant") {
    try {
      derived = await deriveMerchantVaultAddress(merchantVault.xOnlyKey);
    } catch (error) {
      return reply.code(502).send(envelope(request.id, null, {
        error: `The deposit address for this store's key could not be derived right now, so on-chain pay did not start. Instant pay still works. ${error instanceof Error ? error.message : String(error)}`,
      }));
    }
  }
  let payment;
  try {
    payment = startTachiPayVaultPayment(
      aggregate.invoice.id,
      aggregate.invoice.amountSats,
      tachiPayVaultHandlers,
      aggregateStoreId(aggregate),
      { derived, invoiceExpiresAt: aggregate.invoice.expiresAt },
    );
  } catch (error) {
    return reply.code(409).send(envelope(request.id, null, { error: error instanceof Error ? error.message : String(error) }));
  }
  persist();
  return reply.code(202).send(envelope(request.id, payment));
});

app.get("/api/tachi/invoices/:id/pay-vault/:paymentId", async (request: any, reply) => {
  const payment = getTachiPayVaultPayment(request.params.paymentId);
  if (!payment || payment.invoiceId !== request.params.id) {
    return reply.code(404).send(envelope(request.id, null, { error: `No pay-to-vault payment ${request.params.paymentId} for invoice ${request.params.id}` }));
  }
  return envelope(request.id, payment);
});

app.post("/api/tachi/invoices/:id/pay-vault/:paymentId/retry", async (request: any, reply) => {
  if (!authorizeInvoicePayer(request, reply, request.params.id)) return;
  if (!isTachiFundEnabled()) {
    return reply.code(503).send(envelope(request.id, null, { error: "Tachi merchant settlement is not enabled: set SATSLOOM_TACHI_FUND_ENABLED=true to opt in." }));
  }
  // Cross-rail in-flight guard: an instant payment settling for this invoice
  // must not race a retried vault watcher to settle it a second time. (The
  // retry function itself guards against a second vault watcher.)
  const instantInFlight = listTachiPayInstantPayments().find(
    (payment) => payment.invoiceId === request.params.id && payment.status === "paying",
  );
  if (instantInFlight) {
    return reply.code(409).send(envelope(request.id, null, { error: `A tachi-pay-instant payment for this invoice is already in flight (payment ${instantInFlight.id}); wait for it to settle or fail before retrying this one` }));
  }
  let payment;
  try {
    payment = retryTachiPayVaultPayment(request.params.paymentId, tachiPayVaultHandlers);
  } catch (error) {
    return reply.code(409).send(envelope(request.id, null, { error: error instanceof Error ? error.message : String(error) }));
  }
  if (!payment || payment.invoiceId !== request.params.id) {
    return reply.code(404).send(envelope(request.id, null, { error: `No pay-to-vault payment ${request.params.paymentId} for invoice ${request.params.id}` }));
  }
  return reply.code(202).send(envelope(request.id, payment));
});

/**
 * Merchant-signed deposit registration (own-key pay-to-vault). The
 * console lists deposits waiting for the merchant's signature, asks
 * for the unsigned registration fields, signs in the browser with the
 * SatsLoom vault words, and submits the signed hex. Console-only:
 * store API keys resolve to "admin" scope for these routes and are
 * denied; the store is the caller's session/operator store.
 */
function registrationStore(request: any, reply: any): string | null {
  const auth = authOf(request);
  if (auth.kind === "apiKey") {
    reply.code(403).send(envelope(request.id, null, { error: "Store API keys cannot do that. Sign in to the console instead." }));
    return null;
  }
  if (!auth.storeId) {
    reply.code(401).header("www-authenticate", "Bearer").send(envelope(request.id, null, { error: "Sign in to continue." }));
    return null;
  }
  return auth.storeId;
}

app.get("/api/merchant/deposit-registrations", async (request: any, reply) => {
  const storeId = registrationStore(request, reply);
  if (!storeId) return;
  const rows = listAwaitingMerchantSignature(storeId).map((payment) => ({
    paymentId: payment.id,
    invoiceId: payment.invoiceId,
    amountSats: payment.amountSats,
    vaultAddress: payment.vaultAddress,
    deposit: payment.deposit,
    error: payment.error,
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt,
  }));
  return envelope(request.id, { registrations: rows }, { simulation: false });
});

app.post("/api/merchant/deposit-registrations/:paymentId/prepare", async (request: any, reply) => {
  const storeId = registrationStore(request, reply);
  if (!storeId) return;
  try {
    const outcome = await prepareMerchantRegistration(request.params.paymentId, storeId);
    if ("alreadyRegisteredVtxoId" in outcome) {
      const payment = await settleAlreadyRegistered(request.params.paymentId, outcome.alreadyRegisteredVtxoId, tachiPayVaultHandlers, storeId);
      persist();
      return envelope(request.id, { alreadyRegistered: true, payment }, { simulation: false, executed: true });
    }
    return envelope(request.id, { prepared: outcome.prepared }, { simulation: false, executed: false });
  } catch (error) {
    return reply.code(409).send(envelope(request.id, null, { error: error instanceof Error ? error.message : String(error), simulation: false, executed: false }));
  }
});

app.post("/api/merchant/deposit-registrations/:paymentId/submit", async (request: any, reply) => {
  const storeId = registrationStore(request, reply);
  if (!storeId) return;
  const signedTxHex = typeof request.body?.signedTxHex === "string" ? request.body.signedTxHex.trim() : "";
  const prepared = request.body?.prepared;
  if (!/^[0-9a-fA-F]+$/.test(signedTxHex) || !prepared || typeof prepared !== "object") {
    return reply.code(400).send(envelope(request.id, null, { error: "Send the signed registration as hex, with the prepared fields you signed." }));
  }
  try {
    const payment = await submitMerchantRegistration(request.params.paymentId, signedTxHex, prepared, tachiPayVaultHandlers, storeId);
    persist();
    return envelope(request.id, { payment }, { simulation: false, executed: true });
  } catch (error) {
    return reply.code(409).send(envelope(request.id, null, { error: error instanceof Error ? error.message : String(error), simulation: false, executed: false }));
  }
});

/**
 * Instant merchant settlement (Tachi team feedback, 2026-11-28).
 *
 * The demo customer vault pays the invoice with an owner-signed Tachi
 * transfer to the merchant's x-only key — never to the merchant vault's
 * P2TR address, whose Taproot output key is held by nobody, so VTXOs paid
 * there are stranded. No L1 transaction, no
 * block confirmation on the payment leg. The transfer commits on the Tachi
 * ledger in seconds; the API waits for the commit and marks the invoice
 * paid, with the transfer hash, merchant VTXO id, epoch, and Tachi
 * Explorer links as the evidence. There is deliberately no mempool.space
 * link anywhere in this flow: the payment is a Tachi transaction, and the
 * Tachi Explorer is the verification.
 *
 * The change VTXO is owned by the customer vault's own x-only key, so it
 * becomes the next payment's input; a vault with no spendable VTXO fails
 * here with "top it up first" (POST /api/tachi/customer-vault/top-up).
 * The merchant VTXO is owned by the merchant's key, so the merchant can
 * re-spend it with their own signature.
 */
app.post("/api/tachi/invoices/:id/pay-instant", async (request: any, reply) => {
  if (!authorizeInvoicePayer(request, reply, request.params.id)) return;
  const aggregate = aggregates.get(request.params.id);
  if (!aggregate) return reply.code(404).send(envelope(request.id, null, { error: "invoice not found" }));
  if (aggregate.sandbox) {
    return reply.code(409).send(envelope(request.id, null, { error: "This is a test invoice. Use test payment. No bitcoin moves." }));
  }
  if (aggregate.invoice.status !== "pending") {
    return reply.code(409).send(envelope(request.id, null, { error: `Invoice is ${aggregate.invoice.status}; only a pending invoice can be paid instantly` }));
  }
  if (Date.parse(aggregate.invoice.expiresAt) <= Date.now()) {
    return reply.code(409).send(envelope(request.id, null, { error: "Invoice expired before a payment was started. Issue a new invoice." }));
  }
  const inFlight = inFlightTachiPayment(aggregate.invoice.id);
  // After a partial vault deposit the customer may settle the remainder
  // instantly; the watcher is cancelled on settlement so it cannot claim a
  // stray top-up afterwards. A merely-watching vault payment (nothing
  // received yet) still blocks: its deposit may already be in flight.
  const { summary: instantSummary, vaultPayments: instantVaultPayments } = invoicePaymentState(aggregate);
  const partialVaultInFlight = inFlight?.rail === "tachi-pay-vault"
    && instantVaultPayments.some((payment) => payment.id === inFlight.id && payment.status === "partial");
  if (inFlight && !partialVaultInFlight) {
    return reply.code(409).send(envelope(request.id, null, { error: `A ${inFlight.rail} payment for this invoice is already in flight (payment ${inFlight.id}); wait for it to settle or fail before starting another` }));
  }
  const instantAmountSats = instantSummary.amountRemainingSats;
  if (instantAmountSats <= 0n) {
    return reply.code(409).send(envelope(request.id, null, { error: "This invoice is already covered by claimed deposits; no instant payment is needed." }));
  }
  // Demo-pool guard: a registered store may only spend a small
  // lifetime allowance from the operator-funded customer vault (see
  // tachi-pay-instant.ts). Checked before the vault existence checks
  // so the refusal is deterministic, and again inside
  // startTachiPayInstantPayment as the race-proof backstop.
  const poolStatus = getPayInstantPoolStatus();
  const demoRefusal = payInstantDemoRefusal(
    aggregateStoreId(aggregate),
    instantAmountSats,
    listTachiPayInstantPayments(),
    poolStatus.usableSats === null ? null : BigInt(poolStatus.usableSats),
  );
  if (demoRefusal) {
    return reply.code(403).send(envelope(request.id, null, { error: demoRefusal }));
  }
  if (!isTachiFundEnabled()) {
    return reply.code(503).send(envelope(request.id, null, { error: "Tachi instant settlement is not enabled: set SATSLOOM_TACHI_FUND_ENABLED=true to opt in." }));
  }
  if (!getMerchantVault(aggregateStoreId(aggregate))) {
    return reply.code(409).send(envelope(request.id, null, { error: "No merchant vault exists yet; create one first (POST /api/tachi/merchant-vault)" }));
  }
  if (!getCustomerVault()) {
    return reply.code(409).send(envelope(request.id, null, { error: "No customer vault exists yet; import one first" }));
  }
  let payment;
  try {
    payment = startTachiPayInstantPayment(aggregate.invoice.id, instantAmountSats, onTachiPayInstantSettled, aggregateStoreId(aggregate));
  } catch (error) {
    return reply.code(409).send(envelope(request.id, null, { error: error instanceof Error ? error.message : String(error) }));
  }
  persist();
  return reply.code(202).send(envelope(request.id, payment));
});

app.get("/api/tachi/invoices/:id/pay-instant/:paymentId", async (request: any, reply) => {
  const payment = getTachiPayInstantPayment(request.params.paymentId);
  if (!payment || payment.invoiceId !== request.params.id) {
    return reply.code(404).send(envelope(request.id, null, { error: `No instant payment ${request.params.paymentId} for invoice ${request.params.id}` }));
  }
  return envelope(request.id, payment);
});

/**
 * The demo customer vault: its address, its live spendable balance (the
 * user-key-owned VTXOs a deposit minted — the vault-key-owned change of a
 * past payment is not counted, because the customer key cannot spend it),
 * and the top-up's last recorded state. No mnemonic, ever.
 */
/* Operator-approved instant allowances: list every store with usage,
   grant a trusted store a larger cap, or revoke back to defaults.
   Operator token only (requireOperatorStrict); grants are audited and
   can never promise more remaining sats than the pool holds usable. */
function operatorAllowanceView() {
  const payments = listTachiPayInstantPayments();
  return {
    pool: getPayInstantPoolStatus(),
    stores: listStores()
      .filter((store) => store.id !== LEGACY_STORE_ID)
      .map((store) => ({
        store: publicStore(store),
        allowance: payInstantDemoAllowance(store.id, payments),
        grant: getPayInstantGrant(store.id),
      })),
    audit: listPayInstantGrantAudit(20),
  };
}

app.get("/api/operator/pay-instant-allowances", async (request: any, reply) => {
  if (!requireOperatorStrict(request, reply)) return;
  return envelope(request.id, operatorAllowanceView());
});

app.put("/api/operator/pay-instant-allowances/:storeId", async (request: any, reply) => {
  if (!requireOperatorStrict(request, reply)) return;
  const storeId = String(request.params.storeId);
  if (storeId === LEGACY_STORE_ID) {
    return reply.code(400).send(envelope(request.id, null, { error: "The legacy operator store is already uncapped; it needs no grant." }));
  }
  if (!listStores().some((store) => store.id === storeId)) {
    return reply.code(404).send(envelope(request.id, null, { error: "store not found" }));
  }
  const body = (request.body ?? {}) as Record<string, unknown>;
  const validation = validateGrantCaps(body.perInvoiceCapSats, body.lifetimeCapSats);
  if (!validation.ok) {
    return reply.code(400).send(envelope(request.id, null, { error: validation.error }));
  }
  // Pool protection at grant time: the remaining sats this grant
  // promises, plus every other approved store's remaining promise,
  // must fit inside the pool's usable balance when it is known.
  const payments = listTachiPayInstantPayments();
  const pool = getPayInstantPoolStatus();
  if (pool.usableSats !== null) {
    const usable = BigInt(pool.usableSats);
    const own = payInstantDemoAllowance(storeId, payments);
    const ownUsed = BigInt(own.storeUsedSats);
    const ownRemaining = validation.lifetimeCapSats > ownUsed ? validation.lifetimeCapSats - ownUsed : 0n;
    let otherRemaining = 0n;
    for (const grant of listPayInstantGrants()) {
      if (grant.storeId === storeId) continue;
      otherRemaining += BigInt(payInstantDemoAllowance(grant.storeId, payments).storeRemainingSats ?? "0");
    }
    if (ownRemaining + otherRemaining > usable) {
      return reply.code(400).send(envelope(request.id, null, {
        error: `That grant promises ${ownRemaining.toLocaleString("en-US")} sats still to spend, but the demo pool has ${usable.toLocaleString("en-US")} sats usable${otherRemaining > 0n ? ` and ${otherRemaining.toLocaleString("en-US")} already promised to other approved stores` : ""}. Grant within the pool, or top the pool up first.`,
      }));
    }
  }
  const grant = setPayInstantGrant(storeId, validation.perInvoiceCapSats, validation.lifetimeCapSats);
  return envelope(request.id, { grant, ...operatorAllowanceView() });
});

app.delete("/api/operator/pay-instant-allowances/:storeId", async (request: any, reply) => {
  if (!requireOperatorStrict(request, reply)) return;
  const storeId = String(request.params.storeId);
  if (!revokePayInstantGrant(storeId)) {
    return reply.code(404).send(envelope(request.id, null, { error: "That store has no operator-approved allowance to revoke." }));
  }
  return envelope(request.id, operatorAllowanceView());
});

app.get("/api/tachi/customer-vault", async (request: any, reply) => {
  const vault = getCustomerVault();
  if (!vault) return reply.code(404).send(envelope(request.id, null, { error: "No customer vault exists yet; import one first" }));
  let spendable = null;
  try {
    const live = await getCustomerVaultSpendable();
    if (live) {
      spendable = {
        spendableSats: live.spendableSats.toString(),
        vtxos: live.vtxos.map((vtxo) => ({ id: vtxo.id, amountSats: vtxo.amountSats.toString() })),
      };
    }
  } catch (error) {
    // The daemon read failed; report the vault without a live balance
    // rather than failing the whole read.
    app.log?.warn?.({ err: error }, "customer vault spendable balance unreadable; returning vault without it");
  }
  return envelope(request.id, { ...vault, spendable, topUp: getCustomerTopUp() });
});

/**
 * Tops the customer vault up with one fresh spendable VTXO (one 50,000-sat
 * L1 deposit from the completed fund run, then register). The L1
 * confirmation takes ~10 minutes on signet, so this runs in the background:
 * POST returns 202 with the top-up's state at start, and GET
 * /api/tachi/customer-vault reports its progress. A vault that already
 * holds a spendable VTXO is not deposited into again.
 */
app.post("/api/tachi/customer-vault/top-up", async (request: any, reply) => {
  if (!requireOperator(request, reply)) return;
  if (!isTachiFundEnabled()) {
    return reply.code(503).send(envelope(request.id, null, { error: "Tachi instant settlement is not enabled: set SATSLOOM_TACHI_FUND_ENABLED=true to opt in." }));
  }
  if (!getCustomerVault()) {
    return reply.code(409).send(envelope(request.id, null, { error: "No customer vault exists yet; import one first" }));
  }
  try {
    const topUp = startCustomerVaultTopUp();
    return reply.code(202).send(envelope(request.id, topUp));
  } catch (error) {
    return reply.code(409).send(envelope(request.id, null, { error: error instanceof Error ? error.message : String(error) }));
  }
});

app.get("/api/merchant", async (request: any) => {
  // Public legacy identity for checkout pages; a signed-in merchant (or
  // key/operator) sees their own store instead.
  const storeId = authOf(request).storeId ?? LEGACY_STORE_ID;
  return envelope(request.id, {
    ...merchant,
    id: storeId === LEGACY_STORE_ID ? merchant.id : storeId,
    storeId,
    name: storeDisplayName(storeId),
    currency: getStoreSettings(storeId).currency,
    sandbox: getStoreSettings(storeId).sandbox,
  });
});

app.get("/api/overview", async (request: any) => {
  const auth = authOf(request);
  const storeId = auth.storeId ?? LEGACY_STORE_ID;
  const sandbox = getStoreSettings(storeId).sandbox;
  const all = [...aggregates.values()].filter(
    (item) => aggregateStoreId(item) === storeId && (item.sandbox === true) === sandbox,
  );
  const settled = all.filter((item) => item.lifecycle === "SETTLED");
  const refunded = all.filter((item) => item.lifecycle === "REFUNDED");
  const pending = all.filter((item) => {
    const status = invoicePaymentState(item).merchantStatus;
    return status === "New" || status === "Processing";
  });
  const settledSats = settled.reduce((sum, item) => sum + item.invoice.amountSats, 0n);
  const realSettled = settled.filter((item) => item.settlement?.simulation === false);
  return envelope(request.id, {
    storeName: storeDisplayName(storeId),
    invoiceCount: all.length,
    settledCount: settled.length,
    settledSats,
    pendingCount: pending.length,
    pendingSats: pending.reduce((sum, item) => sum + invoicePaymentState(item).summary.amountRemainingSats, 0n),
    excessSats: settled.reduce((sum, item) => sum + invoicePaymentState(item).summary.excessSats, 0n),
    refundedSats: refunded.reduce((sum, item) => sum + item.invoice.amountSats, 0n),
    revenueSats: settledSats,
    // The finite demo pool pay-instant spends from is global operator
    // infrastructure, not a merchant balance: only the operator (and the
    // local demo) sees its usable balance and low-pool warning.
    payInstantPool: auth.kind === "admin" || auth.kind === "demo" ? getPayInstantPoolStatus() : null,
    // This store's own instant allowance and what is left of it, so a
    // merchant sees the cap before a customer hits it at checkout.
    payInstantDemo: payInstantDemoAllowance(storeId, listTachiPayInstantPayments()),
    routingLiquiditySats: 0n,
    simulatedRoutingLiquiditySats: 1_350_000n,
    reservedLiquiditySats: liquidity.reservedSats,
  }, { simulation: realSettled.length === 0 });
});

app.get("/api/liquidity", async (request) => envelope(request.id, liquidity, { simulation: true }));
app.get("/api/transactions", async (request: any) => {
  const storeId = authOf(request).storeId ?? LEGACY_STORE_ID;
  const rows = [...transactions.values()].filter((row) => {
    const aggregate = aggregates.get(row.invoiceId);
    return aggregate ? aggregateStoreId(aggregate) === storeId : storeId === LEGACY_STORE_ID;
  });
  const simulation = rows.length === 0 || rows.every((row) => row.simulation !== false);
  return envelope(request.id, rows, { simulation });
});
app.get("/api/refunds", async (request: any) => {
  const storeId = authOf(request).storeId ?? LEGACY_STORE_ID;
  const rows = [...refunds.values()].filter((row) => recordStoreId(row) === storeId);
  return envelope(request.id, rows, { simulation: true });
});
app.get("/api/payouts", async (request: any) => {
  const storeId = authOf(request).storeId ?? LEGACY_STORE_ID;
  const rows = [...payouts.values()].filter((row) => recordStoreId(row) === storeId);
  return envelope(request.id, rows, { simulation: true });
});

/** null = invalid, undefined = omitted. */
function optionalText(value: unknown, max: number): string | undefined | null {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return null;
  const trimmed = value.trim().slice(0, max);
  if (!trimmed || /[\u0000-\u001f]/.test(trimmed)) return null;
  return trimmed;
}

function optionalEmail(value: unknown): string | undefined | null {
  const text = optionalText(value, 200);
  if (text === undefined || text === null) return text;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) ? text : null;
}

function optionalRedirect(value: unknown): string | undefined | null {
  const text = optionalText(value, 500);
  if (text === undefined || text === null) return text;
  let url: URL;
  try { url = new URL(text); } catch { return null; }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.username || url.password) return null;
  if (url.protocol === "http:" && local) return url.toString();
  if (url.protocol === "https:") return url.toString();
  return null;
}

/**
 * Issues a merchant invoice and a one-invoice checkout token.
 * The token is returned once, in this response. Reads of the invoice never include it.
 */
async function issueMerchantInvoice(body: any, options?: { sandbox?: boolean; paymentLinkId?: string; storeId?: string; posCart?: PosCart }): Promise<{ error?: string; invoice?: Invoice; aggregate?: InvoiceAggregate; checkoutToken?: string; webhookUrl?: string | null }> {
  if (body?.currency !== undefined && body?.currency !== "" && body?.currency !== "sats" && body?.currency !== "USD" && body?.currency !== "NGN") {
    return { error: "currency must be sats, USD, or NGN" };
  }
  const currency = body?.currency === "USD" || body?.currency === "NGN" ? body.currency : "sats";
  let amountSats: bigint | null;
  let pricing: LockedPrice | undefined;
  if (currency === "sats") {
    amountSats = parseSats(body?.amountSats);
    if (amountSats === null) return { error: "amountSats must be a positive integer within the Bitcoin supply" };
  } else {
    const rawAmount = typeof body?.amount === "number" ? body.amount.toFixed(2) : typeof body?.amount === "string" ? body.amount : "";
    const quoted = await quoteFiat(currency, rawAmount);
    if ("error" in quoted) return { error: quoted.error };
    amountSats = quoted.sats;
    pricing = {
      currency,
      amount: quoted.canonical,
      amountSats: quoted.sats.toString(),
      btcPrice: String(currency === "USD" ? quoted.prices.usd : quoted.prices.ngn),
      source: quoted.prices.source,
      fallback: quoted.prices.fallback,
      note: quoted.prices.note,
      lockedAt: new Date().toISOString(),
    };
  }
  if (amountSats === null) return { error: "amountSats must be a positive integer within the Bitcoin supply" };
  const description = typeof body?.memo === "string" ? body.memo : typeof body?.description === "string" ? body.description : undefined;
  const memo = optionalText(description, 200);
  if (memo === null) return { error: "description must be plain text" };
  const orderId = optionalText(body?.orderId, 64);
  if (orderId === null) return { error: "orderId must be plain text up to 64 characters" };
  const buyerEmail = optionalEmail(body?.buyerEmail);
  if (buyerEmail === null) return { error: "buyerEmail must be an email address" };
  const redirectUrl = optionalRedirect(body?.redirectUrl);
  if (redirectUrl === null) return { error: "redirectUrl must be an https URL, or http://localhost" };
  const rawWebhookUrl = typeof body?.webhookUrl === "string" ? body.webhookUrl.trim() : "";
  const webhookUrl = rawWebhookUrl ? validatedWebhookUrl(rawWebhookUrl) : null;
  if (rawWebhookUrl && !webhookUrl) {
    return { error: "Webhook URL requires HTTPS, an exact SATSLOOM_WEBHOOK_ALLOWED_ORIGINS match, and SATSLOOM_WEBHOOK_SECRET (legacy per-invoice URL; webhook endpoints in the console need no server configuration)" };
  }
  // Configurable expiry (BTCPay-style), 15 minutes by default. A payment
  // covering after expiry still settles, flagged late.
  if (body?.expirySeconds !== undefined
    && (!Number.isInteger(body.expirySeconds) || body.expirySeconds <= 0 || body.expirySeconds > 86_400)) {
    return { error: "expirySeconds must be an integer between 1 and 86400" };
  }
  const expirySeconds = body?.expirySeconds ?? 15 * 60;
  const now = new Date();
  const invoice: Invoice = {
    id: crypto.randomUUID(),
    amountSats,
    memo: memo || undefined,
    orderId,
    buyerEmail,
    redirectUrl,
    status: "created",
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + expirySeconds * 1000).toISOString(),
  };
  const checkoutToken = newCheckoutToken();
  const aggregate = markQuoted(createInvoiceAggregate(invoice));
  aggregate.checkoutTokenHash = hashCheckoutToken(checkoutToken);
  aggregate.pricing = pricing;
  aggregate.storeId = options?.storeId || LEGACY_STORE_ID;
  aggregate.sandbox = options?.sandbox ?? getStoreSettings(aggregate.storeId).sandbox;
  if (options?.paymentLinkId) aggregate.paymentLinkId = options.paymentLinkId;
  if (options?.posCart) aggregate.posCart = options.posCart;
  aggregates.set(invoice.id, aggregate);
  quotes.set(invoice.id, createDemoQuote(invoice));
  if (webhookUrl) webhookUrls.set(invoice.id, webhookUrl);
  publishInvoiceEvent(invoice.id, "invoice.created", {
    invoiceId: invoice.id,
    amountSats: invoice.amountSats.toString(),
    orderId: invoice.orderId,
    memo: invoice.memo,
    sandbox: aggregate.sandbox === true,
    simulation: demoMode || aggregate.sandbox === true,
  });
  persist();
  return { invoice, aggregate, checkoutToken, webhookUrl };
}

app.post("/api/invoices", async (request: any, reply) => {
  // Invoice creation is merchant work (POS charging included): a session,
  // a store key with invoices:write, the operator, or the local demo.
  // The preHandler already refused the unauthenticated in production.
  const auth = authOf(request);
  const storeId = auth.storeId ?? LEGACY_STORE_ID;
  if (hasInvalidIdempotencyKey(request)) return reply.code(400).send(envelope(request.id, null, { error: "Idempotency-Key must be 8-200 safe characters" }));
  const outcome = await withIdempotency(`invoice.create:${storeId}`, request, async () => {
  const issued = await issueMerchantInvoice(request.body, {
    sandbox: auth.kind === "apiKey" ? auth.key.sandbox : undefined,
    storeId,
  });
  if (!issued.invoice || !issued.aggregate || !issued.checkoutToken) {
    return { status: 400, remember: false, body: envelope(request.id, null, { error: issued.error ?? "Could not create invoice" }) };
  }
  const response = envelope(request.id, {
    ...issued.invoice,
    lifecycle: issued.aggregate.lifecycle,
    merchantStatus: merchantInvoiceStatus(issued.aggregate),
    storeId,
    storeName: storeDisplayName(storeId),
    checkoutToken: issued.checkoutToken,
    checkoutUrl: `/#checkout/${issued.invoice.id}/${issued.checkoutToken}`,
    paymentUrl: `/#checkout/${issued.invoice.id}`,
    pricing: issued.aggregate?.pricing,
    sandbox: issued.aggregate?.sandbox === true,
    payInstantDemo: payInstantDemoAllowance(storeId, listTachiPayInstantPayments()),
  }, { simulation: demoMode });
  return { status: 200, body: response };
  });
  return reply.code(outcome.status).send(outcome.body);
});

app.post("/api/checkout/session", async (request: any, reply) => {
  // Like invoice creation: merchant-authenticated (session or store key).
  const auth = authOf(request);
  const storeId = auth.storeId ?? LEGACY_STORE_ID;
  if (hasInvalidIdempotencyKey(request)) return reply.code(400).send(envelope(request.id, null, { error: "Idempotency-Key must be 8-200 safe characters" }));
  const outcome = await withIdempotency(`checkout.session:${storeId}`, request, async () => {
  const issued = await issueMerchantInvoice({
    ...request.body,
    memo: typeof request.body?.memo === "string" ? request.body.memo : `Order ${request.body?.orderId ?? ""}`.trim(),
  }, { sandbox: auth.kind === "apiKey" ? auth.key.sandbox : undefined, storeId });
  if (!issued.invoice || !issued.checkoutToken) {
    return { status: 400, remember: false, body: envelope(request.id, null, { error: issued.error ?? "Could not open checkout" }) };
  }
  const invoice = issued.invoice;
  const response = envelope(request.id, {
    checkoutSessionId: crypto.randomUUID(),
    invoiceId: invoice.id,
    amountSats: invoice.amountSats.toString(),
    memo: invoice.memo,
    orderId: invoice.orderId,
    paymentStatus: invoice.status,
    paymentUrl: `/#checkout/${invoice.id}`,
    checkoutUrl: `/#checkout/${invoice.id}/${issued.checkoutToken}`,
    checkoutToken: issued.checkoutToken,
    qrPayload: null,
    simulation: demoMode,
    invoice,
  }, { simulation: demoMode });
  return { status: 200, body: response };
  });
  return reply.code(outcome.status).send(outcome.body);
});

app.get("/api/invoices", async (request: any, reply) => {
  const storeId = authOf(request).storeId ?? LEGACY_STORE_ID;
  const query = request.query ?? {};
  const books = query.books === "all" || query.books === "test" || query.books === "live"
    ? query.books
    : (getStoreSettings(storeId).sandbox ? "test" : "live");
  const statusFilter = typeof query.status === "string" && query.status.trim() ? query.status.trim().toLowerCase() : "";
  const q = typeof query.q === "string" ? query.q.trim().toLowerCase() : "";
  const limitRaw = Number(query.limit ?? 100);
  const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.floor(limitRaw))) : 100;
  const seen = new Set<string>();
  const rows = [...aggregates.values()]
    .filter((aggregate) => aggregateStoreId(aggregate) === storeId)
    .map((aggregate) => invoiceView(aggregate, false))
    .filter((row) => {
      if (seen.has(row.id)) return false;
      seen.add(row.id);
      return true;
    })
    .filter((row) => books === "all" || (books === "test" ? row.sandbox === true : row.sandbox !== true))
    .filter((row) => !statusFilter || String(row.merchantStatus).toLowerCase() === statusFilter || (row.paymentExceptions ?? []).includes(statusFilter))
    .filter((row) => {
      if (!q) return true;
      const haystack = [row.id, row.orderId, row.memo, row.buyerEmail, row.merchantStatus].filter(Boolean).join(" ").toLowerCase();
      return haystack.includes(q);
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, limit);
  return envelope(request.id, { invoices: rows, count: rows.length });
});

/**
 * Merchant reporting export: one CSV row per invoice with payment
 * references joined in. Operator token or a store key with
 * invoices:read (the production gate enforces both; this route is not
 * public). Filters mirror the list: books, status, q, plus from/to
 * ISO dates on createdAt. No checkout token or hash ever rides it.
 */
app.get("/api/invoices/export.csv", async (request: any, reply) => {
  const storeId = authOf(request).storeId ?? LEGACY_STORE_ID;
  const query = request.query ?? {};
  const books = query.books === "all" || query.books === "test" || query.books === "live"
    ? query.books
    : (getStoreSettings(storeId).sandbox ? "test" : "live");
  const statusFilter = typeof query.status === "string" && query.status.trim() ? query.status.trim().toLowerCase() : "";
  const q = typeof query.q === "string" ? query.q.trim().toLowerCase() : "";
  const fromMs = typeof query.from === "string" && query.from ? Date.parse(query.from) : null;
  const toMs = typeof query.to === "string" && query.to ? Date.parse(query.to) : null;
  if ((query.from && !Number.isFinite(fromMs)) || (query.to && !Number.isFinite(toMs))) {
    return reply.code(400).send(envelope(request.id, null, { error: "from and to must be ISO dates" }));
  }
  const seen = new Set<string>();
  const rows = [...aggregates.values()]
    .filter((aggregate) => aggregateStoreId(aggregate) === storeId)
    .filter((aggregate) => {
      if (seen.has(aggregate.invoice.id)) return false;
      seen.add(aggregate.invoice.id);
      return true;
    })
    .map((aggregate) => ({ aggregate, view: invoiceView(aggregate, true) }))
    .filter(({ view }) => books === "all" || (books === "test" ? view.sandbox === true : view.sandbox !== true))
    .filter(({ view }) => !statusFilter || String(view.merchantStatus).toLowerCase() === statusFilter || (view.paymentExceptions ?? []).includes(statusFilter))
    .filter(({ view }) => {
      if (!q) return true;
      const haystack = [view.id, view.orderId, view.memo, view.buyerEmail, view.merchantStatus].filter(Boolean).join(" ").toLowerCase();
      return haystack.includes(q);
    })
    .filter(({ view }) => {
      const createdMs = Date.parse(view.createdAt);
      if (fromMs != null && createdMs < fromMs) return false;
      if (toMs != null && createdMs > toMs) return false;
      return true;
    })
    .sort((a, b) => Date.parse(a.view.createdAt) - Date.parse(b.view.createdAt))
    .map(({ view }) => {
      const payments = view.payments ?? [];
      return {
        id: view.id,
        createdAt: view.createdAt,
        expiresAt: view.expiresAt,
        status: String(view.merchantStatus),
        sandbox: view.sandbox === true,
        amountSats: String(view.amountSats),
        amountReceivedSats: String(view.amountReceivedSats ?? "0"),
        excessSats: String(view.excessSats ?? "0"),
        paymentExceptions: (view.paymentExceptions ?? []).join("; "),
        currency: view.pricing?.currency,
        fiatAmount: view.pricing?.amount,
        memo: view.memo,
        orderId: view.orderId,
        buyerEmail: view.buyerEmail,
        paymentRails: [...new Set(payments.map((payment) => payment.rail))].join("; "),
        paymentReferences: payments.map((payment) => payment.txid).filter(Boolean).join("; "),
        explorerUrls: payments.map((payment) => payment.explorerUrl).filter(Boolean).join("; "),
      };
    });
  return reply
    .header("content-type", "text/csv; charset=utf-8")
    .header("content-disposition", 'attachment; filename="satsloom-invoices.csv"')
    .send(buildInvoiceCsv(rows));
});

app.get("/api/invoices/:id", async (request: any, reply) => {
  const aggregate = aggregates.get(request.params.id);
  if (!aggregate || crossStoreMerchant(request, aggregate)) {
    return reply.code(404).send(envelope(request.id, null, { error: "invoice not found" }));
  }
  // The id alone (it travels in the checkout URL) only earns the
  // checkout-safe view; customer/order detail needs a capability.
  const view = invoiceReadAuthorized(request, aggregate)
    ? invoiceView(aggregate, true)
    : publicInvoiceView(aggregate);
  return envelope(request.id, view);
});

/**
 * Xverse app hand-off: the checkout bearer token must never travel through
 * the connect.xverse.app bridge URL (third-party query string/logs). The
 * phone browser exchanges it here for a single-use code (5 minutes, hash
 * stored); only that code rides the deep link, and the in-app page redeems
 * it for a fresh scoped checkout token. The original token stays valid in
 * the original tab.
 */
const CHECKOUT_HANDOFF_TTL_MS = 5 * 60_000;
const CHECKOUT_SESSION_TTL_MS = 24 * 60 * 60_000;

app.post("/api/invoices/:id/checkout-handoff", async (request: any, reply) => {
  const aggregate = aggregates.get(request.params.id);
  if (!aggregate) return reply.code(404).send(envelope(request.id, null, { error: "invoice not found" }));
  const authorization = typeof request.headers.authorization === "string" ? request.headers.authorization : undefined;
  // Issuance is original-token only: a redeemed session token keeps
  // read/pay for its 24h, but must not mint further handoffs, or that
  // expiry would be illusory (each redemption would renew it forever).
  const auth = authOf(request);
  const authorized = (demoMode && auth.kind === "demo")
    || checkoutTokenMatches(aggregate.checkoutTokenHash, presentedCheckoutToken(authorization))
    || (auth.kind === "session" && auth.storeId === aggregateStoreId(aggregate))
    || (adminToken && isValidAdminToken(bearerToken(request)));
  if (!authorized) {
    return reply.code(401).header("www-authenticate", "Checkout").send(envelope(request.id, null, {
      error: "A checkout token for this invoice is required (Authorization: Checkout <token>).",
    }));
  }
  const now = Date.now();
  aggregate.checkoutHandoffs = (aggregate.checkoutHandoffs ?? []).filter(
    (handoff) => !handoff.redeemedAt && Date.parse(handoff.expiresAt) > now,
  );
  const code = newCheckoutToken();
  const expiresAt = new Date(now + CHECKOUT_HANDOFF_TTL_MS).toISOString();
  aggregate.checkoutHandoffs.push({ codeHash: hashCheckoutToken(code), expiresAt });
  persist();
  return envelope(request.id, { code, expiresAt });
});

app.post("/api/invoices/:id/checkout-handoff/redeem", async (request: any, reply) => {
  const aggregate = aggregates.get(request.params.id);
  if (!aggregate) return reply.code(404).send(envelope(request.id, null, { error: "invoice not found" }));
  const code = typeof request.body?.code === "string" ? request.body.code : "";
  const now = Date.now();
  const handoff = (aggregate.checkoutHandoffs ?? []).find(
    (entry) => !entry.redeemedAt && Date.parse(entry.expiresAt) > now && checkoutTokenMatches(entry.codeHash, code),
  );
  if (!handoff) {
    return reply.code(401).send(envelope(request.id, null, {
      error: "This hand-off link has expired or was already used. Go back to the original checkout tab and tap Open in Xverse app again.",
    }));
  }
  handoff.redeemedAt = new Date(now).toISOString();
  const checkoutToken = newCheckoutToken();
  const expiresAt = new Date(now + CHECKOUT_SESSION_TTL_MS).toISOString();
  aggregate.checkoutSessionTokenHashes = (aggregate.checkoutSessionTokenHashes ?? []).filter(
    (session) => Date.parse(session.expiresAt) > now,
  );
  aggregate.checkoutSessionTokenHashes.push({ tokenHash: hashCheckoutToken(checkoutToken), expiresAt });
  persist();
  return envelope(request.id, { checkoutToken, expiresAt });
});

app.post("/api/invoices/:id/test-pay", async (request: any, reply) => {
  const aggregate = aggregates.get(request.params.id);
  if (!aggregate || crossStoreMerchant(request, aggregate)) {
    return reply.code(404).send(envelope(request.id, null, { error: "invoice not found" }));
  }
  if (aggregate.sandbox !== true) {
    return reply.code(409).send(envelope(request.id, null, { error: "This is a live invoice. Test payment only works on a test-mode invoice.", executed: false }));
  }
  if (aggregate.lifecycle === "SETTLED") return envelope(request.id, invoiceView(aggregate, true), { simulation: true, idempotent: true, executed: false });
  if (aggregate.lifecycle === "REFUNDED" || aggregate.invoice.status === "refunded") {
    return reply.code(409).send(envelope(request.id, null, { error: "Invoice was refunded", simulation: true, executed: false }));
  }
  if (Date.parse(aggregate.invoice.expiresAt) <= Date.now()) {
    return reply.code(409).send(envelope(request.id, null, { error: "Invoice expired", simulation: true, executed: false }));
  }
  aggregate.invoice.status = "confirmed";
  aggregate.lifecycle = "SETTLED";
  aggregate.amountReceivedSats = aggregate.invoice.amountSats;
  aggregate.settlement = {
    id: crypto.randomUUID(),
    invoiceId: aggregate.invoice.id,
    routeId: "sandbox",
    status: "settled",
    txid: `sandbox-${aggregate.invoice.id.slice(0, 8)}`,
    simulation: true,
  };
  publishInvoiceEvent(aggregate.invoice.id, "invoice.settled", {
    invoiceId: aggregate.invoice.id,
    amountSats: aggregate.invoice.amountSats.toString(),
    orderId: aggregate.invoice.orderId,
    routeId: "sandbox",
    sandbox: true,
    simulation: true,
  });
  persist();
  return envelope(request.id, invoiceView(aggregate, true), { simulation: true, executed: false });
});

app.post("/api/invoices/:id/simulate-payment", async (request: any, reply) => {
  if (!requireSimulation(request, reply)) return;
  const aggregate = invoiceForMerchant(request, reply, request.params.id);
  if (!aggregate) return;
  try {
    const result = confirmPayment(aggregate);
    if (!result.idempotent) {
      publishInvoiceEvent(aggregate.invoice.id, "payment.confirmed", invoiceView(aggregate));
      persist();
    }
    return envelope(request.id, invoiceView(aggregate), { simulation: true, idempotent: result.idempotent });
  } catch (error) {
    return reply.code(409).send(envelope(request.id, null, { error: (error as Error).message, simulation: true }));
  }
});

app.get("/api/invoices/:id/events", async (request: any, reply: any) => {
  const aggregate = aggregates.get(request.params.id);
  if (!aggregate) return reply.code(404).send(envelope(request.id, null, { error: "invoice not found" }));
  // The stream carries full invoice detail (snapshot + settlement events),
  // so it needs the same capability as a detailed read. Clients without a
  // token poll the checkout-safe public view instead.
  if (crossStoreMerchant(request, aggregate)) {
    return reply.code(404).send(envelope(request.id, null, { error: "invoice not found" }));
  }
  if (!invoiceReadAuthorized(request, aggregate)) {
    return reply.code(401).header("www-authenticate", "Checkout").send(envelope(request.id, null, {
      error: "A checkout token for this invoice is required (Authorization: Checkout <token>).",
    }));
  }
  reply.hijack();
  const response = reply.raw;
  const headers: Record<string, string> = {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  };
  const eventOrigin = allowedBrowserOrigin(request.headers.origin);
  if (eventOrigin) headers["access-control-allow-origin"] = eventOrigin;
  response.writeHead(200, headers);
  response.write(`event: snapshot\ndata: ${JSON.stringify(jsonSafe(invoiceView(aggregate, true)))}\n\n`);
  const clients = eventClients.get(aggregate.invoice.id) ?? new Set<any>();
  clients.add(response);
  eventClients.set(aggregate.invoice.id, clients);
  request.raw.on("close", () => {
    clients.delete(response);
    if (!clients.size) eventClients.delete(aggregate.invoice.id);
  });
});

app.get("/api/invoices/:id/routes", async (request: any, reply) => {
  const aggregate = aggregates.get(request.params.id);
  if (aggregate && crossStoreMerchant(request, aggregate)) {
    return reply.code(404).send(envelope(request.id, null, { error: "invoice not found" }));
  }
  const quote = quotes.get(request.params.id);
  return quote ? envelope(request.id, quote, { simulation: true }) : reply.code(404).send(envelope(request.id, null, { error: "quote not found" }));
});

app.post("/api/invoices/:id/select-route", async (request: any, reply) => {
  if (!requireSimulation(request, reply)) return;
  const aggregate = invoiceForMerchant(request, reply, request.params.id);
  if (!aggregate) return;
  const quote = quotes.get(request.params.id);
  if (!aggregate || !quote) return reply.code(404).send(envelope(request.id, null, { error: "invoice or quote not found" }));
  try {
    const decision = selectSettlementRoute(aggregate, quote, merchant);
    publishInvoiceEvent(aggregate.invoice.id, "route.selected", { aggregate: invoiceView(aggregate), decision });
    persist();
    return envelope(request.id, decision, { simulation: true });
  } catch (error) {
    return reply.code(409).send(envelope(request.id, null, { error: (error as Error).message, simulation: true }));
  }
});

app.post("/api/invoices/:id/invalidate-best-route", async (request: any, reply) => {
  if (!requireSimulation(request, reply)) return;
  const aggregate = invoiceForMerchant(request, reply, request.params.id);
  if (!aggregate) return;
  const quote = quotes.get(request.params.id);
  if (!aggregate || !quote) return reply.code(404).send(envelope(request.id, null, { error: "invoice or quote not found" }));
  if (["SETTLED", "REFUNDED", "SETTLEMENT_FAILED", "REFUND_REQUIRED"].includes(aggregate.lifecycle)) {
    return reply.code(409).send(envelope(request.id, null, { error: "Route changes are closed for this terminal invoice state", simulation: true }));
  }
  const routeId = aggregate.decision?.selectedRouteId ?? quote.routes[0]?.id;
  const route = quote.routes.find((candidate) => candidate.id === routeId);
  if (route) route.available = false;
  publishInvoiceEvent(aggregate.invoice.id, "route.invalidated", { routeId, available: false });
  persist();
  return envelope(request.id, { invalidated: routeId, available: false }, { simulation: true });
});

app.post("/api/invoices/:id/settle", async (request: any, reply) => {
  if (!requireSimulation(request, reply)) return;
  const aggregate = invoiceForMerchant(request, reply, request.params.id);
  if (!aggregate) return;
  const quote = quotes.get(request.params.id);
  if (!aggregate || !quote) return reply.code(404).send(envelope(request.id, null, { error: "invoice or quote not found" }));
  try {
    let job = settlementJobs.get(aggregate.invoice.id);
    if (!job) {
      job = settleInvoice(aggregate, quote, merchant, async (route) => ({
        simulation: true,
        txid: `sim-${route.id}-${aggregate.invoice.id.slice(0, 8)}`,
      }));
      settlementJobs.set(aggregate.invoice.id, job);
      void job.then(() => settlementJobs.delete(aggregate.invoice.id), () => settlementJobs.delete(aggregate.invoice.id));
    }
    const result = await job;
    if (result.settlement.txid) transactions.set(result.settlement.txid, result.settlement);
    publishInvoiceEvent(aggregate.invoice.id, "invoice.settled", { settlement: result.settlement, aggregate: invoiceView(aggregate) });
    persist();
    return envelope(request.id, result.settlement, {
      simulation: true,
      idempotent: result.idempotent,
      fallbackHistory: aggregate.fallbackHistory,
    });
  } catch (error) {
    return reply.code(409).send(envelope(request.id, null, { error: (error as Error).message, simulation: true }));
  }
});

/**
 * Refunds compose with custody (should-fix tranche 2, item 4):
 * - Demo vault: this server signs the return transfer.
 * - Merchant-held key: the server prepares the unsigned transfer, the
 *   merchant signs in the browser with their SatsLoom vault words
 *   (never sent here), and submits the signed hex — the payout flow,
 *   aimed at the customer. Reservations hold the inputs meanwhile.
 * - Instant payments refund to the demo customer vault key by
 *   default (that pool paid; the refund refills it), or to a customer
 *   x-only key the merchant enters. Pay-to-vault customers paid from
 *   their own wallet, so their key must be entered; the refund then
 *   settles on the Tachi ledger, not back on L1.
 */
function refundCandidateCredits(storeId: string) {
  return [...aggregates.values()]
    .filter((item) => aggregateStoreId(item) === storeId && item.lifecycle === "SETTLED" && item.tachiCredit)
    .map((item) => item.tachiCredit!);
}

function completeTachiRefund(aggregate: InvoiceAggregate, refund: any) {
  aggregate.invoice.status = "refunded";
  aggregate.lifecycle = "REFUNDED";
  refunds.set(aggregate.invoice.id, refund);
  publishInvoiceEvent(aggregate.invoice.id, "invoice.refunded", { invoiceId: aggregate.invoice.id, refund, simulation: false });
  persist();
}

app.post("/api/invoices/:id/refund", async (request: any, reply) => {
  const aggregate = invoiceForMerchant(request, reply, request.params.id);
  if (!aggregate) return;
  const storeId = aggregateStoreId(aggregate);
  const reason = typeof request.body?.reason === "string" ? request.body.reason.slice(0, 200) : "Merchant requested refund";
  const tachiSettled = aggregate.settlement?.simulation === false &&
    (aggregate.settlement.routeId === "tachi-pay-instant" || aggregate.settlement.routeId === "tachi-pay-vault");
  if (tachiSettled) {
    const existing = refunds.get(aggregate.invoice.id);
    if (existing?.executed === true) return envelope(request.id, existing, { simulation: false, idempotent: true });
    if (existing?.status === "awaiting-signature" || existing?.status === "submitting") {
      const expired = existing.expiresAt && Date.parse(existing.expiresAt) <= Date.now();
      if (!expired || existing.submissionUncertain || existing.status === "submitting") {
        return envelope(request.id, existing, { simulation: false, executed: false, idempotent: true });
      }
      // Lapsed unsigned preparation: free the inputs and prepare fresh.
      releaseVtxoReservation(existing.id);
      refunds.delete(aggregate.invoice.id);
      persist();
    }
    if (!aggregate.tachiCredit) {
      return reply.code(409).send(envelope(request.id, null, { error: PAY_VAULT_REFUND_NO_CREDIT, simulation: false, executed: false }));
    }
    const suppliedRaw = typeof request.body?.destinationXOnly === "string" ? request.body.destinationXOnly.trim().toLowerCase() : "";
    if (suppliedRaw && !/^[0-9a-f]{64}$/.test(suppliedRaw)) {
      return reply.code(400).send(envelope(request.id, null, { error: "Enter the customer's 64-character x-only public key, or leave it blank where the refund destination is already known.", simulation: false, executed: false }));
    }
    const vault = getMerchantVault(storeId);
    let destinationXOnly = suppliedRaw;
    if (!destinationXOnly && aggregate.settlement?.routeId === "tachi-pay-vault") {
      return reply.code(409).send(envelope(request.id, null, { error: PAY_VAULT_REFUND_NEEDS_KEY, simulation: false, executed: false }));
    }
    if (!destinationXOnly) {
      const customer = getCustomerVaultRuntime();
      try {
        destinationXOnly = customer ? customer.adapter.getVaultXOnlyKey(customer.vaultId) : "";
      } catch {
        destinationXOnly = "";
      }
      if (!destinationXOnly) {
        return reply.code(409).send(envelope(request.id, null, {
          error: "The demo customer vault key is not available, so the refund destination is unknown. Enter the customer's x-only public key to refund to them directly. This invoice stays Paid.",
          simulation: false, executed: false,
        }));
      }
    }
    if (vault?.xOnlyKey && destinationXOnly === vault.xOnlyKey.toLowerCase()) {
      return reply.code(400).send(envelope(request.id, null, { error: "That is your own key. Enter the customer's public key to refund them.", simulation: false, executed: false }));
    }
    try {
      if (vault?.custody === "merchant") {
        // Client-signed: fee first, then synchronous selection +
        // reservation at that fee, exactly like a payout preparation.
        const feeSats = await estimateClientTransferFeeSats();
        const amountSats = aggregate.invoice.amountSats;
        const reserved = reservedVtxoIds(Date.now(), storeId);
        const spent = spentVtxoIds();
        const candidates = dedupeCredits([...refundCandidateCredits(storeId), ...extraCredits(storeId).map((credit) => ({
          rail: "tachi-pay-instant" as const,
          ...credit,
        }))]).filter((credit) => !reserved.has(credit.vtxoId) && !spent.has(credit.vtxoId));
        const selected = selectCredits(candidates, amountSats, feeSats, aggregate.tachiCredit.vtxoId);
        if (!selected) {
          const total = candidates.reduce((sum, entry) => sum + BigInt(entry.amountSats), 0n);
          throw new Error(
            `Refund not sent — the invoice is still Paid. The spendable balance is ${total} sats, which does not cover the ${amountSats}-sat refund plus the ${feeSats}-sat network fee without leaving dust change. Receive another payment or top the vault up, then tap Refund again.`,
          );
        }
        const tokens: string[] = [];
        for (const credit of selected) {
          const token = reserveVtxo(credit.vtxoId, "prepare", PAYOUT_PREPARE_TTL_MS, Date.now(), storeId);
          if (!token) {
            for (const held of tokens) releaseVtxoReservation(held);
            throw new Error("Refund not sent — part of the balance is held by another withdrawal or refund in progress. Try again shortly.");
          }
          tokens.push(token);
        }
        try {
          const prepared = await prepareClientTransfer({
            amountSats,
            destinationXOnly,
            merchantXOnlyKey: vault.xOnlyKey,
            credits: selected,
            feeSats,
          });
          const preparedIds = prepared.inputVtxoIds ?? [prepared.inputVtxoId];
          if (!preparedIds.every((id) => selected.some((credit) => credit.vtxoId === id))) {
            throw new Error("Prepared refund does not spend the reserved inputs.");
          }
          const refund = {
            id: crypto.randomUUID(),
            storeId,
            invoiceId: aggregate.invoice.id,
            status: "awaiting-signature",
            reason,
            createdAt: new Date().toISOString(),
            executed: false,
            simulation: false,
            method: "tachi-transfer",
            destinationXOnly,
            amountSats: aggregate.invoice.amountSats,
            feeSats: prepared.feeSats,
            prepared,
            expiresAt: new Date(Date.now() + PAYOUT_PREPARE_TTL_MS).toISOString(),
            note: "Sign this refund on your device with your SatsLoom vault words. Nothing has been broadcast, and the invoice stays Paid until you sign.",
          };
          for (const token of tokens) bindVtxoReservation(token, refund.id);
          refunds.set(aggregate.invoice.id, refund);
          persist();
          return envelope(request.id, refund, { simulation: false, executed: false, idempotent: false });
        } catch (error) {
          for (const token of tokens) releaseVtxoReservation(token);
          throw error;
        }
      }
      const result = await executeTachiRefund(
        aggregate.tachiCredit,
        refundCandidateCredits(storeId),
        storeId,
        suppliedRaw || undefined,
        // The invoice amount, not the recorded credit amount: with a
        // partial plus top-up the credit is only the largest deposit.
        aggregate.invoice.amountSats,
      );
      const refund = {
        id: crypto.randomUUID(),
        storeId,
        invoiceId: aggregate.invoice.id,
        status: "refunded",
        reason,
        createdAt: new Date().toISOString(),
        ...result,
        destinationXOnly,
        amountSats: aggregate.invoice.amountSats,
      };
      completeTachiRefund(aggregate, refund);
      return envelope(request.id, refund, { simulation: false, executed: true, idempotent: false });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(409).send(envelope(request.id, null, { error: message, simulation: false, executed: false }));
    }
  }
  if (!requireSimulation(request, reply)) return;
  const existing = refunds.get(aggregate.invoice.id);
  if (existing) return envelope(request.id, existing, { simulation: existing.simulation !== false, idempotent: true });
  if (aggregate.lifecycle === "SETTLED") {
    return reply.code(409).send(envelope(request.id, null, { error: "A settled invoice cannot be refunded by this simulation endpoint" }));
  }
  if (aggregate.invoice.status !== "confirmed" && aggregate.lifecycle !== "REFUND_REQUIRED" && aggregate.lifecycle !== "SETTLEMENT_FAILED") {
    return reply.code(409).send(envelope(request.id, null, { error: "Only confirmed or failed invoices can be refunded" }));
  }
  aggregate.invoice.status = "refunded";
  aggregate.lifecycle = "REFUNDED";
  const refund = {
    id: crypto.randomUUID(),
    storeId,
    invoiceId: aggregate.invoice.id,
    amountSats: aggregate.invoice.amountSats,
    status: "refunded",
    reason: typeof request.body?.reason === "string" ? request.body.reason.slice(0, 200) : "Merchant requested refund",
    simulation: true,
    createdAt: new Date().toISOString(),
  };
  refunds.set(aggregate.invoice.id, refund);
  publishInvoiceEvent(aggregate.invoice.id, "refund.created", { aggregate: invoiceView(aggregate), refund });
  persist();
  return envelope(request.id, refund, { simulation: true, idempotent: false });
});

app.post("/api/invoices/:id/refund/submit", async (request: any, reply) => {
  const aggregate = invoiceForMerchant(request, reply, request.params.id);
  if (!aggregate) return;
  const storeId = aggregateStoreId(aggregate);
  const refund = refunds.get(aggregate.invoice.id);
  if (refund?.executed === true) return envelope(request.id, refund, { simulation: false, executed: true, idempotent: true });
  if (!refund || refund.status !== "awaiting-signature" || !refund.prepared) {
    return reply.code(409).send(envelope(request.id, null, { error: "This refund is not waiting for your signature. Tap Refund to prepare it.", simulation: false, executed: false }));
  }
  const signedTxHex = typeof request.body?.signedTxHex === "string" ? request.body.signedTxHex.trim() : "";
  if (!/^[0-9a-fA-F]+$/.test(signedTxHex)) {
    return reply.code(400).send(envelope(request.id, null, { error: "Send the signed refund as hex.", simulation: false, executed: false }));
  }
  // Claim synchronously before the broadcast await, like payout submit.
  refund.status = "submitting";
  persist();
  try {
    const result = await submitClientTransfer(signedTxHex, refund.prepared);
    for (const vtxoId of refund.prepared.inputVtxoIds ?? [refund.prepared.inputVtxoId]) {
      if (vtxoId) markVtxoSpent(vtxoId);
    }
    releaseVtxoReservation(refund.id);
    if (result.change) addExtraCredit({ ...result.change, storeId });
    const completed = {
      ...refund,
      status: "refunded",
      executed: true,
      transferHash: result.transferHash,
      explorerUrl: result.explorerUrl,
      feeSats: result.feeSats,
      prepared: undefined,
      submissionUncertain: undefined,
      note: "Refunded on the Tachi ledger. You signed it on your device.",
    };
    completeTachiRefund(aggregate, completed);
    return envelope(request.id, completed, { simulation: false, executed: true, idempotent: false });
  } catch (error) {
    // Ambiguous: the transfer may have committed. Keep the preparation
    // and the input hold; retrying the same signed refund is safe
    // (duplicate broadcast is treated as accepted).
    refund.status = "awaiting-signature";
    refund.submissionUncertain = true;
    refund.note = "The submit attempt did not finish cleanly. Retry the same signed refund; the balance stays held meanwhile.";
    persist();
    const message = error instanceof Error ? error.message : String(error);
    return reply.code(409).send(envelope(request.id, refund, { error: message, simulation: false, executed: false }));
  }
});

app.post("/api/invoices/:id/refund/cancel", async (request: any, reply) => {
  const aggregate = invoiceForMerchant(request, reply, request.params.id);
  if (!aggregate) return;
  const refund = refunds.get(aggregate.invoice.id);
  if (!refund || refund.status !== "awaiting-signature") {
    return reply.code(409).send(envelope(request.id, null, { error: "This refund is not waiting for your signature, so it cannot be cancelled.", simulation: false, executed: false }));
  }
  if (refund.submissionUncertain) {
    return reply.code(409).send(envelope(request.id, refund, { error: "A submit attempt may already have reached the ledger, so this refund cannot be cancelled yet. Retry the same signed refund.", simulation: false, executed: false }));
  }
  releaseVtxoReservation(refund.id);
  const cancelled = { ...refund, status: "cancelled", prepared: undefined, note: "Cancelled before signing. Nothing was broadcast and the invoice stays Paid." };
  refunds.set(aggregate.invoice.id, cancelled);
  persist();
  return envelope(request.id, cancelled, { simulation: false, executed: false });
});

app.post("/api/payouts", async (request: any, reply) => {
  if (!requireSimulation(request, reply)) return;
  const amountSats = parseSats(request.body?.amountSats);
  if (amountSats === null) return reply.code(400).send(envelope(request.id, null, { error: "amountSats must be a positive integer within the Bitcoin supply" }));
  const availableSats = liquidity.vtxoSats + liquidity.providerSats - liquidity.reservedSats;
  if (amountSats > availableSats) return reply.code(409).send(envelope(request.id, null, { error: "Insufficient sample routing capacity" }));
  const destination = typeof request.body?.destination === "string" ? request.body.destination.trim().slice(0, 200) : "";
  if (!destination) return reply.code(400).send(envelope(request.id, null, { error: "destination label is required; payouts are simulation records and do not broadcast" }));
  const payout = {
    id: crypto.randomUUID(),
    storeId: authOf(request).storeId ?? LEGACY_STORE_ID,
    amountSats,
    destination,
    status: "queued",
    simulation: true,
    createdAt: new Date().toISOString(),
  };
  payouts.set(payout.id, payout);
  liquidity.reservedSats += amountSats;
  persist();
  return envelope(request.id, payout, { simulation: true });
});

app.get("/api/invoices/:id/settlement", async (request: any, reply) => {
  const aggregate = aggregates.get(request.params.id);
  if (aggregate && crossStoreMerchant(request, aggregate)) {
    return reply.code(404).send(envelope(request.id, null, { error: "invoice not found" }));
  }
  return aggregate
    ? envelope(request.id, { settlement: aggregate.settlement ?? null, lifecycle: aggregate.lifecycle, decision: aggregate.decision, fallbackHistory: aggregate.fallbackHistory })
    : reply.code(404).send(envelope(request.id, null, { error: "invoice not found" }));
});

app.get("/api/transactions/:txid", async (request: any, reply) => {
  const settlement = transactions.get(request.params.txid);
  const owner = settlement ? aggregates.get(settlement.invoiceId) : undefined;
  if (settlement && owner && crossStoreMerchant(request, owner)) {
    return reply.code(404).send(envelope(request.id, null, { error: "transaction not found" }));
  }
  return settlement
    ? envelope(request.id, settlement, { simulation: settlement.simulation })
    : reply.code(404).send(envelope(request.id, null, { error: "transaction not found" }));
});

app.get("/api/x402/resource", async (request: any, reply) => {
  const authorization = typeof request.headers.authorization === "string" ? request.headers.authorization : "";

  // L402-style live path: a real invoice was issued and the rail has credited it. The caller
  // presents the macaroon plus the preimage the node revealed; we verify the preimage hashes to
  // the invoice's payment hash rather than trusting the caller's claim.
  if (authorization.startsWith("L402 ")) {
    const parts = authorization.slice(5).trim().split(":");
    const macaroon = parts[0] ?? "";
    const preimage = parts[1] ?? "";
    const liveInvoiceId = liveMacaroons.get(macaroon);
    const paymentHash = liveInvoiceId ? correspondence.paymentHashFor(liveInvoiceId) : undefined;
    const payout = liveInvoiceId ? payouts.get(liveInvoiceId) : undefined;
    const matches = Boolean(
      preimage && paymentHash &&
        createHash("sha256").update(Buffer.from(preimage.toLowerCase(), "hex")).digest("hex") === paymentHash,
    );
    if (liveInvoiceId && payout && matches) {
      return envelope(request.id, {
        unlocked: true,
        protocol: "L402",
        invoiceId: liveInvoiceId,
        service: "SatsLoom live resource",
        data: { message: "Live content released against a verified Lightning preimage." },
      }, { simulation: false, proof: "preimage-sha256" });
    }
  }

  // A reachable Lightning node is configured: hand the agent a real BOLT11 invoice it can pay,
  // exactly like the /api/live/invoices rail.
  if (!railUnavailable()) {
    const amountSats = 50n;
    const expirySeconds = 900;
    const now = new Date();
    const invoiceId = crypto.randomUUID();
    const memo = "SatsLoom x402 challenge (50 sats)";
    const invoice: Invoice = {
      id: invoiceId,
      amountSats,
      memo,
      status: "pending",
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + expirySeconds * 1000).toISOString(),
    };
    let paymentRequest;
    try {
      paymentRequest = await activeRail.createRequest({
        amountMsat: amountSats * 1000n,
        description: memo,
        expirySeconds,
        onchainFallbackAddress: undefined,
      });
    } catch (error) {
      return reply.code(503).send(envelope(request.id, null, {
        error: `The lightning rail could not issue an x402 invoice: ${(error as Error).message}`,
        simulation: false,
      }));
    }
    const aggregate = markQuoted(createInvoiceAggregate(invoice));
    aggregate.storeId = LEGACY_STORE_ID;
    aggregate.purpose = "x402-live";
    aggregates.set(invoice.id, aggregate);
    registerLightningRequest(invoice.id, paymentRequest);
    reply.header("x-satsloom-payment-hash", paymentRequest.paymentHash);
    return reply
      .code(402)
      .header(
        "www-authenticate",
        `L402 macaroon="pay-to-obtain", invoice="${paymentRequest.invoice}", price="50", currency="SAT"`,
      )
      .header("x-402-invoice-id", invoice.id)
      .header("x-402-price-sats", "50")
      .header("x-402-payment-url", `/#live?invoice=${invoice.id}`)
      .send(envelope(request.id, {
        error: "Payment Required",
        status: 402,
        invoiceId,
        amountSats: "50",
        amountMsat: paymentRequest.amountMsat,
        memo,
        payment: {
          rail: paymentRequest.rail,
          network: paymentRequest.network,
          bolt11: paymentRequest.invoice,
          bip21: `bitcoin:?${new URLSearchParams({ lightning: paymentRequest.invoice }).toString()}`,
          paymentHash: paymentRequest.paymentHash,
        },
        message:
          "Pay this BOLT11 invoice over Lightning, then retry with Authorization: L402 <macaroon>:<preimage>. The resource unlocks only when the preimage hashes to this invoice's payment hash.",
      }, { simulation: false }));
  }

  if (!demoMode || !proofSecret) {
    return reply.code(503).send(envelope(request.id, null, { error: "Live x402 payment verification is not configured; the signed-receipt demo is unavailable" }));
  }
  const receipt = verifyDemoReceipt(authorization);
  if (receipt) {
    const aggregate = aggregates.get(receipt.invoiceId);
    if (aggregate?.purpose === "x402-demo" && aggregate.lifecycle === "SETTLED" &&
      aggregate.settlement?.status === "settled" && aggregate.settlement.simulation) {
      return envelope(request.id, {
        unlocked: true,
        protocol: "x402-demo",
        invoiceId: receipt.invoiceId,
        service: "SatsLoom sample resource",
        data: { message: "This is sample content returned after verifying a signed demo receipt." },
      }, { simulation: true, proof: "signed-demo-receipt-not-payment-proof" });
    }
  }

  const now = new Date();
  const invoice: Invoice = {
    id: crypto.randomUUID(),
    amountSats: 50n,
    memo: "x402 demo challenge (50 sats simulated)",
    status: "created",
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 15 * 60_000).toISOString(),
  };
  const aggregate = markQuoted(createInvoiceAggregate(invoice));
  aggregate.storeId = LEGACY_STORE_ID;
  aggregate.purpose = "x402-demo";
  aggregates.set(invoice.id, aggregate);
  quotes.set(invoice.id, createDemoQuote(invoice));
  persist();
  return reply
    .code(402)
    .header("www-authenticate", `SatsLoom-Demo invoice="${invoice.id}", price="50", currency="SAT", simulation="true"`)
    .header("x-402-invoice-id", invoice.id)
    .header("x-402-price-sats", "50")
    .header("x-402-payment-url", `/#checkout/${invoice.id}`)
    .send(envelope(request.id, {
      error: "Payment Required (simulation)",
      status: 402,
      invoiceId: invoice.id,
      amountSats: "50",
      memo: invoice.memo,
      message: "This demo does not accept sats. POST /api/x402/agent-pay produces a signed simulation receipt, not proof of Bitcoin payment.",
    }, { simulation: true }));
});

app.post("/api/x402/agent-pay", async (request: any, reply) => {
  if (!requireSimulation(request, reply)) return;
  if (!proofSecret) return reply.code(503).send(envelope(request.id, null, { error: "Configure SATSLOOM_PROOF_SECRET to issue signed demo receipts" }));
  const invoiceId = typeof request.body?.invoiceId === "string" ? request.body.invoiceId : "";
  const aggregate = aggregates.get(invoiceId);
  const quote = quotes.get(invoiceId);
  if (!aggregate || !quote || aggregate.purpose !== "x402-demo" || aggregate.invoice.amountSats !== 50n) {
    return reply.code(404).send(envelope(request.id, null, { error: "Valid x402 demo challenge not found" }));
  }
  if (aggregate.lifecycle === "SETTLED" && aggregate.settlement?.status === "settled" && aggregate.settlement.simulation) {
    const expiresAt = new Date(Date.now() + 2 * 60_000).toISOString();
    return envelope(request.id, {
      invoiceId,
      status: "simulated",
      proofToken: signDemoReceipt(invoiceId, expiresAt),
      proofExpiresAt: expiresAt,
      settlement: aggregate.settlement,
    }, { simulation: true, idempotent: true });
  }
  try {
    let job = settlementJobs.get(invoiceId);
    let sharedInFlightJob = Boolean(job);
    if (!job) {
      confirmPayment(aggregate);
      selectSettlementRoute(aggregate, quote, merchant);
      job = settleInvoice(aggregate, quote, merchant, async (route) => ({
        simulation: true,
        txid: `demo-${route.id}-${invoiceId.slice(0, 8)}`,
      }));
      settlementJobs.set(invoiceId, job);
      void job.then(() => settlementJobs.delete(invoiceId), () => settlementJobs.delete(invoiceId));
      sharedInFlightJob = false;
    }
    const result = await job;
    if (result.settlement.status !== "settled") {
      return reply.code(409).send(envelope(request.id, result.settlement, { error: "Demo settlement did not complete", simulation: true }));
    }
    if (result.settlement.txid) transactions.set(result.settlement.txid, result.settlement);
    publishInvoiceEvent(invoiceId, "invoice.settled", { settlement: result.settlement, aggregate: invoiceView(aggregate) });
    persist();
    const expiresAt = new Date(Date.now() + 2 * 60_000).toISOString();
    return envelope(request.id, {
      invoiceId,
      status: "simulated",
      proofToken: signDemoReceipt(invoiceId, expiresAt),
      proofExpiresAt: expiresAt,
      settlement: result.settlement,
    }, { simulation: true, idempotent: result.idempotent || sharedInFlightJob });
  } catch (error) {
    return reply.code(409).send(envelope(request.id, null, { error: (error as Error).message, simulation: true }));
  }
});

/* ------------------------------------------------------------------ live payments */
/**
 * The live payment surface.
 *
 * These routes exist so that a real BOLT11 invoice can be issued, watched, and credited, and
 * so that every claim they make is verifiable from the response alone: which rail, which
 * network, which mode, and (once a payment lands) the preimage that proves it.
 */
app.post("/api/live/invoices", async (request: any, reply) => {
  if (railUnavailable()) {
    return reply.code(503).send(envelope(request.id, null, {
      error: "A configured and reachable Lightning node is required for live invoices",
      railConfigError: railConfigError ?? null,
    }));
  }
  const amountSats = parseSats(request.body?.amountSats);
  if (amountSats === null) return reply.code(400).send(envelope(request.id, null, { error: "amountSats must be a positive integer within the Bitcoin supply" }));
  const memo = typeof request.body?.memo === "string" ? request.body.memo.trim().slice(0, 200) : "SatsLoom live invoice";
  const expirySeconds = Number.isInteger(request.body?.expirySeconds) && request.body.expirySeconds > 0 && request.body.expirySeconds <= 86_400
    ? request.body.expirySeconds
    : 600;
  const now = new Date();
  const invoice: Invoice = {
    id: crypto.randomUUID(),
    amountSats,
    memo,
    status: "pending",
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + expirySeconds * 1000).toISOString(),
  };
  let paymentRequest;
  try {
    paymentRequest = await activeRail.createRequest({
      amountMsat: amountSats * 1000n,
      description: memo,
      expirySeconds,
      onchainFallbackAddress: undefined,
    });
  } catch (error) {
    return reply.code(503).send(envelope(request.id, null, {
      error: `The lightning rail could not issue an invoice: ${(error as Error).message}`,
    }));
  }
  const aggregate = markQuoted(createInvoiceAggregate(invoice));
  aggregate.storeId = authOf(request).storeId ?? LEGACY_STORE_ID;
  aggregates.set(invoice.id, aggregate);
  // Persisted and watched before the response: the payer may settle before
  // it is even delivered, and a restart must restore this watch.
  registerLightningRequest(invoice.id, paymentRequest);
  reply.header("x-satsloom-payment-hash", paymentRequest.paymentHash);
  return envelope(request.id, {
    invoice,
    payment: {
      rail: paymentRequest.rail,
      network: paymentRequest.network,
      mode: paymentRequest.mode,
      bolt11: paymentRequest.invoice,
      /** BIP21 URI so a wallet can pay without script support. */
      bip21: `bitcoin:?${new URLSearchParams({ lightning: paymentRequest.invoice }).toString()}`,
      paymentHash: paymentRequest.paymentHash,
      amountMsat: paymentRequest.amountMsat,
      expiresAt: new Date(paymentRequest.expiresAt * 1000).toISOString(),
      description: paymentRequest.description,
    },
  }, { simulation: false, rail: railSummary() });
});

/** Observe the rail directly, independent of any client polling. */
app.get("/api/live/invoices/:id", async (request: any, reply) => {
  if (railUnavailable()) {
    return reply.code(503).send(envelope(request.id, null, { error: "No Lightning node is configured" }));
  }
  const aggregate = invoiceForMerchant(request, reply, request.params.id);
  if (!aggregate) return;
  const paymentHash = correspondence.paymentHashFor(request.params.id);
  const paymentRequest = paymentHash ? paymentRequests.get(paymentHash) : undefined;
  if (!paymentRequest) {
    return envelope(request.id, { invoice: aggregate.invoice, payment: null, settlement: aggregate.settlement ?? null });
  }
  let observation;
  try {
    observation = await activeRail.observe(paymentRequest.railRequestId);
  } catch (error) {
    return reply.code(503).send(envelope(request.id, null, { error: `Could not reach the node: ${(error as Error).message}` }));
  }
  // Crediting here as well as in the watcher is safe: the credit path is a single-claim
  // registry keyed on the preimage, so exactly one of the two paths records the payment.
  if (observation.state === "paid") await onRailObservation(observation);
  return envelope(request.id, {
    invoice: aggregate.invoice,
    payment: {
      bolt11: paymentRequest.invoice,
      paymentHash: paymentRequest.paymentHash,
      network: paymentRequest.network,
      mode: paymentRequest.mode,
      rail: paymentRequest.rail,
      amountMsat: paymentRequest.amountMsat,
      expiresAt: new Date(paymentRequest.expiresAt * 1000).toISOString(),
    },
    observation,
    // The credit path records the verified payout in `payouts`; the route-level settlement
    // read is the domain's own field. Reporting both means a client can see the settlement on
    // the invoice it paid without needing the payout id first.
    settlement: aggregate.settlement ?? (payouts.get(request.params.id)
      ? { ...payouts.get(request.params.id), status: "credited" }
      : null),
  }, { simulation: false, rail: railSummary() });
});

/** Live liquidity, straight from the node. */
app.get("/api/live/liquidity", async (request, reply) => {
  if (railUnavailable()) return reply.code(503).send(envelope(request.id, null, { error: "No Lightning node is configured" }));
  try {
    const liquidity = await activeRail.liquidity();
    return envelope(request.id, liquidity, { simulation: false, rail: railSummary() });
  } catch (error) {
    return reply.code(503).send(envelope(request.id, null, { error: `Could not read liquidity from the node: ${(error as Error).message}` }));
  }
});

/**
 * Execute an outgoing Lightning payment to a BOLT11 invoice.
 * Used for real merchant payouts and wallet withdrawals on the configured rail.
 */
app.post("/api/live/payouts", async (request: any, reply) => {
  if (railUnavailable()) {
    return reply.code(503).send(envelope(request.id, null, {
      error: "A configured and reachable Lightning node is required for live payouts",
      railConfigError: railConfigError ?? null,
    }));
  }
  const invoice = typeof request.body?.invoice === "string"
    ? request.body.invoice.trim()
    : typeof request.body?.bolt11 === "string"
      ? request.body.bolt11.trim()
      : "";
  if (!invoice) {
    return reply.code(400).send(envelope(request.id, null, { error: "A BOLT11 invoice string is required in 'invoice' or 'bolt11'" }));
  }
  let decoded;
  try {
    decoded = decodeInvoice(invoice);
  } catch (error) {
    return reply.code(400).send(envelope(request.id, null, { error: `Invalid BOLT11 invoice: ${(error as Error).message}` }));
  }
  const railNetwork = activeRail.describe().network;
  if (decoded.network !== railNetwork) {
    return reply.code(400).send(envelope(request.id, null, {
      error: `Invoice is for ${decoded.network}, but active rail network is ${railNetwork}`,
    }));
  }
  const maxFeeMsat = request.body?.maxFeeMsat !== undefined ? BigInt(String(request.body.maxFeeMsat)) : undefined;
  try {
    const result = await activeRail.pay(invoice, maxFeeMsat);
    const payoutRecord = {
      id: crypto.randomUUID(),
      storeId: authOf(request).storeId ?? LEGACY_STORE_ID,
      paymentHash: result.paymentHash,
      preimage: result.preimage,
      amountMsat: result.paidMsat,
      amountSats: result.paidMsat / 1000n,
      destination: invoice,
      status: "completed",
      verified: true,
      verification: "preimage-sha256",
      rail: result.rail,
      network: railNetwork,
      simulation: false,
      createdAt: new Date().toISOString(),
    };
    payouts.set(payoutRecord.id, payoutRecord);
    persist();
    return envelope(request.id, payoutRecord, { simulation: false, rail: railSummary() });
  } catch (error) {
    return reply.code(502).send(envelope(request.id, null, {
      error: `Lightning payout failed: ${(error as Error).message}`,
    }));
  }
});

function publicWebhookLogs(storeId: string) {
  return webhookLogs
    .filter((log) => (log.storeId || LEGACY_STORE_ID) === storeId)
    .map(({ deliveryUrl: _deliveryUrl, storeId: _storeId, ...rest }) => rest);
}

function publicDeliveryLog(id: string) {
  const created = webhookLogs.find((log) => log.id === id);
  if (!created) return null;
  const { deliveryUrl: _deliveryUrl, storeId: _storeId, ...rest } = created;
  return rest;
}

/**
 * Send a delivery again as a fresh event through the outbox. Endpoint
 * deliveries go back to the same endpoint (which must still exist and be
 * enabled, so a deleted/disabled endpoint cannot be revived by a retry);
 * legacy deliveries keep the legacy destination.
 */
async function redeliverWebhook(id: string, storeId: string) {
  const existing = webhookLogs.find((log) => log.id === id && (log.storeId || LEGACY_STORE_ID) === storeId);
  if (!existing?.deliveryUrl) return null;
  if (existing.endpointId) {
    const endpoint = getWebhookEndpoint(existing.endpointId, storeId);
    if (!endpoint || !endpoint.enabled) return null;
  }
  const entry = await dispatchWebhook({
    invoiceId: existing.invoiceId,
    storeId,
    url: existing.deliveryUrl,
    endpointId: existing.endpointId,
    event: existing.event,
    payload: existing.payload,
  });
  return entry ? publicDeliveryLog(entry.id) : null;
}

/** Signed webhook.test delivery to one endpoint, through the durable outbox. */
async function sendTestWebhook(endpointId: string, storeId: string) {
  const endpoint = getWebhookEndpoint(endpointId, storeId);
  if (!endpoint) return null;
  const entry = await dispatchWebhook({
    invoiceId: "",
    storeId,
    url: endpoint.url,
    endpointId: endpoint.id,
    event: "webhook.test",
    payload: {
      test: true,
      endpointId: endpoint.id,
      message: "Test delivery from SatsLoom. Verify x-satsloom-signature with this endpoint's signing secret.",
      simulation: demoMode,
    },
  });
  return entry ? publicDeliveryLog(entry.id) : null;
}

registerCommerceRoutes(app, {
  envelope,
  demoMode,
  storeName: storeDisplayName,
  authOf,
  optionalText,
  optionalRedirect,
  validatedWebhookUrl,
  parseSats,
  issueInvoice: (body, options) => issueMerchantInvoice(body, options),
  checkoutPath: (invoiceId, token) => `/#checkout/${invoiceId}/${token}`,
  pendingSats: (storeId: string) => {
    const sandbox = getStoreSettings(storeId).sandbox;
    return [...aggregates.values()]
      .filter((item) => aggregateStoreId(item) === storeId && (item.sandbox === true) === sandbox)
      .filter((item) => {
        const status = invoicePaymentState(item).merchantStatus;
        return status === "New" || status === "Processing";
      })
      .reduce((sum, item) => sum + invoicePaymentState(item).summary.amountRemainingSats, 0n);
  },
  instantCredits: (storeId: string) => {
    const spent = spentVtxoIds();
    const credits = [];
    for (const aggregate of aggregates.values()) {
      if (aggregateStoreId(aggregate) !== storeId) continue;
      const credit = aggregate.tachiCredit;
      // Both rails mint merchant-key VTXOs; either funds payout/refund.
      if (!credit || aggregate.lifecycle !== "SETTLED") continue;
      if (spent.has(credit.vtxoId)) continue;
      credits.push(credit);
    }
    return credits;
  },
  redeliverWebhook,
  publicWebhookLogs,
  sendTestWebhook,
  hasInvalidIdempotencyKey,
  withIdempotency,
});

// Vercel's Node runtime invokes a default-exported handler and never calls listen(), so the same
// app instance is also mounted as a request handler. `npm run dev` still uses the listener below
// and gets the watcher plus the local Lightning node.
type NodeHandler = (request: unknown, response: unknown) => Promise<void>;

const vercelHandler: NodeHandler = async (request, response) => {
  await app.ready();
  app.server.emit("request", request, response);
};

export default vercelHandler;

// A self-hosted run listens on a port and starts the watcher; Vercel invokes the default export
// above with a plain req/res and must not bind a port or start background timers.
if (process.env.NODE_ENV !== "test" && !process.env.VERCEL) {
  const shutdown = () => {
    void flushDurableSync().finally(() => {
      void app.close().finally(() => process.exit(0));
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  app.listen({ port: Number(process.env.PORT ?? 3001), host: "0.0.0.0" }).then(() => {
    // Restore any fund jobs that were persisted before a restart, so an
    // unfinished run resumes from its recorded stage instead of being lost.
    // Watching begins here rather than at import time, so a test suite can build the app
    // without starting background timers.
    restoreTachiFundJobs();
    // Restore the merchant vault and any unfinished pay-to-vault payments the
    // same way, so a restart resumes them instead of stranding the vault or
    // losing a payment that is already on its way. The settlement callback is
    // re-attached, so a resumed payment can still confirm its invoice. Files
    // were hydrated from Postgres before listen() when DATABASE_URL is set,
    // so a free host that slept still resumes deposit watchers that were
    // "watching". If the vault cannot be restored, the payments are left
    // alone (still persisted as watching) rather than resumed into a failure:
    // they resume on the next restart, once the vault is back.
    void (async () => {
      let vaultRestored = false;
      try {
        vaultRestored = (await restoreMerchantVault()) !== null;
      } catch (error) {
        app.log?.error?.({ err: error }, "merchant vault restore failed; pay-to-vault payments will not resume until the vault is restored");
      }
      if (vaultRestored) restoreTachiPayVaultPayments(tachiPayVaultHandlers);
      // The customer vault restores the same way, and any instant payment
      // interrupted mid-transfer is marked failed on restore (never
      // resumed — re-running it would double-spend).
      try {
        if ((await restoreCustomerVault()) !== null) restoreTachiPayInstantPayments(onTachiPayInstantSettled);
      } catch (error) {
        app.log?.error?.({ err: error }, "customer vault restore failed; instant payments will not run until the vault is restored");
      }
    })();
    watcher.start();
    // Resume durable webhook deliveries that were pending across the restart.
    void processWebhookOutbox();
    // Restore Lightning watches and reconcile anything paid while down.
    if (!railUnavailable() && restoredLightning.length > 0) {
      void reconcileLightningRequests(restoredLightning, {
        isCredited: (invoiceId) => {
          const aggregate = aggregates.get(invoiceId);
          return !aggregate || aggregate.lifecycle === "SETTLED" || aggregate.invoice.status === "confirmed";
        },
        observe: (railRequestId) => activeRail.observe(railRequestId),
        onPaid: (observation) => onRailObservation(observation),
        watch: (target) => watcher.watch(target),
        prune: (paymentHash) => {
          if (lightningRequests.delete(paymentHash)) persist();
        },
        onError: (error, invoiceId) => app.log?.warn?.({ err: error, invoiceId }, "lightning restore observation failed; watch re-registered"),
      });
    }
  }).catch((error) => {
    app.log.error(error);
    process.exit(1);
  });
}
