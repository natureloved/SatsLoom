import { describe, expect, it } from "vitest";
import { isPrivateOrLoopbackIp, resolveClientIp } from "./client-ip.ts";
import {
  AUTH_CONNECTING_IP_RATE_LIMIT,
  AUTH_IP_RATE_LIMIT,
  AUTH_RATE_LIMIT,
  authRateLimited,
  resetAccounts,
} from "./accounts.ts";

/**
 * Audit proof (2026-12-16 medium): auth rate limiting must resolve the
 * real client behind the Vercel-rewrite -> Render chain, independent
 * chains must get independent buckets, and spoofed X-Forwarded-For
 * direct to Render must not rotate the bucket or burn a victim's.
 * Header shapes simulate the documented platform behaviour; see
 * client-ip.ts for the chain anatomy and the residual risk.
 */

const EDGE = "104.23.160.178"; // Render Cloudflare edge append
const VERCEL_EGRESS = "203.0.113.50";
const VICTIM = "198.51.100.10";
const ATTACKER = "192.0.2.77";

function viaVercel(client: string) {
  return resolveClientIp({
    headers: {
      "x-forwarded-for": `${client}, ${VERCEL_EGRESS}, ${EDGE}`,
      "cf-connecting-ip": VERCEL_EGRESS,
    },
    remoteAddress: "10.0.0.5",
    trustCfConnectingIp: true,
  });
}

function directToRender(spoofed: string[]) {
  return resolveClientIp({
    headers: {
      "x-forwarded-for": [...spoofed, ATTACKER, EDGE].join(", "),
      "cf-connecting-ip": ATTACKER,
    },
    remoteAddress: "10.0.0.5",
    trustCfConnectingIp: true,
  });
}

describe("resolveClientIp", () => {
  it("resolves the browser IP behind the Vercel rewrite and Render edge", () => {
    expect(viaVercel(VICTIM)).toEqual({ candidateIp: VICTIM, connectingIp: VERCEL_EGRESS });
    expect(viaVercel(ATTACKER)).toEqual({ candidateIp: ATTACKER, connectingIp: VERCEL_EGRESS });
  });

  it("resolves a direct Render caller to its real connecting IP", () => {
    expect(directToRender([])).toEqual({ candidateIp: ATTACKER, connectingIp: ATTACKER });
  });

  it("keeps the unforgeable connecting IP when XFF is spoofed direct to Render", () => {
    // The spoofed candidate is structurally indistinguishable from a
    // Vercel chain, but the connecting IP stays the attacker's, which
    // is what separates the buckets below.
    expect(directToRender([VICTIM])).toEqual({ candidateIp: VICTIM, connectingIp: ATTACKER });
    expect(directToRender(["203.0.113.1", "203.0.113.2"]).connectingIp).toBe(ATTACKER);
  });

  it("ignores forwarded headers without a trusted edge", () => {
    expect(resolveClientIp({
      headers: { "x-forwarded-for": VICTIM, "cf-connecting-ip": VICTIM },
      remoteAddress: ATTACKER,
    })).toEqual({ candidateIp: ATTACKER, connectingIp: ATTACKER });
    expect(resolveClientIp({
      headers: { "x-forwarded-for": "not-an-ip, also-not" },
      remoteAddress: ATTACKER,
      trustCfConnectingIp: true,
    })).toEqual({ candidateIp: ATTACKER, connectingIp: ATTACKER });
  });

  it("reads the Vercel-overwritten XFF when the API runs on Vercel", () => {
    expect(resolveClientIp({
      headers: { "x-forwarded-for": VICTIM },
      remoteAddress: "10.0.0.9",
      behindVercel: true,
    })).toEqual({ candidateIp: VICTIM, connectingIp: "10.0.0.9" });
  });

  it("classifies private proxy hops for trustProxy", () => {
    for (const ip of ["10.0.0.5", "172.16.1.2", "192.168.1.1", "127.0.0.1", "::1", "fd00::1"]) {
      expect(isPrivateOrLoopbackIp(ip)).toBe(true);
    }
    for (const ip of [VICTIM, ATTACKER, "8.8.8.8", "not-an-ip"]) {
      expect(isPrivateOrLoopbackIp(ip)).toBe(false);
    }
  });
});

