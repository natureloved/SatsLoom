import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";

/**
 * SSRF defences for merchant webhook destinations.
 *
 * A webhook endpoint is a merchant-supplied URL the API POSTs to, which is
 * exactly an SSRF primitive if unchecked. The rules, applied at endpoint
 * creation AND re-applied on every delivery attempt (a hostname can be
 * re-pointed after it was saved):
 *
 * - HTTPS only. The one exception is an explicit local-development opt-in
 *   (SATSLOOM_WEBHOOK_ALLOW_HTTP_LOCALHOST=true) that allows plain HTTP to
 *   localhost / 127.0.0.1 / [::1] so a developer can run a receiver on
 *   their own machine. It is never on by default and must stay off in
 *   production; HTTP to anything else is always refused.
 * - No credentials, query string, or fragment in the URL, so secrets cannot
 *   ride in the stored/logged destination.
 * - No IP-literal hostnames (except the localhost dev exception) and no
 *   localhost / .local / .internal / single-label names. A public DNS name
 *   with a dot is required.
 * - At delivery time the hostname is resolved (A + AAAA) and EVERY answer
 *   must be a public address — private, loopback, link-local (including
 *   the 169.254.169.254 cloud metadata address), CGNAT, documentation,
 *   benchmarking, multicast, and reserved ranges are refused for IPv4 and
 *   IPv6, including IPv4-mapped / NAT64-embedded forms. The connection is
 *   then pinned to one validated address (the TLS servername stays the
 *   hostname, so certificate verification is unchanged), which closes the
 *   DNS-rebinding window between the check and the connect.
 * - Redirects are never followed: a 3xx is a failed delivery. Following
 *   one could bounce the POST at an internal target the checks never saw.
 * - The whole attempt has a hard deadline and the response body is read
 *   only up to a small cap, then discarded.
 */

export const WEBHOOK_ALLOW_HTTP_LOCALHOST_ENV = "SATSLOOM_WEBHOOK_ALLOW_HTTP_LOCALHOST";
export const WEBHOOK_TIMEOUT_MS_ENV = "SATSLOOM_WEBHOOK_TIMEOUT_MS";

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

export function webhookAllowHttpLocalhost(): boolean {
  return process.env[WEBHOOK_ALLOW_HTTP_LOCALHOST_ENV] === "true";
}

function webhookTimeoutMs(): number {
  const parsed = Number(process.env[WEBHOOK_TIMEOUT_MS_ENV]);
  if (Number.isFinite(parsed) && parsed >= 100 && parsed <= 30_000) return parsed;
  return DEFAULT_TIMEOUT_MS;
}

function hostnameOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
}

function isLocalhostName(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "::1";
}

/**
 * Validate a merchant-supplied endpoint URL. Returns the normalised URL
 * string, or null when refused. This is the syntactic check; the DNS /
 * public-address check happens at delivery time in postWebhookTarget.
 */
export function validatedEndpointUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  const hostname = hostnameOf(url);
  if (!hostname) return null;

  if (url.protocol === "http:") {
    // Local development only, and only when the operator opted in.
    if (!webhookAllowHttpLocalhost() || !isLocalhostName(hostname)) return null;
    return url.toString();
  }
  if (url.protocol !== "https:") return null;
  if (isIP(hostname)) return null;
  if (isLocalhostName(hostname)) return null;
  if (hostname.endsWith(".local") || hostname.endsWith(".internal") || hostname.endsWith(".home.arpa")) return null;
  // A public name: at least one dot, labels of letters/digits/hyphens, and
  // an alphabetic TLD (punycode xn-- labels pass the label rule).
  if (!hostname.includes(".")) return null;
  const labels = hostname.split(".");
  if (labels.some((label) => !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label))) return null;
  if (!/^[a-z]{2,}$/.test(labels[labels.length - 1])) return null;
  return url.toString();
}

/** Human-readable refusal for the console; kept in one place with the rules. */
export const ENDPOINT_URL_ERROR =
  "Use a public https:// address with a domain name — no IP addresses, localhost, private-network names, credentials, or query strings.";

/* ---------------------------------------------------------- public IPs */

function ipv4Number(address: string): number {
  return address.split(".").reduce((result, part) => ((result << 8) | Number(part)) >>> 0, 0);
}

const IPV4_NON_PUBLIC: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this host" / software
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT shared address space
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, incl. cloud metadata 169.254.169.254
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1 documentation
  ["192.88.99.0", 24], // 6to4 relay anycast (deprecated)
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2 documentation
  ["203.0.113.0", 24], // TEST-NET-3 documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, incl. 255.255.255.255
];

export function isPublicIpv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const ip = ipv4Number(address);
  return !IPV4_NON_PUBLIC.some(([network, prefix]) => {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (ip & mask) === (ipv4Number(network) & mask);
  });
}

