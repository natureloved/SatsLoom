/**
 * Customer wallet connect for pay-to-vault checkout.
 *
 * A visitor pays an invoice by sending L1 BTC on TACHI signet to the
 * merchant's Tachi vault address. Tachi signet (tachi-signet-1) is its own
 * chain: addresses look like public signet (tb1…), but a payment sent on
 * public signet or mainnet lands on the wrong chain, is never seen by the
 * Tachi daemon, and never credits the invoice. Every surface that offers
 * wallet payment must say so, and the Xverse flow asks the wallet to add
 * and switch to the Tachi signet network before connecting or sending.
 *
 * They can pay manually (copy address + amount, from a wallet already on
 * Tachi signet) or connect Xverse (via sats-connect) / UniSat and send the
 * exact deposit in one click. The wallet signs and broadcasts in-wallet;
 * the existing pay-vault watcher confirms the deposit and the API
 * registers the VTXO.
 *
 * Hard rules, enforced by construction:
 * - Keys NEVER leave the user's wallet. This module never asks for, reads,
 *   or handles a mnemonic, seed phrase, or private key — there is no
 *   import/paste UI anywhere in this flow.
 * - The deposit is a plain Bitcoin transfer to a Tachi signet address. The
 *   recipient is always the merchant vault address from the payment
 *   record, the amount is always the invoice amount, and both are
 *   validated before any wallet call.
 * - A wallet on mainnet cannot pay: only tb1… payment addresses are
 *   accepted, so a mainnet wallet fails loudly instead of sending real
 *   funds. Note the tb1… check cannot distinguish Tachi signet from
 *   public signet — that is what the network switch and the copy are for.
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

/**
 * The only network a pay-to-vault deposit can settle on. Tachi signet is
 * not public signet: same tb1… address format, different chain.
 */
export const TACHI_SIGNET = {
  name: "Tachi signet",
  rpcUrl: "https://rpc-signet.tachibtc.com",
  explorerUrl: "https://signet.tachibtcscan.com",
} as const;

/** One-line network warning shown wherever wallet payment is offered. */
export const TACHI_SIGNET_WARNING =
  "Tachi signet only — this vault lives on Tachi's signet chain, not public signet. A payment sent from public signet or mainnet lands on the wrong chain and will not credit this invoice.";

/**
 * sats-connect wallet_addNetwork params that add Tachi signet as a custom
 * Bitcoin network and switch the wallet to it. Supported by the installed
 * sats-connect (AddNetworkParams bitcoin variant); whether a given wallet
 * build honours it can only be proven with the real wallet, so callers
 * must fail loudly — never silently send on whatever network is active.
 */
export function tachiSignetAddNetworkParams(): {
  chain: "bitcoin";
  type: "Signet";
  name: string;
  rpcUrl: string;
  blockExplorerUrl: string;
  switch: true;
} {
  return {
    chain: "bitcoin",
    type: "Signet",
    name: TACHI_SIGNET.name,
    rpcUrl: TACHI_SIGNET.rpcUrl,
    blockExplorerUrl: TACHI_SIGNET.explorerUrl,
    switch: true,
  };
}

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

/**
 * Ask Xverse (via sats-connect) to add Tachi signet and switch to it.
 * Throws with a plain-language message when the wallet refuses or does
 * not support custom networks — callers must not connect or send after
 * that, because the payment would land on the wrong chain.
 */
export async function switchXverseToTachiSignet(
  request: (method: "wallet_addNetwork", params: ReturnType<typeof tachiSignetAddNetworkParams>) => Promise<{
    status: string;
    error?: { message: string };
  }>,
): Promise<void> {
  let response: { status: string; error?: { message: string } };
  try {
    response = await request("wallet_addNetwork", tachiSignetAddNetworkParams());
  } catch (cause) {
    throw new Error(
      `Xverse could not switch to Tachi signet (${walletErrorMessage(cause)}). Nothing was sent — a payment from public signet would not credit this invoice.`,
    );
  }
  if (response.status === "error") {
    throw new Error(
      `Xverse could not switch to Tachi signet (${response.error?.message ?? "wallet refused the network"}). Nothing was sent — a payment from public signet would not credit this invoice.`,
    );
  }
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
    throw new Error(
      "UniSat is not on a signet network (expected a tb1… address). Switch UniSat to Tachi signet — public signet payments will not credit — and reconnect.",
    );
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
