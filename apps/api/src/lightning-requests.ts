import type { PaymentCorrespondence, PaymentObservation, PaymentRequest } from "@satsloom/rails";
import type { StoredLightningRequest } from "./storage.ts";

/**
 * Durable Lightning payment requests.
 *
 * The request and its hash <-> invoice association used to live only in
 * process memory, so a restart (routine on a free host that sleeps) orphaned
 * every issued BOLT11 invoice: the watcher never re-registered it, a payment
 * that had already settled was never credited, and lookup by invoice id
 * found nothing. Requests are now persisted in the durable store document
 * and restored + reconciled on startup.
 */

export function serializeLightningRequest(invoiceId: string, request: PaymentRequest): StoredLightningRequest {
  return {
    invoiceId,
    request: { ...request, amountMsat: request.amountMsat.toString() },
  };
}

export function deserializeLightningRequest(stored: StoredLightningRequest): PaymentRequest {
  return { ...stored.request, amountMsat: BigInt(stored.request.amountMsat) };
}

/** Populate the in-memory maps from persisted records. Returns what was restored. */
export function restoreLightningRequests(
  stored: Iterable<StoredLightningRequest>,
  paymentRequests: Map<string, PaymentRequest>,
  correspondence: PaymentCorrespondence,
): Array<{ invoiceId: string; request: PaymentRequest }> {
  const restored: Array<{ invoiceId: string; request: PaymentRequest }> = [];
  for (const record of stored) {
    try {
      const request = deserializeLightningRequest(record);
      const paymentHash = request.paymentHash.toLowerCase();
      paymentRequests.set(paymentHash, request);
      correspondence.link(paymentHash, record.invoiceId);
      restored.push({ invoiceId: record.invoiceId, request });
    } catch {
      // A malformed record must not take startup down with it; the invoice
      // aggregate itself is still in the store.
    }
  }
  return restored;
}

export type LightningReconcileDeps = {
  /** True when the invoice is already credited/settled and needs no watch. */
  isCredited: (invoiceId: string) => boolean;
  observe: (railRequestId: string) => Promise<PaymentObservation>;
  /** False means credit processing failed transiently: re-register the watch. */
  onPaid: (observation: PaymentObservation) => Promise<boolean | void>;
  watch: (target: { railRequestId: string; expiresAt: number; invoiceId: string }) => void;
  onError?: (error: Error, invoiceId: string) => void;
  nowSeconds?: () => number;
  /**
   * Drop the persisted record for a request that is settled or expired past
   * the grace window. Without this the store document grows forever and
   * every restart re-observes every historical request.
   */
  prune?: (paymentHash: string) => void;
  /** Seconds past expiry before a settled/expired record is pruned. */
  pruneGraceSeconds?: number;
};

export const LIGHTNING_PRUNE_GRACE_SECONDS = 7 * 24 * 60 * 60;

/**
 * Backfill watches after a restart. Each restored request is observed
 * directly first — including ones whose expiry passed while the process was
 * down, because a payment settled before expiry must still credit (the
 * watcher's own expiry check would report it expired without looking).
 * Unpaid, unexpired requests go back under the watcher.
 */
export async function reconcileLightningRequests(
  restored: Array<{ invoiceId: string; request: PaymentRequest }>,
  deps: LightningReconcileDeps,
): Promise<void> {
  const now = deps.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
  const grace = deps.pruneGraceSeconds ?? LIGHTNING_PRUNE_GRACE_SECONDS;
  for (const { invoiceId, request } of restored) {
    const pastGrace = request.expiresAt + grace < now;
    if (deps.isCredited(invoiceId)) {
      // Settled history is kept through the grace window (x402 macaroon
      // restore and late lookups), then pruned so restarts stay cheap.
      if (pastGrace) deps.prune?.(request.paymentHash.toLowerCase());
      continue;
    }
    try {
      const observation = await deps.observe(request.railRequestId);
      if (observation.state === "paid") {
        const handled = await deps.onPaid(observation);
        if (handled !== false) {
          if (pastGrace) deps.prune?.(request.paymentHash.toLowerCase());
          continue;
        }
        // Credit failed transiently: fall through and re-register the watch
        // so the next poll reports the paid observation again.
      } else if (observation.state === "cancelled" || observation.state === "expired") {
        if (pastGrace) deps.prune?.(request.paymentHash.toLowerCase());
        continue;
      } else if (pastGrace) {
        // Observed first, so a late settlement would have credited above;
        // an unpaid request this far past expiry is dead weight.
        deps.prune?.(request.paymentHash.toLowerCase());
        continue;
      }
    } catch (error) {
      deps.onError?.(error instanceof Error ? error : new Error(String(error)), invoiceId);
      // Node unreachable at boot: still watch, the poller backs off and a
      // later poll backfills whatever settled meanwhile. Never prune on a
      // failed observation — the payment may exist, the node is just down.
    }
    if (request.expiresAt > now) {
      deps.watch({ railRequestId: request.paymentHash, expiresAt: request.expiresAt, invoiceId });
    }
  }
}
