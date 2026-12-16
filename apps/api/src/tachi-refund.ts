import type { TachiCredit } from "@satsloom/domain";
import { getCustomerVaultRuntime } from "./tachi-customer-vault.ts";
import { getMerchantVault, getMerchantVaultRuntime } from "./tachi-merchant-vault.ts";
import { selectCredits } from "./merchant-payout.ts";
import {
  addExtraCredit,
  extraCredits,
  markVtxoSpent,
  releaseVtxoReservation,
  reserveVtxo,
  reservedVtxoIds,
  spentVtxoIds,
} from "./commerce.ts";

/**
 * A refund that did not move sats. Callers must leave the invoice Settled.
 * The message is safe to show to the merchant.
 */
export class RefundNotExecuted extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RefundNotExecuted";
  }
}

export const PAY_VAULT_REFUND_NEEDS_KEY =
  "This customer paid on-chain from their own wallet, so SatsLoom does not know where to send the refund. Ask the customer for their Tachi x-only public key (64 hex characters) and enter it to refund on the Tachi ledger — or send the refund from your own signet wallet outside SatsLoom, in which case this invoice stays Paid here.";

export const PAY_VAULT_REFUND_NO_CREDIT =
  "This pay-to-vault invoice settled before SatsLoom recorded a spendable credit for it, so it cannot be refunded from here. Send the refund from your own signet wallet, or withdraw from Payouts to the customer's public key if the balance shows there. This invoice stays Paid here.";

export type ExecutedTachiRefund = {
  executed: true;
  simulation: false;
  method: "tachi-transfer";
  transferHash: string;
  explorerUrl: string;
  recipientVtxoId: string;
  feeSats: string;
  amountSats: string;
  spentVtxoIds: string[];
};

const REFUND_RESERVATION_TTL_MS = 5 * 60_000;

/**
 * Sends the invoice amount from the merchant's x-only key to the
 * customer's x-only key — the same owner-signed transfer the payment
 * used, in reverse. Server-signed form: demo-vault custody only. A
 * merchant-held key signs the same transfer in the browser instead
 * (server refund prepare/submit routes, reusing payout-prepare.ts).
 *
 * Destination: an instant payment defaults back to the demo customer
 * vault key (that pool paid it — the refund refills the pool, it does
 * not reach a customer's own wallet). A pay-to-vault customer paid
 * from their own wallet, so their x-only key must be supplied; the
 * refund then settles on the Tachi ledger, not back on L1.
 *
 * Coin selection: the recorded payment VTXO is preferred, but it usually
 * holds exactly the invoice amount and cannot fund the daemon fee alone,
 * so other spendable merchant VTXOs are combined with it in one
 * multi-input transfer (change back to the merchant x-only key). Every
 * selected input is reserved synchronously before any await, so a
 * concurrent payout or refund cannot select the same VTXO. On success the
 * inputs are marked spent and the change is recorded as a spendable
 * credit; on failure the reservations are kept until expiry because a
 * transfer failure can be ambiguous.
 */
