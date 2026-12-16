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

/**
 * What each custody path can actually do (should-fix tranche 2,
 * items 4+5). One place, so entry, settings, checkout and console
 * cannot drift into claiming a path composes when it does not.
 */
export const OWN_KEY_CAPABILITIES =
  "Instant pay lands on your key. On-chain pay deposits to your vault address and you register it by signing in the console. Refunds and withdrawals sign on your device with your vault words.";

export const DEMO_VAULT_CAPABILITIES =
  "Instant and on-chain pay both settle here, and refunds and withdrawals run from the console — SatsLoom holds this signet-only demo key, so nothing here is your money or your key.";

export const WALLET_KEY_LIMIT =
  "A key registered from a wallet app keeps receiving instant pay, but it has no SatsLoom vault words, so on-chain registration, refunds and withdrawals cannot sign from here. Never paste a wallet seed phrase — switch to a SatsLoom vault key or the demo vault in Settings.";

/**
 * Pay-instant honesty (item 5): the button spends a finite,
 * operator-funded demo pool, not the customer's wallet. Every
 * surface that offers or describes it says so in these words.
 */
export const PAY_INSTANT_DEMO_NOTE =
  "Demo pool: SatsLoom's shared signet pool pays this invoice instantly — not your wallet. It is finite and topped up by the operator.";

export const PAY_INSTANT_MERCHANT_NOTE =
  "Pay instantly spends SatsLoom's shared demo pool (operator-funded, finite, capped per store), not the customer's wallet. On-chain pay is the customer's own sats.";

export function payInstantCheckoutNote(capped: boolean): string {
  return capped
    ? "Demo pool pays instantly — not your wallet."
    : "Demo pool pays instantly — not your wallet. Larger or on-chain payments use Xverse below.";
}
