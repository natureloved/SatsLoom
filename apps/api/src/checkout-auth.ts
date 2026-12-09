import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** Customer-facing capability for one invoice. Returned once, at invoice creation. */
export function newCheckoutToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashCheckoutToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function checkoutTokenMatches(storedHex: string | undefined, token: string | null): boolean {
  if (!storedHex || !token || !/^[0-9a-f]{64}$/.test(storedHex)) return false;
  const provided = createHash("sha256").update(token).digest();
  const expected = Buffer.from(storedHex, "hex");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

/** `Authorization: Checkout <token>` — not the operator Bearer token. */
export function presentedCheckoutToken(authorization: string | undefined): string | null {
  if (!authorization) return null;
  const match = authorization.match(/^Checkout\s+([A-Za-z0-9_-]{32,128})$/);
  return match?.[1] ?? null;
}

/**
 * Webhook bodies say whether the event moved signet sats.
 * An explicit `simulation` on the event (or its settlement) wins; otherwise
 * the server's demo-mode flag is the fallback.
 */
export function webhookSimulation(data: unknown, fallback: boolean): boolean {
  if (!data || typeof data !== "object") return fallback;
  const record = data as Record<string, unknown>;
  if (typeof record.simulation === "boolean") return record.simulation;
  const settlement = record.settlement;
  if (settlement && typeof settlement === "object" && typeof (settlement as Record<string, unknown>).simulation === "boolean") {
    return (settlement as Record<string, unknown>).simulation as boolean;
  }
  return fallback;
}
