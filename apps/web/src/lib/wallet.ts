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
 * Tachi signet) or connect Xverse (via sats-connect) and send the exact
 * deposit in one click. Xverse is the only connected wallet offered:
 * UniSat has no custom-network support, so it cannot be switched to
 * Tachi signet — its "Signet" is public Bitcoin signet, a different
 * chain — and offering it would send payments that never credit. The wallet signs and broadcasts in-wallet;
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
 * node: wallet SDK calls (sats-connect) live in the component.
 */

export type WalletProviderId = "xverse";

export type ConnectedWallet = {
  provider: WalletProviderId;
  /** The signet payment address the wallet will send from. */
  address: string;
  network: "signet";
};

export type WalletAvailability = {
  xverse: boolean;
};

export const WALLET_INSTALL_URLS: Record<WalletProviderId, string> = {
  xverse: "https://www.xverse.app/download",
};

/**
 * Xverse mobile app entry (official sats-connect mobile integration):
 * the app has no WalletConnect and no connect-and-return callback, so a
 * phone browser without an injected provider hands off by opening this
 * page inside the Xverse in-app browser, where the provider is injected
 * and the normal sats-connect flow runs. The Universal/App Link takes
 * only the `browser` path with a `url` parameter; the legacy custom
 * scheme is deprecated and must not be used. When the app is not
 * installed, the connect.xverse.app bridge shows the install prompt.
 */
export const XVERSE_APP_BROWSER_URL = "https://connect.xverse.app/browser";

/**
 * Deep link that opens `currentUrl` inside the Xverse app browser.
 *
 * The checkout bearer token must NEVER ride this link: the target URL sits
 * in connect.xverse.app's query string, visible to a third party and its
 * logs. A `#checkout/<id>/<token>` hash is therefore stripped to
 * `#checkout/<id>`, or — when the caller exchanged the token for a
 * single-use handoff code first — to `#checkout/<id>/handoff/<code>`,
 * which the in-app page redeems for a fresh scoped token. Token-like
 * query parameters are dropped too. The sanitized URL is encoded as one
 * parameter value so nothing truncates at the first `#` or `&`.
 */
export function xverseAppBrowserUrl(currentUrl: string, handoffCode?: string): string {
  let parsed: URL;
  try {
    parsed = new URL(currentUrl);
  } catch {
    throw new Error("Cannot open this page in the Xverse app: the page address is not a valid URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Cannot open this page in the Xverse app: only http(s) pages can be handed off.");
  }
  const checkout = parsed.hash.match(/^#checkout\/([0-9a-fA-F-]{36})(?:\/.*)?$/);
  if (checkout) {
    parsed.hash = handoffCode
      ? `#checkout/${checkout[1]}/handoff/${handoffCode}`
      : `#checkout/${checkout[1]}`;
  }
  for (const key of [...parsed.searchParams.keys()]) {
    if (/token|secret|authorization/i.test(key)) parsed.searchParams.delete(key);
  }
  return `${XVERSE_APP_BROWSER_URL}?url=${encodeURIComponent(parsed.toString())}`;
}

export type MobileBrowserEnv = {
  userAgent?: string;
  /** navigator.maxTouchPoints; undefined when unknown. */
  maxTouchPoints?: number;
  /** matchMedia("(pointer: coarse)").matches; undefined when unknown. */
  coarsePointer?: boolean;
};

const MOBILE_UA =
  /Android|iPhone|iPod|iPad|Windows Phone|IEMobile|webOS|BlackBerry|BB10|Opera Mini|Mobile Safari|Mobile\//i;

/**
 * Is this a phone/tablet browser (where the Xverse app hand-off makes
 * sense) rather than a desktop browser (where install guidance applies)?
 * A mobile user agent is required, corroborated by touch or a coarse
 * pointer when that signal is known — a touchscreen Windows laptop keeps
 * its desktop UA and fine pointer, so it never matches. iPadOS Safari
 * reports a Macintosh UA, so that counts only with multi-touch, which a
 * real Mac does not have.
 */
export function isMobileBrowser(env: MobileBrowserEnv): boolean {
  const ua = env.userAgent ?? "";
  const touchKnown = env.maxTouchPoints !== undefined || env.coarsePointer !== undefined;
  const hasTouch = (env.maxTouchPoints ?? 0) > 0 || env.coarsePointer === true;
  if (/Macintosh/i.test(ua) && !MOBILE_UA.test(ua)) {
    return (env.maxTouchPoints ?? 0) > 1 && env.coarsePointer !== false;
  }
  if (!MOBILE_UA.test(ua)) return false;
  return !touchKnown || hasTouch;
}

export type XverseConnectRoute = "provider" | "app" | "install";

/**
 * Which connect path a surface should offer, in detection order: an
 * injected provider (extension or Xverse in-app browser) always wins and
 * runs sats-connect in place; a phone browser without one hands off to
 * the Xverse app; a desktop browser without one gets install guidance.
 */
export function xverseConnectRoute(input: {
  providerPresent: boolean;
  mobile: boolean;
}): XverseConnectRoute {
  if (input.providerPresent) return "provider";
  return input.mobile ? "app" : "install";
}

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
  return { xverse };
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

export type XverseAccount = {
  address: string;
  publicKey: string;
  purpose: string;
  addressType?: string;
};

/**
 * Merchant receiving key from a connected Xverse wallet: the ordinals
 * (Taproot) account's x-only public key. Settled invoices pay this key on
 * the Tachi ledger, exactly like a pasted vault key, so it registers
 * through the same merchant-vault/connect path. Accepts a 64-hex x-only
 * key or a 66-hex compressed key (prefix stripped). Returns null when no
 * signet Taproot account with a usable key is present — the caller must
 * fail loudly rather than register a payment (P2WPKH) key, whose x-only
 * form is not a vault receiving key.
 */
export function pickMerchantXverseKey(
  accounts: XverseAccount[],
): { xOnlyKey: string; address: string } | null {
  const taproot = accounts.filter(
    (account) =>
      account.purpose === "ordinals" &&
      /^tb1p[0-9a-z]{38,62}$/.test(account.address.trim()) &&
      (account.addressType === undefined || account.addressType === "p2tr"),
  );
  for (const account of taproot) {
    const publicKey = account.publicKey.trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(publicKey)) {
      return { xOnlyKey: publicKey, address: account.address.trim() };
    }
    if (/^0[23][0-9a-f]{64}$/.test(publicKey)) {
      return { xOnlyKey: publicKey.slice(2), address: account.address.trim() };
    }
  }
  return null;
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
    return "No wallet was found. Install Xverse and try again.";
  }
  return message || "The wallet request failed. Nothing was sent.";
}