/** Expand an IPv6 literal to its eight 16-bit groups, or null if malformed. */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase();
  // An embedded dotted-quad tail (::ffff:127.0.0.1) becomes two groups.
  const dotted = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    if (isIP(dotted[1]) !== 4) return null;
    const n = ipv4Number(dotted[1]);
    text = `${text.slice(0, dotted.index)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === "") return [];
    const groups = part.split(":").map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN));
    return groups.some((group) => Number.isNaN(group)) ? null : groups;
  };
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array(missing).fill(0), ...tail];
}

function embeddedIpv4(groups: number[]): string {
  const n = ((groups[6] << 16) | groups[7]) >>> 0;
  return [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join(".");
}

export function isPublicIpv6(address: string): boolean {
  if (isIP(address) !== 6) return false;
  const groups = ipv6Groups(address);
  if (!groups) return false;
  const [g0, g1, g2, g3, g4, g5] = groups;
  const firstFiveZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (firstFiveZero && g5 === 0) return false; // ::/96 unspecified/loopback/compat
  if (firstFiveZero && g5 === 0xffff) return isPublicIpv4(embeddedIpv4(groups)); // IPv4-mapped
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPublicIpv4(embeddedIpv4(groups)); // NAT64 well-known prefix
  }
  if ((g0 & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((g0 & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((g0 & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (g0 === 0x0100 && (g1 & 0xffc0) === 0) return false; // 100::/64 discard-only
  if (g0 === 0x2001 && g1 === 0x0db8) return false; // documentation
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0) return false; // benchmarking 2001:2::/48
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0010) return false; // ORCHID 2001:10::/28 (deprecated)
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0020) return false; // ORCHIDv2 2001:20::/28
  if (g0 === 0x5f00) return false; // SRv6 SIDs 5f00::/16
  return true;
}

export function isPublicIp(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPublicIpv4(address);
  if (family === 6) return isPublicIpv6(address);
  return false;
}

/* ------------------------------------------------------------- delivery */

export type ResolvedAddress = { address: string; family: number };
export type WebhookLookup = (hostname: string) => Promise<ResolvedAddress[]>;

const defaultLookup: WebhookLookup = async (hostname) =>
  lookup(hostname, { all: true, verbatim: true });

/**
 * Resolve a hostname and require every answer to be public. A name that
 * answers with a mix of public and private addresses is refused outright:
 * that is the DNS-rebinding shape, and picking the public one would still
 * let the name steer traffic by answer ordering.
 */
export async function resolvePublicAddresses(
  hostname: string,
  lookupFn: WebhookLookup = defaultLookup,
): Promise<ResolvedAddress[]> {
  const addresses = await lookupFn(hostname);
  if (!addresses.length || addresses.some(({ address }) => !isPublicIp(address))) {
    throw new Error("Webhook hostname did not resolve exclusively to public addresses");
  }
  return addresses;
}

/**
 * POST a signed delivery to a validated target. Resolves and pins a public
 * address at attempt time, never follows redirects, caps the response
 * read, and enforces one hard deadline for connect + response.
 */
export async function postWebhookTarget(
  url: string,
  body: string,
  headers: Record<string, string>,
  lookupFn: WebhookLookup = defaultLookup,
): Promise<number> {
  const target = new URL(url);
  const hostname = hostnameOf(target);

  // The explicit local-dev exception: plain HTTP to this machine only.
  if (target.protocol === "http:") {
    if (!webhookAllowHttpLocalhost() || !isLocalhostName(hostname)) {
      throw new Error("Webhook destination is not an allowed https address");
    }
    return requestOnce(http, target, body, headers, undefined, hostname);
  }
  if (target.protocol !== "https:") {
    throw new Error("Webhook destination is not an allowed https address");
  }
  const addresses = await resolvePublicAddresses(hostname, lookupFn);
  const pinned = addresses[0];
  return requestOnce(https, target, body, headers, pinned, hostname);
}

function requestOnce(
  transport: typeof http | typeof https,
  target: URL,
  body: string,
  headers: Record<string, string>,
  pinned: ResolvedAddress | undefined,
  hostname: string,
): Promise<number> {
  const timeoutMs = webhookTimeoutMs();
  return new Promise<number>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      fn();
    };
    const pinnedLookup = pinned
      ? ((_host: string, options: any, callback: any) => {
          if (options?.all) callback(null, [{ address: pinned.address, family: pinned.family }]);
          else callback(null, pinned.address, pinned.family);
        }) as any
      : undefined;
    const request = transport.request(
      target,
      {
        method: "POST",
        headers,
        lookup: pinnedLookup,
        // TLS identity stays the hostname even though the socket is pinned
        // to a validated address.
        servername: transport === https ? hostname : undefined,
        rejectUnauthorized: true,
      },
      (response) => {
        let read = 0;
        response.on("data", (chunk: Buffer) => {
          read += chunk.length;
          if (read > MAX_RESPONSE_BYTES) response.destroy();
        });
        response.on("end", () => finish(() => resolve(response.statusCode ?? 0)));
        response.on("error", () => finish(() => resolve(response.statusCode ?? 0)));
        // A receiver that streams forever is cut off by the deadline; a
        // receiver that closes early still counts by its status line.
        response.on("close", () => finish(() => resolve(response.statusCode ?? 0)));
      },
    );
    const deadline = setTimeout(() => {
      request.destroy(new Error("Webhook request timed out"));
    }, timeoutMs);
    deadline.unref?.();
    request.on("error", (error) => finish(() => reject(error)));
    request.end(body);
  });
}

/**
 * Legacy env-gated destination validation, kept byte-for-byte compatible
 * with the pre-endpoint rules so an already-configured store URL keeps
 * working: HTTPS, no credentials/query/fragment, no IP-literal or
 * localhost/.local/.internal host, an exact origin match in the operator
 * allow list, and the global signing secret configured. (Delivery still
 * goes through postWebhookTarget, so the public-address checks apply.)
 */
export function validatedLegacyWebhookUrl(
  value: string,
  allowedOrigins: string[],
  hasGlobalSecret: boolean,
): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const hostname = hostnameOf(url);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  if (isIP(hostname) || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) return null;
  const allowed = allowedOrigins.some((entry) => {
    try {
      const parsed = new URL(entry);
      const allowHost = hostnameOf(parsed);
      return parsed.protocol === "https:" && !parsed.username && !parsed.password && parsed.pathname === "/" &&
        !parsed.search && !parsed.hash && !isIP(allowHost) && parsed.origin === url.origin;
    } catch {
      return false;
    }
  });
  if (!allowed || !hasGlobalSecret) return null;
  return url.toString();
}
