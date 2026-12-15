/**
 * Truthful custody copy (must-fix, 15 Dec 2026).
 *
 * Custody is "server" (demo vault — SatsLoom holds the signet-only
 * key) or "merchant" (the merchant's own key: a vault key created
 * here, a pasted x-only key, or an Xverse wallet key). Copy must
 * never claim the key is the merchant's while the demo vault is live.
 */
export function dashboardVaultCopy(custody: string | undefined): string {
  if (custody === "server") {
    return "Settled invoices land in the demo vault. SatsLoom holds this signet-only key — connect your own key or wallet to hold it yourself.";
  }
  if (custody === "merchant") {
    return "Settled invoices land here. The vault key is yours.";
  }
  return "Settled invoices land here.";
}

/**
 * Merchant Xverse entry is receive-only today: payout and refund
 * signing run on vault words created in SatsLoom, and there is no
 * Xverse signing path yet. Say so wherever a merchant would choose
 * Xverse, so nobody strands sats expecting in-product withdrawals.
 */
export const XVERSE_RECEIVE_ONLY_NOTE =
  "Receive-only for now: settled invoices land in your wallet key, but withdrawals and refunds from SatsLoom are not supported for Xverse-connected keys yet. The vault key option keeps those working.";

/** Shown beside the vault-words field on Payouts. */
export const VAULT_WORDS_WARNING =
  "Only for a vault created in SatsLoom. Never paste a wallet seed phrase here — Xverse-connected keys cannot withdraw from SatsLoom yet.";
