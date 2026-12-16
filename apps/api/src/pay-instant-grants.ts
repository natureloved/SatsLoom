import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { satsloomDataDir } from "./data-dir.ts";
import { scheduleDurableSync } from "./durable-sync.ts";

/**
 * Operator-approved pay-instant allowances.
 *
 * Registered stores start on the small shared demo allowance in
 * tachi-pay-instant.ts (2,500 per invoice / per store, 5,000 combined)
 * so open registration cannot drain the operator-funded demo pool.
 * The operator can approve a trusted store for a larger per-invoice
 * and lifetime cap; that store is then counted against its own grant
 * instead of the shared combined cap. Only the operator token can
 * grant or revoke — a merchant session can never raise its own cap.
 *
 * Persisted as its own JSON document (pay-instant-grants.json in the
 * data directory, mirrored to Postgres by durable-sync), with an
 * append-only audit log of who granted what, when, old and new.
 * Tests keep this in memory unless SATSLOOM_PAY_INSTANT_GRANTS_FILE
 * points somewhere.
 */

export type PayInstantGrant = {
  storeId: string;
  perInvoiceCapSats: string;
  lifetimeCapSats: string;
  grantedBy: "operator";
  createdAt: string;
  updatedAt: string;
};

export type PayInstantGrantAuditEntry = {
  id: string;
  storeId: string;
  actor: "operator";
  at: string;
  previous: { perInvoiceCapSats: string; lifetimeCapSats: string } | null;
  next: { perInvoiceCapSats: string; lifetimeCapSats: string } | null;
};

type GrantsState = {
  version: 1;
  grants: PayInstantGrant[];
  audit: PayInstantGrantAuditEntry[];
};

/** Absurd-value bound: no grant may promise more than 1 BTC of demo pool. */
export const PAY_INSTANT_GRANT_MAX_SATS = 100_000_000n;
const AUDIT_KEEP = 500;

function emptyState(): GrantsState {
  return { version: 1, grants: [], audit: [] };
}

let state: GrantsState = emptyState();

function grantsFile(): string | null {
  const override = process.env.SATSLOOM_PAY_INSTANT_GRANTS_FILE?.trim();
  if (override) return override;
  if (process.env.NODE_ENV === "test") return null;
  return join(satsloomDataDir(), "pay-instant-grants.json");
}

function persist(): void {
  const file = grantsFile();
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    chmodSync(dirname(file), 0o700);
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    scheduleDurableSync();
  } catch (error) {
    console.error("[pay-instant-grants] failed to persist grants:", error instanceof Error ? error.message : String(error));
  }
}

function validGrant(value: unknown): value is PayInstantGrant {
  if (!value || typeof value !== "object") return false;
  const grant = value as Partial<PayInstantGrant>;
  return typeof grant.storeId === "string" && grant.storeId.length > 0 &&
    typeof grant.perInvoiceCapSats === "string" && /^\d+$/.test(grant.perInvoiceCapSats) &&
    typeof grant.lifetimeCapSats === "string" && /^\d+$/.test(grant.lifetimeCapSats);
}

export function loadPayInstantGrants(): void {
  const file = grantsFile();
  if (!file || !existsSync(file)) {
    state = emptyState();
    return;
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<GrantsState>;
    state = {
      version: 1,
      grants: (Array.isArray(parsed.grants) ? parsed.grants : []).filter(validGrant),
      audit: Array.isArray(parsed.audit) ? parsed.audit.slice(-AUDIT_KEEP) : [],
    };
  } catch (error) {
    console.error("[pay-instant-grants] unreadable grants file, starting empty:", error instanceof Error ? error.message : String(error));
    state = emptyState();
  }
}

/** Test hook: drop every grant and audit entry. */
export function resetPayInstantGrants(): void {
  state = emptyState();
}

export function getPayInstantGrant(storeId: string): PayInstantGrant | null {
  const grant = state.grants.find((candidate) => candidate.storeId === storeId);
  return grant ? { ...grant } : null;
}

export function listPayInstantGrants(): PayInstantGrant[] {
  return state.grants.map((grant) => ({ ...grant }));
}

export function listPayInstantGrantAudit(limit = 50): PayInstantGrantAuditEntry[] {
  return state.audit.slice(-limit).reverse().map((entry) => ({ ...entry }));
}

/** Parse a cap from request input: integer sats, string or number. */
export function parseGrantCapSats(value: unknown): bigint | null {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    return BigInt(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = BigInt(value.trim());
    return parsed > 0n ? parsed : null;
  }
  return null;
}

export type GrantValidation =
  | { ok: true; perInvoiceCapSats: bigint; lifetimeCapSats: bigint }
  | { ok: false; error: string };

export function validateGrantCaps(perInvoiceInput: unknown, lifetimeInput: unknown): GrantValidation {
  const perInvoiceCapSats = parseGrantCapSats(perInvoiceInput);
  const lifetimeCapSats = parseGrantCapSats(lifetimeInput);
  if (perInvoiceCapSats === null || lifetimeCapSats === null) {
    return { ok: false, error: "Give both caps as whole sats above zero." };
  }
  if (perInvoiceCapSats > PAY_INSTANT_GRANT_MAX_SATS || lifetimeCapSats > PAY_INSTANT_GRANT_MAX_SATS) {
    return { ok: false, error: `Caps cannot exceed ${PAY_INSTANT_GRANT_MAX_SATS.toLocaleString("en-US")} sats.` };
  }
  if (perInvoiceCapSats > lifetimeCapSats) {
    return { ok: false, error: "The per-invoice cap cannot exceed the lifetime cap." };
  }
  return { ok: true, perInvoiceCapSats, lifetimeCapSats };
}

function capsOf(grant: PayInstantGrant | null): PayInstantGrantAuditEntry["next"] {
  return grant
    ? { perInvoiceCapSats: grant.perInvoiceCapSats, lifetimeCapSats: grant.lifetimeCapSats }
    : null;
}

/** Create or replace a store grant, recording the change in the audit log. */
export function setPayInstantGrant(
  storeId: string,
  perInvoiceCapSats: bigint,
  lifetimeCapSats: bigint,
): PayInstantGrant {
  const previous = getPayInstantGrant(storeId);
  const now = new Date().toISOString();
  const grant: PayInstantGrant = {
    storeId,
    perInvoiceCapSats: perInvoiceCapSats.toString(),
    lifetimeCapSats: lifetimeCapSats.toString(),
    grantedBy: "operator",
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  };
  state.grants = [...state.grants.filter((candidate) => candidate.storeId !== storeId), grant];
  state.audit = [...state.audit, {
    id: randomUUID(),
    storeId,
    actor: "operator" as const,
    at: now,
    previous: capsOf(previous),
    next: capsOf(grant),
  }].slice(-AUDIT_KEEP);
  persist();
  return { ...grant };
}

/** Remove a store grant (back to shared defaults), audited. False if none. */
export function revokePayInstantGrant(storeId: string): boolean {
  const previous = getPayInstantGrant(storeId);
  if (!previous) return false;
  state.grants = state.grants.filter((candidate) => candidate.storeId !== storeId);
  state.audit = [...state.audit, {
    id: randomUUID(),
    storeId,
    actor: "operator" as const,
    at: new Date().toISOString(),
    previous: capsOf(previous),
    next: null,
  }].slice(-AUDIT_KEEP);
  persist();
  return true;
}

loadPayInstantGrants();
