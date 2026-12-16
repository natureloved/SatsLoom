import { isIP } from "node:net";

/**
 * Real client IP for the Vercel-rewrite -> Render deployment, for auth
 * rate limiting. The chain shapes (verified against platform behaviour,
 * 2026-12-16):
 *
 * - Browser -> Vercel rewrite -> Render: Vercel overwrites
 *   X-Forwarded-For with the browser IP (it does not forward a
 *   client-supplied value), then Render's Cloudflare edge appends the
 *   address that connected to it (a Vercel egress IP) and its own edge
 *   address. The app sees XFF "client, vercelEgress, cloudflareEdge"
 *   and CF-Connecting-IP "vercelEgress".
 * - Direct to Render: Cloudflare appends the real connecting address
 *   and its edge address to whatever XFF the caller supplied, and sets
 *   CF-Connecting-IP to the real connecting address. A caller-supplied
 *   CF-Connecting-IP is rejected by the edge, so that header is the one
 *   unforgeable connecting address in this deployment.
 *
 * A direct caller who spoofs one XFF entry produces a chain that is
 * structurally identical to the Vercel chain ("spoof, attacker, edge"
 * vs "client, vercelEgress, edge"), so no parser can tell them apart
 * from the chain alone. The resolver therefore returns BOTH addresses:
 *
 * - candidateIp: the claimed original client (the real browser IP on
 *   the Vercel path; forgeable by a direct caller), and
 * - connectingIp: CF-Connecting-IP when the Render edge is trusted,
 *   else the socket peer (the Vercel egress IP on the rewrite path;
 *   the real attacker address on a direct call).
 *
 * Rate-limit buckets key on the pair, so a direct caller spoofing a
 * victim's candidate IP lands in a different bucket than the victim
 * arriving through Vercel (different connectingIp) and cannot burn the
 * victim's budget — including the candidate ceiling, which keys on
 * the candidate+connecting pair, never the forgeable candidate alone.
 * The connectingIp ceiling bounds mass registration: rotating the
 * candidate direct-to-Render still hits it. Buckets are peeked
 * before bumping, so attempts already over the email/candidate
 * budget do not keep burning the shared connecting ceiling for other
 * users on the same Vercel egress. Residual risk, stated plainly: a
 * direct caller can rotate candidate IPs up to the connectingIp
 * ceiling; Vercel egress rotation multiplies the candidate-pair
 * bound (each egress forms a new pair); and users sharing one Vercel
 * egress IP share the connecting ceiling. A shared secret header
 * injected by the Vercel rewrite would be needed to do better, and
 * that is an infra change.
 */

export type ClientIpIdentity = {
  /** Claimed original client IP (real on the Vercel path). */
  candidateIp: string;
  /** Unforgeable connecting address at the Render edge / socket peer. */
  connectingIp: string;
};

function validIp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return isIP(trimmed) ? trimmed : null;
}

/** XFF entries, or [] when absent or any entry is not a plain IP. */
function forwardedChain(header: unknown): string[] {
  if (typeof header !== "string" || !header.trim()) return [];
  const entries = header.split(",").map((entry) => entry.trim());
  if (entries.some((entry) => !isIP(entry))) return [];
  return entries;
}

export function resolveClientIp(input: {
  headers: Record<string, unknown>;
  remoteAddress?: string | null;
  /** True only when the API itself runs on Vercel (it overwrites XFF). */
  behindVercel?: boolean;
  /** True only on Render, whose Cloudflare edge sets CF-Connecting-IP. */
  trustCfConnectingIp?: boolean;
}): ClientIpIdentity {
  const socketIp = validIp(input.remoteAddress ?? undefined) ?? "unknown";
  const cfIp = input.trustCfConnectingIp ? validIp(input.headers["cf-connecting-ip"]) : null;
  const connectingIp = cfIp ?? socketIp;
  const chain = forwardedChain(input.headers["x-forwarded-for"]);

  let candidateIp = connectingIp;
  if (cfIp && chain.length >= 2 && chain[chain.length - 2] === cfIp) {
    // "client, connecting, edge" (Vercel path), or "connecting, edge"
    // for a direct call with no spoofed entries.
    candidateIp = chain[chain.length - 3] ?? cfIp;
  } else if (cfIp && chain.length >= 1 && chain[chain.length - 1] === cfIp) {
    // Chain without the edge append: "client, connecting".
    candidateIp = chain[chain.length - 2] ?? cfIp;
  } else if (input.behindVercel && chain.length >= 1) {
    // Vercel overwrote XFF with the browser IP; it is the only entry.
    candidateIp = chain[0];
  }
  return { candidateIp, connectingIp };
}

/**
 * True for loopback / private / link-local addresses: the Render
 * internal proxy that connects to the app, and local development.
 * Used as the Fastify trustProxy predicate so forwarded headers are
 * only honoured when the socket peer is our own proxy hop, never when
 * a public caller connects directly. (Fastify 5.12 removed numeric
 * hop-count trustProxy; a predicate that inspects the address is the
 * supported form.)
 */
export function isPrivateOrLoopbackIp(address: string): boolean {
  const ip = validIp(address);
  if (!ip) return false;
  if (ip === "::1") return true;
  const v4 = ip.startsWith("::ffff:") ? ip.slice("::ffff:".length) : ip;
  if (isIP(v4) !== 4) {
    const lower = ip.toLowerCase();
    return lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe8") ||
      lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb");
  }
  const [a, b] = v4.split(".").map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 169 && b === 254);
}