describe("auth rate limit buckets", () => {
  it("gives independent buckets to different XFF chains", () => {
    resetAccounts();
    const attacker = viaVercel(ATTACKER);
    const victim = viaVercel(VICTIM);
    for (let attempt = 0; attempt < AUTH_RATE_LIMIT; attempt += 1) {
      expect(authRateLimited(attacker, "victim@example.com")).toBe(false);
    }
    expect(authRateLimited(attacker, "victim@example.com")).toBe(true);
    // Ten failures from the attacker's chain do not limit the victim.
    expect(authRateLimited(victim, "victim@example.com")).toBe(false);
  });

  it("does not let spoofed XFF direct to Render burn the victim bucket", () => {
    resetAccounts();
    const spoofing = directToRender([VICTIM]);
    const victim = viaVercel(VICTIM);
    for (let attempt = 0; attempt < AUTH_RATE_LIMIT; attempt += 1) {
      expect(authRateLimited(spoofing, "victim@example.com")).toBe(false);
    }
    expect(authRateLimited(spoofing, "victim@example.com")).toBe(true);
    expect(authRateLimited(victim, "victim@example.com")).toBe(false);
  });

  it("bounds mass registration by per-IP ceilings when emails rotate", () => {
    resetAccounts();
    const identity = viaVercel(ATTACKER);
    for (let attempt = 0; attempt < AUTH_IP_RATE_LIMIT; attempt += 1) {
      expect(authRateLimited(identity, `rotating-${attempt}@example.com`)).toBe(false);
    }
    expect(authRateLimited(identity, "rotating-next@example.com")).toBe(true);
  });

  it("does not let spoofed attempts naming the victim IP burn the victim candidate ceiling", () => {
    resetAccounts();
    const spoofing = directToRender([VICTIM]);
    const victim = viaVercel(VICTIM);
    // Past the candidate ceiling, rotating emails so only the
    // candidate-pair ceiling can bite. The spoofed pair is
    // (attacker connecting, victim candidate); the victim arriving
    // via Vercel is (egress connecting, victim candidate).
    for (let attempt = 0; attempt < AUTH_IP_RATE_LIMIT; attempt += 1) {
      expect(authRateLimited(spoofing, `spoof-${attempt}@example.com`)).toBe(false);
    }
    for (let attempt = 0; attempt < 11; attempt += 1) {
      expect(authRateLimited(spoofing, `spoof-over-${attempt}@example.com`)).toBe(true);
    }
    expect(authRateLimited(victim, "victim@example.com")).toBe(false);
  });

  it("does not let one candidate burn the shared connecting ceiling past its own cap", () => {
    resetAccounts();
    const attacker = viaVercel(ATTACKER);
    const bystander = viaVercel(VICTIM);
    // 61 attempts from one candidate on the shared Vercel egress,
    // rotating emails. Only the first 30 are under the candidate
    // budget; the rest must not bump the connecting bucket.
    for (let attempt = 0; attempt < AUTH_IP_RATE_LIMIT; attempt += 1) {
      expect(authRateLimited(attacker, `burn-${attempt}@example.com`)).toBe(false);
    }
    for (let attempt = 0; attempt < 31; attempt += 1) {
      expect(authRateLimited(attacker, `burn-over-${attempt}@example.com`)).toBe(true);
    }
    // A second candidate sharing the egress is not rate-limited.
    expect(authRateLimited(bystander, "bystander@example.com")).toBe(false);
  });

  it("bounds candidate-IP rotation direct to Render by the connecting ceiling", () => {
    resetAccounts();
    for (let attempt = 0; attempt < AUTH_CONNECTING_IP_RATE_LIMIT; attempt += 1) {
      const identity = directToRender([`203.0.113.${attempt + 1}`]);
      expect(authRateLimited(identity, `spoof-${attempt}@example.com`)).toBe(false);
    }
    const identity = directToRender(["203.0.113.250"]);
    expect(authRateLimited(identity, "spoof-next@example.com")).toBe(true);
  });
});