export async function executeTachiRefund(
  credit: TachiCredit,
  candidateCredits: TachiCredit[] = [],
  storeId?: string,
  destinationXOnly?: string,
  /**
   * What the customer is owed: the invoice amount. The recorded credit is
   * only the preferred input — for a partial plus top-up it is the
   * largest deposit, and for an overpayment it exceeds the invoice — so
   * its amount must never stand in for the refund amount. Defaults to
   * the credit amount for single-deposit callers that pass nothing.
   */
  refundAmountSats?: bigint,
): Promise<ExecutedTachiRefund> {
  const active = getMerchantVault(storeId);
  if (active?.custody === "merchant") {
    throw new RefundNotExecuted(
      "You hold your keys, so this service cannot sign the refund. Sign it in the console with your vault words. This invoice stays Settled.",
    );
  }
  const merchant = getMerchantVaultRuntime(storeId);
  if (!merchant) {
    throw new RefundNotExecuted(
      "The merchant vault must be loaded before a Tachi refund can be sent. Nothing was marked refunded.",
    );
  }
  let recipientXOnlyHex: string;
  if (destinationXOnly) {
    recipientXOnlyHex = destinationXOnly.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(recipientXOnlyHex)) {
      throw new RefundNotExecuted("Enter the customer's 64-character x-only public key to refund this invoice.");
    }
  } else if (credit.rail === "tachi-pay-vault") {
    throw new RefundNotExecuted(PAY_VAULT_REFUND_NEEDS_KEY);
  } else {
    const customer = getCustomerVaultRuntime();
    if (!customer) {
      throw new RefundNotExecuted(
        "The customer vault must be loaded before a Tachi refund can be sent. Nothing was marked refunded.",
      );
    }
    try {
      recipientXOnlyHex = customer.adapter.getVaultXOnlyKey(customer.vaultId);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new RefundNotExecuted(`The customer vault key is not available, so the refund was not sent. ${detail}`);
    }
  }

  // Fee estimate first, then synchronous selection + reservation at that
  // fee, with no await in between — a concurrent payout or refund cannot
  // slip between the reserved-set read and the reservation writes.
  const amountSats = refundAmountSats ?? BigInt(credit.amountSats);
  let feeSats: bigint;
  try {
    feeSats = await merchant.adapter.estimateTransferFeeSats();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new RefundNotExecuted(`Refund not sent — the invoice is still Settled. The network fee could not be read. ${detail}`);
  }
  const spent = spentVtxoIds();
  const reserved = reservedVtxoIds(Date.now(), storeId);
  const byId = new Map<string, TachiCredit>();
  for (const candidate of [credit, ...candidateCredits, ...extraCredits(storeId).map((entry) => ({
    rail: "tachi-pay-instant" as const,
    ...entry,
  }))]) {
    if (!byId.has(candidate.vtxoId)) byId.set(candidate.vtxoId, candidate);
  }
  const candidates = [...byId.values()].filter(
    (candidate) => !spent.has(candidate.vtxoId) && !reserved.has(candidate.vtxoId),
  );
  const selected = selectCredits(candidates, amountSats, feeSats, credit.vtxoId);
  if (!selected) {
    const total = candidates.reduce((sum, entry) => sum + BigInt(entry.amountSats), 0n);
    const shortfall = amountSats + feeSats - total;
    throw new RefundNotExecuted(
      `Refund not sent — the invoice is still Settled. The spendable balance is ${total} sats, ` +
        `which does not cover the ${amountSats}-sat refund plus the ${feeSats}-sat network fee` +
        (shortfall > 0n
          ? ` (${shortfall} sats short).`
          : " without leaving dust change under the 1,000-sat minimum.") +
        " Receive another payment or top the vault up, then tap Refund again.",
    );
  }
  const tokens: string[] = [];
  for (const entry of selected) {
    const token = reserveVtxo(entry.vtxoId, "server-transfer", REFUND_RESERVATION_TTL_MS, Date.now(), storeId);
    if (!token) {
      for (const held of tokens) releaseVtxoReservation(held);
      throw new RefundNotExecuted(
        "Refund not sent — part of the balance is held by another withdrawal or refund in progress. Try again shortly.",
      );
    }
    tokens.push(token);
  }

  try {
    const result = await merchant.adapter.transferToXOnlyKey({
      vaultId: merchant.vaultId,
      recipientXOnlyHex,
      amountSats,
      feeSats,
      inputs: selected.map((entry) => ({
        fundingTxid: entry.fundingTxid,
        fundingVout: entry.fundingVout,
        vtxoId: entry.vtxoId,
      })),
    });
    const spentIds = result.inputVtxoIds ?? selected.map((entry) => entry.vtxoId);
    for (const vtxoId of spentIds) markVtxoSpent(vtxoId);
    for (const token of tokens) releaseVtxoReservation(token);
    const inputSats = selected.reduce((sum, entry) => sum + BigInt(entry.amountSats), 0n);
    const changeSats = inputSats - amountSats - result.feeSats;
    if (result.changeVtxoId && result.changeVout != null && changeSats > 0n) {
      addExtraCredit({
        storeId,
        vtxoId: result.changeVtxoId,
        fundingTxid: result.transferHash,
        fundingVout: result.changeVout,
        amountSats: changeSats.toString(),
      });
    }
    return {
      executed: true,
      simulation: false,
      method: "tachi-transfer",
      transferHash: result.transferHash,
      explorerUrl: merchant.adapter.getExplorerUrl(result.transferHash),
      recipientVtxoId: result.recipientVtxoId,
      feeSats: result.feeSats.toString(),
      amountSats: amountSats.toString(),
      spentVtxoIds: spentIds,
    };
  } catch (error) {
    // Keep reservations until expiry: the transfer may have committed.
    const message = error instanceof Error ? error.message : String(error);
    throw new RefundNotExecuted(`Refund not sent — the invoice is still Settled. ${message}`);
  }
}
