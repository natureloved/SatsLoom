/**
 * Truthful custody copy (must-fix, 15 Dec 2026).
 *
 * Custody is "server" (demo vault — SatsLoom holds the signet-only
 * key) or "merchant" (the merchant's own vault key: created here or
 * a pasted x-only key). Copy must never claim the key is the
 * merchant's while the demo vault is live.
 *
 * Merchant Xverse connect was removed 15 Dec 2026 (receive-only: no
 * payout/refund signing path, settled sats stranded in-product).
 * Xverse is the customer checkout wallet only. A key registered from
 * Xverse before removal is indistinguishable from a pasted vault key
 * (same merchant custody record): it keeps receiving, and the
 * merchant can switch to a vault key or the demo vault in Settings —
 * sats already settled stay on that key.
 */
export function dashboardVaultCopy(custody: string | undefined): string {
  if (custody === "server") {
    return "Settled invoices land in the demo vault. SatsLoom holds this signet-only key — connect your own vault key to hold it yourself.";
  }
  if (custody === "merchant") {
    return "Settled invoices land here. The vault key is yours.";
  }
  return "Settled invoices land here.";
}

/** Shown beside the vault-words field on Payouts. */
export const VAULT_WORDS_WARNING =
  "Only for a vault created in SatsLoom. Never paste a wallet seed phrase here — a key registered from a wallet app cannot withdraw from SatsLoom; switch to a vault key or the demo vault in Settings instead.";
