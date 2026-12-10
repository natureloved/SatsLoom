import { createHmac, timingSafeEqual } from "node:crypto";

/** Header value for `x-satsloom-signature`. HMAC-SHA256 of the raw JSON body. */
export function webhookSignature(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export function webhookSignaturesMatch(secret: string, body: string, header: string | undefined): boolean {
  if (!secret || !header) return false;
  const expected = Buffer.from(webhookSignature(secret, body));
  const actual = Buffer.from(header.trim());
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
