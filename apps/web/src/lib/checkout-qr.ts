/**
 * Checkout QR payload and payable-state rules (must-fix, 15 Dec 2026).
 *
 * The QR encodes this checkout's own URL, token included, in the URL
 * fragment. The fragment never leaves the payer's browser (it is not
 * sent to any server), and the token is scoped to this one invoice —
 * the payer scanning the QR is exactly who the checkout link was
 * issued for. The single-use handoff code is deliberately NOT used
 * here: it is minted for the Xverse app deep link, where the URL
 * passes through a third-party app, and a QR must survive being
 * scanned more than once (a burned single-use code would strand the
 * second scan). Without the token the scanned page could only load
 * the public view and every pay action auth-failed.
 */
export function checkoutQrPayload(input: {
  origin: string;
  invoiceId: string;
  token?: string | null;
  address?: string;
  amountSats: string;
}): string {
  if (input.address) {
    const sats = Number(input.amountSats);
    const btc = Number.isFinite(sats) ? (sats / 100_000_000).toFixed(8) : "0";
    return `bitcoin:${input.address}?amount=${btc}`;
  }
  const token = input.token ? `/${input.token}` : "";
  return `${input.origin}/#checkout/${input.invoiceId}${token}`;
}

/**
 * A checkout may offer payment actions only while it is waiting and
 * unexpired. Expired, settled, refunded and invalid checkouts must
 * not show pay buttons — the clock check covers the moment expiry
 * passes on an open page, before the next poll flips the status.
 */
export function isPayableCheckout(
  merchantStatus: string | undefined,
  expiresAt: string | undefined,
  now: number = Date.now(),
): boolean {
  if (merchantStatus !== "New" && merchantStatus !== "Processing") return false;
  const expiry = Date.parse(expiresAt ?? "");
  return Number.isFinite(expiry) && expiry > now;
}

/** Heading + explanation for a checkout that can no longer be paid. */
export function closedCheckoutCopy(merchantStatus: string | undefined): {
  heading: string;
  body: string;
} {
  if (merchantStatus === "Invalid") {
    return {
      heading: "Could not complete",
      body: "This checkout can no longer be paid. Ask the merchant for a new checkout link.",
    };
  }
  return {
    heading: "Expired",
    body: "This checkout has expired and can no longer be paid. Ask the merchant for a new checkout link.",
  };
}
