import type { TachiCredit } from "@satsloom/domain";
import { getCustomerVaultRuntime } from "./tachi-customer-vault.ts";
import { getMerchantVault, getMerchantVaultRuntime } from "./tachi-merchant-vault.ts";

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
};

/**
 * Sends the invoice amount from the merchant's x-only key back to the
 * customer vault's x-only key — the same owner-signed transfer the payment
 * used, in reverse. Instant payments only. The daemon fee is taken from the
 * spent VTXO, so a VTXO that holds exactly the invoice amount cannot fund
 * the fee; that failure is returned and nothing is marked refunded.
 */
export async function executeTachiInstantRefund(credit: TachiCredit): Promise<ExecutedTachiRefund> {
  if (credit.rail !== "tachi-pay-instant") throw new RefundNotExecuted(PAY_VAULT_REFUND_REASON);
  const active = getMerchantVault();
  if (active?.custody === "merchant") {
    throw new RefundNotExecuted(
      "You hold your keys, so this service cannot sign the refund. Withdraw from Payouts — that signs on your device. This invoice stays Settled.",
    );
  }
  const merchant = getMerchantVaultRuntime();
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
  try {
    const result = await merchant.adapter.transferToXOnlyKey({
      vaultId: merchant.vaultId,
      recipientXOnlyHex,
      amountSats: BigInt(credit.amountSats),
      fundingTxid: credit.fundingTxid,
      fundingVout: credit.fundingVout,
      vtxoId: credit.vtxoId,
    });
    return {
      executed: true,
      simulation: false,
      method: "tachi-transfer",
      transferHash: result.transferHash,
      explorerUrl: merchant.adapter.getExplorerUrl(result.transferHash),
      recipientVtxoId: result.recipientVtxoId,
      feeSats: result.feeSats.toString(),
      amountSats: credit.amountSats,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new RefundNotExecuted(
      `Tachi refund was not sent, and the invoice is still Settled. ${message} ` +
        "A full refund spends the merchant VTXO plus the daemon fee, so a VTXO that holds exactly the invoice amount cannot fund the fee until the vault holds amount plus fee.",
    );
  }
}
