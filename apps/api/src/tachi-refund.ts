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

export const PAY_VAULT_REFUND_REASON =
  "Pay-to-vault invoices are not refunded on the Tachi ledger. The customer paid from their own signet wallet; this service does not hold that wallet's key, and the deposit output index is not recorded, so it will not guess a transfer. Send the refund from your own signet wallet. This invoice stays Settled.";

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
 * Sends the invoice amount from the merchant's x-only key back to the
 * customer vault's x-only key — the same owner-signed transfer the payment
 * used, in reverse. Instant payments only.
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
export async function executeTachiInstantRefund(
  credit: TachiCredit,
  candidateCredits: TachiCredit[] = [],
  storeId?: string,
): Promise<ExecutedTachiRefund> {
  if (credit.rail !== "tachi-pay-instant") throw new RefundNotExecuted(PAY_VAULT_REFUND_REASON);
  const active = getMerchantVault(storeId);
  if (active?.custody === "merchant") {
    throw new RefundNotExecuted(
      "You hold your keys, so this service cannot sign the refund. Withdraw from Payouts — that signs on your device. This invoice stays Settled.",
    );
  }
  const merchant = getMerchantVaultRuntime(storeId);
  const customer = getCustomerVaultRuntime();
  if (!merchant || !customer) {
    throw new RefundNotExecuted(
      "The merchant vault and the customer vault must both be loaded before a Tachi refund can be sent. Nothing was marked refunded.",
    );
  }
  let recipientXOnlyHex: string;
  try {
    recipientXOnlyHex = customer.adapter.getVaultXOnlyKey(customer.vaultId);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new RefundNotExecuted(`The customer vault key is not available, so the refund was not sent. ${detail}`);
  }

  // Fee estimate first, then synchronous selection + reservation at that
  // fee, with no await in between — a concurrent payout or refund cannot
  // slip between the reserved-set read and the reservation writes.
  const amountSats = BigInt(credit.amountSats);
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
      amountSats: credit.amountSats,
      spentVtxoIds: spentIds,
    };
  } catch (error) {
    // Keep reservations until expiry: the transfer may have committed.
    const message = error instanceof Error ? error.message : String(error);
    throw new RefundNotExecuted(`Refund not sent — the invoice is still Settled. ${message}`);
  }
}
