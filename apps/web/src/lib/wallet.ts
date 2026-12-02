/**
 * Customer wallet connect for pay-to-vault checkout.
 *
 * A visitor pays an invoice by sending L1 BTC (signet) to the merchant's
 * Tachi vault address. They can do it manually (copy address + amount) or
 * connect their own signet wallet — Xverse (via sats-connect) or UniSat —
 * and send the exact deposit in one click. The wallet signs and broadcasts
 * in-wallet; the existing pay-vault watcher confirms the deposit and the
 * API registers the VTXO.
 *
 * Hard rules, enforced by construction:
 * - Keys NEVER leave the user's wallet. This module never asks for, reads,
 *   or handles a mnemonic, seed phrase, or private key — there is no
 *   import/paste UI anywhere in this flow.
 * - The deposit is a plain Bitcoin transfer to a signet address. The
 *   recipient is always the merchant vault address from the payment
 *   record, the amount is always the invoice amount, and both are
 *   validated before any wallet call.
 * - A wallet on the wrong network cannot pay: only tb1… (signet) payment
 *   addresses are accepted, so a mainnet wallet fails loudly instead of
 *   sending real funds.
 *
 * This module is pure and dependency-free so it can be unit-tested in
 * node: wallet SDK calls (sats-connect) live in the component, and the
 * UniSat provider is passed in as a minimal interface.
 */

export type WalletProviderId = "xverse" | "unisat";

export type ConnectedWallet = {
  provider: WalletProviderId;
  /** The signet payment address the wallet will send from. */
  address: string;
  network: "signet";
};

export type WalletAvailability = {
  xverse: boolean;
  unisat: boolean;
};

export const WALLET_INSTALL_URLS: Record<WalletProviderId, string> = {
  xverse: "https://www.xverse.app/download",
  unisat: "https://unisat.io/download",
};

/** Mempool.space signet transaction link for a sent deposit. */
export function signetTxUrl(txid: string): string {
  return `https://mempool.space/signet/tx/${txid}`;
}

/**
 * Which wallets are installed in this browser. `source` is normally
 * `window`; it is a parameter so tests can pass a fake.
 */
export function detectWallets(source: unknown): WalletAvailability {
  const w = (source ?? {}) as Record<string, unknown>;
  const xverseProviders = w.XverseProviders as Record<string, unknown> | undefined;
  const xverse = Boolean(xverseProviders?.BitcoinProvider ?? w.BitcoinProvider);
  const unisat = Boolean(w.unisat);
  return { xverse, unisat };
}

/** Signet P2WPKH (tb1q…) or P2TR (tb1p…) address. */
export function isSignetAddress(address: string): boolean {
  return /^tb1[qp][0-9a-z]{38,62}$/.test(address.trim());
}

/**
 * The one transfer the wallet is asked to sign: the exact invoice amount
 * to the merchant vault address. Anything else is refused before the
 * wallet is even opened.
 */
export function buildDepositRecipients(
  vaultAddress: string,
  amountSats: number,
): Array<{ address: string; amount: number }> {
  const to = vaultAddress.trim();
  if (!isSignetAddress(to)) {
    throw new Error("The merchant vault address is not a signet address (expected tb1…).");
  }
  if (!Number.isSafeInteger(amountSats) || amountSats <= 0) {
    throw new Error("Enter a positive amount in sats.");
  }
  return [{ address: to, amount: amountSats }];
}

/**
 * Pick the wallet's signet payment address from a getAccounts-style
 * result. Prefers purpose "payment"; falls back to any signet address.
 * Returns null when the wallet is on the wrong network (e.g. mainnet).
 */
export function pickPaymentAddress(
  accounts: Array<{ address: string; purpose: string }>,
): string | null {
  const payment = accounts.find(
    (account) => account.purpose === "payment" && isSignetAddress(account.address),
  );
  if (payment) return payment.address;
  const anySignet = accounts.find((account) => isSignetAddress(account.address));
  return anySignet?.address ?? null;
}

/** Plain-language error for a failed wallet request. Nothing was sent. */
export function walletErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/user rejected|rejected by user|request rejected|denied|cancelled|canceled/i.test(message)) {
    return "Wallet request was rejected in the wallet. Nothing was sent.";
  }
  if (/not installed|no provider|provider not found|not detected/i.test(message)) {
    return "No wallet was found. Install Xverse or UniSat and try again.";
  }
  return message || "The wallet request failed. Nothing was sent.";
}

/** Minimal UniSat provider surface used here (window.unisat). */
export type UniSatLike = {
  requestAccounts(): Promise<string[]>;
  sendBitcoin(toAddress: string, satoshis: number): Promise<string>;
};

/** Connect UniSat and return its first signet payment address. */
export async function connectUniSat(unisat: UniSatLike): Promise<ConnectedWallet> {
  const accounts = await unisat.requestAccounts();
  const address = accounts?.[0];
  if (!address) throw new Error("UniSat returned no accounts.");
  if (!isSignetAddress(address)) {
    throw new Error("UniSat is not on signet (expected a tb1… address). Switch the wallet to Signet and reconnect.");
  }
  return { provider: "unisat", address, network: "signet" };
}

/** Send the exact deposit from UniSat. Returns the broadcast txid. */
export async function payWithUniSat(
  unisat: UniSatLike,
  input: { vaultAddress: string; amountSats: number },
): Promise<string> {
  const [recipient] = buildDepositRecipients(input.vaultAddress, input.amountSats);
  const txid = await unisat.sendBitcoin(recipient.address, recipient.amount);
  if (typeof txid !== "string" || !/^[0-9a-f]{64}$/i.test(txid)) {
    throw new Error("UniSat did not return a transaction id.");
  }
  return txid;
}
