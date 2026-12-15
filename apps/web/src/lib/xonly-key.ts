/**
 * Client-side check for the "Public key" paste field, run before any API
 * call so a wrong paste gets a specific, immediate explanation.
 *
 * The common mistake (15 Dec 2026): the vault's bech32 address is shown
 * right above the field, so it gets pasted in as if it were the key. Name
 * that case exactly instead of a generic format error.
 */
export function xOnlyKeyProblem(value: string): string | null {
  const trimmed = value.trim();
  if (/^(tb1|bc1|bcrt1)[a-z0-9]{20,}$/i.test(trimmed)) {
    return "That is a vault address. Paste the 64-character x-only public key instead.";
  }
  if (!/^[0-9a-f]{64}$/i.test(trimmed)) {
    return "Paste the 64-character x-only public key from your Tachi vault (64 hex characters, no address).";
  }
  return null;
}
