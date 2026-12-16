import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ensureMerchantVault,
  getMerchantVault,
  getMerchantVaultRuntime,
  isDepositConsumed,
  markDepositConsumed,
} from "./tachi-merchant-vault.ts";
import {
  listOwnerVtxos,
  prepareDepositRegistration,
  scanConfirmedDeposits,
  submitDepositRegistration,
  type DerivedVaultAddress,
  type PreparedDepositRegistration,
} from "./deposit-registration.ts";
import { addExtraCredit } from "./commerce.ts";
import { satsloomDataDir } from "./data-dir.ts";
import { scheduleDurableSync } from "./durable-sync.ts";
import type { TachiAdapter } from "@satsloom/tachi-adapter";

/**
 * Pay-to-vault invoice settlement: a customer pays an invoice by depositing
 * L1 BTC (signet) straight into the merchant's Tachi vault, and this module
 * watches the vault address, registers deposits as VTXOs (TxVaultOpen), and
 * marks the invoice paid once the claimed total covers it.
 *
 * This is the alternative to a cooperative Tachi transfer, which needs 5-of-7
 * quorum cosignatures the SDK does not expose: a deposit is a plain Bitcoin
 * transaction the customer's wallet signs alone, so no cosign is involved at
 * any step. The honest claim is "payment settles into the merchant's Tachi
 * vault" — never a Tachi transfer to a third party, and the cosign problem is
 * not solved by this flow.
 *
 * Invoice lifecycle exceptions (BTCPay-style, should-fix tranche 2):
 * - Partial: a deposit below the invoice amount is claimed and registered,
 *   the payment sits in `partial` with the remaining amount exposed, and the
 *   watcher keeps waiting for a top-up deposit. Partial + top-up settles.
 * - Overpaid: a deposit (or claimed total) above the invoice amount settles
 *   the invoice and records `excessSats` — the excess is merchant-visible,
 *   never silently absorbed or refused.
 * - Late: the watcher outlives the invoice expiry (its own deadline is
 *   longer), so a covering deposit that confirms after expiry still settles,
 *   flagged `late`. The invoice expiry is NOT extended to hide this.
 * - Nothing is silently lost: every claimed deposit is persisted with its
 *   txid/amount/registration before registration is attempted, and deposits
 *   seen but not claimed are recorded as `unmatchedDeposits`.
 *
 * How a deposit is attributed to an invoice, exactly. The vault address is
 * shared by every invoice of the store (there is no fresh address per
 * invoice), so attribution is by claim, not by address:
 * - On its first scan a watcher snapshots the deposits already sitting in
 *   the vault (its baseline). Baseline deposits are only claimable when one
 *   exactly equals the amount still owed (the customer paid before the
 *   intent existed / crash recovery); an old off-amount deposit is recorded
 *   as unmatched, never grabbed as this invoice's partial/overpayment.
 * - A deposit first seen after the baseline is claimable. Claiming is a
 *   synchronous check-and-record against every other payment's claimed
 *   deposits plus the consumed list, so two same-amount invoices racing for
 *   one deposit cannot both take it: the first watcher to claim wins, the
 *   other keeps waiting for its own deposit.
 * - When several new deposits are visible at once the watcher prefers an
 *   exact-covering subset, then the smallest single deposit that covers the
 *   remainder, then every partial (see selectDepositsToClaim). Surplus
 *   deposits stay unclaimed and visible as unmatched.
 * - Deposit identity is the outpoint (`txid:vout`) everywhere — baseline,
 *   claimed registry and the consumed list — because one transaction can
 *   pay the shared vault in several outputs (two invoices, or a partial
 *   plus its top-up as two outputs). Legacy bare-txid entries (baseline
 *   or consumed, written before vout keying) wildcard the whole txid:
 *   they cannot say which output they meant, so they fail closed.
 * - Every registered deposit is recorded as a spendable extra credit
 *   (store-scoped, deduped by VTXO id) the moment it registers, not only
 *   the largest at settlement: a partial plus top-up settles into two
 *   VTXOs and both must fund refund/payout selection, and a partial that
 *   never settles is still the merchant's spendable balance. The largest
 *   deposit is additionally the invoice's recorded credit at settlement;
 *   selection dedupes by VTXO id so it is never counted twice.
 *
 * Registration is per claimed deposit, for that deposit's amount:
 * - `registerDeposit` returns an already-registered VTXO (empty broadcast
 *   hash) when one exists for the amount. That early return is load-bearing
 *   for crash recovery but cannot tell a fresh registration from an older
 *   payment's VTXO, so the runner snapshots unspent VTXO ids for the amount
 *   before registering: an empty-hash result whose VTXO was already there
 *   belongs to an earlier payment and blocks this deposit's registration
 *   (`registration-blocked` exception, payment failed loudly, deposit claim
 *   kept) instead of misattributing it; retry after the older VTXO is spent
 *   registers it. An empty-hash result whose VTXO is new is crash recovery
 *   and is accepted. A non-empty hash is always a fresh registration.
 * - Same-amount limitation, stated plainly: two deposits of the same amount
 *   cannot both be *registered* through one merchant vault while the first
 *   VTXO is unspent, because `registerDeposit` is keyed by amount and the
 *   VTXO record carries no deposit txid. The second deposit is still
 *   claimed to the correct invoice and flagged — never credited to the
 *   wrong invoice, never dropped — and settles on retry once the first
 *   VTXO moves.
 * - The invoice settles only when claimed deposits cover the amount AND
 *   every claimed deposit is registered, so "Paid" always means spendable
 *   VTXOs exist for the full received total.
 *
 * Persistence mirrors the fund jobs: every payment is written to a mode-600
 * file under `apps/api/.data/tachi-payments/<paymentId>.json` the moment it is
 * created, and re-written after every transition, so a restart resumes an
 * unfinished payment (including a partial awaiting its top-up). Payment
 * records hold no mnemonic — the merchant vault file holds that. Callbacks
 * cannot be persisted, so restores re-attach the server's handlers.
 *
 * Merchant-held keys compose with all of the above (should-fix tranche 2,
 * item 4): the deposit address is derived from the public key and the live
 * quorum, the watcher scans it without any key and claims deposits exactly
 * as on the demo vault, and each claimed deposit pauses the payment at
 * `awaiting-merchant-signature` until the merchant signs that deposit's
 * TxDeposit registration in their browser with their SatsLoom vault words
 * (see deposit-registration.ts). Partial top-ups therefore need one
 * signature per claimed deposit, and the invoice is not Paid until the
 * covering deposits are all registered. A key registered from a wallet
 * app has no vault words and cannot sign; it stays instant-receive-only,
 * and no seed phrase is ever asked for.
 *
 * Failures are recorded verbatim and the payment stops — nothing is ever
 * faked, and a failed stage is never retried into looking like a success. A
 * failed payment can be retried explicitly (POST …/retry), which resumes
 * registration/watching with its claims and baseline intact, so a deposit
 * that arrived while it was failed is still claimable (and settles late).
 */

export const TACHI_PAY_VAULT_POLL_MS_ENV = "SATSLOOM_TACHI_PAY_VAULT_POLL_MS";
export const TACHI_PAY_VAULT_DEADLINE_MS_ENV = "SATSLOOM_TACHI_PAY_VAULT_DEADLINE_MS";
/** How long the watcher waits for deposits before giving up. Deliberately
 *  longer than the 15-minute invoice expiry so late payments are caught. */
export const DEFAULT_PAY_VAULT_DEADLINE_MS = 90 * 60_000;
/** Poll interval while waiting for deposits to confirm. */
export const DEFAULT_PAY_VAULT_POLL_MS = 60_000;

export function tachiPayVaultPollMs(): number {
  const raw = Number(process.env[TACHI_PAY_VAULT_POLL_MS_ENV]);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PAY_VAULT_POLL_MS;
}

export function tachiPayVaultDeadlineMs(): number {
  const raw = Number(process.env[TACHI_PAY_VAULT_DEADLINE_MS_ENV]);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PAY_VAULT_DEADLINE_MS;
}

export type TachiPayVaultStage = "awaiting-payment" | "deposit-found" | "awaiting-merchant-signature" | "registering" | "paid";

export type TachiPayVaultTxRecord = {
  txid: string;
  vout?: number;
  /** Tachi explorer link (https://signet.tachibtcscan.com/tx/<hash>). */
  explorerUrl: string;
  /** Bitcoin-layer explorer link, for L1 transactions (the deposit). */
  bitcoinExplorerUrl?: string;
  amountSats?: string;
};

export type TachiPayVaultRegistration = {
  broadcastHash: string;
  explorerUrl: string;
  vtxoId: string;
  feeSats: string;
};

/** One deposit claimed to this invoice. Persisted before registration. */
export type TachiPayVaultClaimedDeposit = TachiPayVaultTxRecord & {
  amountSats: string;
  claimedAt: string;
  registration: TachiPayVaultRegistration | null;
  /** Set when registration is blocked by an older same-amount VTXO. */
  registrationError?: string;
  /** Merchant custody: VTXO ids for this amount seen before the pause. */
  priorVtxoIds?: string[];
};

export type TachiPayVaultException = "partial" | "overpaid" | "late" | "registration-blocked";

export type TachiPayVaultPayment = {
  id: string;
  invoiceId: string;
  merchantId: string;
  /** Store that owns the invoice (and the demo vault). Absent: legacy. */
  storeId?: string;
  amountSats: string;
  vaultAddress: string;
  /** partial = some sats claimed, still watching for the remainder. */
  status: "watching" | "partial" | "paid" | "failed" | "cancelled";
  stage: TachiPayVaultStage;
  network: string;
  explorerUrl: string;
  /** Original invoice expiry (never extended). Covering after it = late. */
  invoiceExpiresAt?: string;
  /** First claimed deposit (compat view of deposits[0]). */
  deposit: TachiPayVaultTxRecord | null;
  /** Every deposit claimed to this invoice, in claim order. */
  deposits: TachiPayVaultClaimedDeposit[];
  /** First deposit's output index (compat; per-deposit vout is authoritative). */
  depositVout?: number;
  /** "server" = demo vault signs registration here; "merchant" = merchant signs in the browser. */
  custody?: "server" | "merchant";
  /** Merchant-held key that must sign registrations. Absent on the demo vault. */
  merchantXOnlyKey?: string;
  /** Quorum the deposit address was derived with, so it stays reconstructable. */
  derivation?: DerivedVaultAddress;
  /**
   * Confirmed deposits seen in the vault but not claimed to this invoice
   * (pre-existing off-amount, or surplus beyond what this invoice needed).
   * Recorded so they are merchant-visible, never silently lost.
   */
  unmatchedDeposits?: TachiPayVaultTxRecord[];
  /** Last registration (compat view). Per-deposit registrations are authoritative. */
  registration: TachiPayVaultRegistration | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

/** Derived lifecycle summary, computed the same way everywhere it is shown. */
export type TachiPayVaultSummary = {
  amountReceivedSats: string;
  amountRemainingSats: string;
  excessSats: string;
  exceptions: TachiPayVaultException[];
  late: boolean;
};

export function tachiPayVaultSummary(
  payment: Pick<TachiPayVaultPayment, "amountSats" | "deposits" | "invoiceExpiresAt" | "status" | "updatedAt">,
  now = Date.now(),
): TachiPayVaultSummary {
  const amount = BigInt(payment.amountSats);
  const received = (payment.deposits ?? []).reduce((sum, deposit) => sum + BigInt(deposit.amountSats), 0n);
  const remaining = received >= amount ? 0n : amount - received;
  const excess = received > amount ? received - amount : 0n;
  const expiry = payment.invoiceExpiresAt ? Date.parse(payment.invoiceExpiresAt) : NaN;
  // Late is asserted once the covering total is in after expiry. While
  // still partial past expiry the invoice is Invalid/partial, not "late".
  const late = received >= amount && Number.isFinite(expiry) && expiry <= now;
  const exceptions: TachiPayVaultException[] = [];
  if (received > 0n && received < amount) exceptions.push("partial");
  if (excess > 0n) exceptions.push("overpaid");
  if (late) exceptions.push("late");
  if ((payment.deposits ?? []).some((deposit) => deposit.registrationError && !deposit.registration)) {
    exceptions.push("registration-blocked");
  }
  return {
    amountReceivedSats: received.toString(),
    amountRemainingSats: remaining.toString(),
    excessSats: excess.toString(),
    exceptions,
    late,
  };
}

export type PublicTachiPayVaultPayment = TachiPayVaultPayment & TachiPayVaultSummary;

/** Everything the API returns for a payment, summary included. */
export function publicTachiPayVaultPayment(payment: TachiPayVaultPayment): PublicTachiPayVaultPayment {
  return { ...payment, deposits: payment.deposits ?? [], ...tachiPayVaultSummary(payment) };
}

/** Called by the server when a payment settles: confirm the invoice, record the settlement. */
export type TachiPayVaultSettledHandler = (payment: PublicTachiPayVaultPayment) => Promise<void> | void;
/** Called after every claim/registration/exception change so the invoice
 *  record (amount received, merchant status, events) stays current. */
export type TachiPayVaultUpdateHandler = (payment: PublicTachiPayVaultPayment) => Promise<void> | void;

export type TachiPayVaultHandlers = {
  onSettled: TachiPayVaultSettledHandler | null;
  onUpdate?: TachiPayVaultUpdateHandler | null;
};

function normalizeHandlers(
  handlers: TachiPayVaultSettledHandler | TachiPayVaultHandlers | null | undefined,
): TachiPayVaultHandlers {
  if (!handlers) return { onSettled: null, onUpdate: null };
  if (typeof handlers === "function") return { onSettled: handlers, onUpdate: null };
  return { onSettled: handlers.onSettled ?? null, onUpdate: handlers.onUpdate ?? null };
}

type PaymentEntry = {
  payment: TachiPayVaultPayment;
  /** Unspent VTXO ids per amount seen before registering (attribution check). */
  priorVtxoIdsByAmount: Record<string, string[]> | null;
  /**
   * Deposit outpoint keys (`txid:vout`) already in the vault at first
   * scan. Null until scanned. Persisted under the legacy field name;
   * pre-vout entries are bare txids and wildcard their transaction.
   */
  baselineTxids: string[] | null;
  handlers: TachiPayVaultHandlers;
};

const payments = new Map<string, PaymentEntry>();

/** Env override for the payments directory (tests point it at a temp dir). */
export const TACHI_PAY_VAULT_PAYMENTS_DIR_ENV = "SATSLOOM_TACHI_PAY_VAULT_PAYMENTS_DIR";

export function tachiPayVaultPaymentsDir(): string {
  return process.env[TACHI_PAY_VAULT_PAYMENTS_DIR_ENV] ?? resolve(satsloomDataDir(), "tachi-payments");
}

type PersistedPayVaultPayment = {
  version: 1;
  payment: TachiPayVaultPayment;
  priorVtxoIds?: string[] | null;
  priorVtxoIdsByAmount?: Record<string, string[]> | null;
  baselineTxids?: string[] | null;
};

function paymentFilePath(dir: string, id: string): string {
  return join(dir, `${id}.json`);
}

function persistEntry(entry: PaymentEntry, required: boolean): void {
  const record: PersistedPayVaultPayment = {
    version: 1,
    payment: entry.payment,
    priorVtxoIdsByAmount: entry.priorVtxoIdsByAmount,
    baselineTxids: entry.baselineTxids,
  };
  try {
    const dir = tachiPayVaultPaymentsDir();
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o700);
    const tmp = `${paymentFilePath(dir, entry.payment.id)}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    chmodSync(tmp, 0o600);
    renameSync(tmp, paymentFilePath(dir, entry.payment.id));
    scheduleDurableSync();
  } catch (error) {
    if (required) throw error;
    console.error(`[tachi-pay-vault] failed to persist payment ${entry.payment.id}:`, error instanceof Error ? error.message : String(error));
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function touch(payment: TachiPayVaultPayment): void {
  payment.updatedAt = new Date().toISOString();
  const entry = [...payments.values()].find((candidate) => candidate.payment === payment);
  if (entry) persistEntry(entry, false);
}

/** Test hook: drop every in-memory payment without touching the persisted files. */
export function clearTachiPayVaultPayments(): void {
  payments.clear();
}

export function listTachiPayVaultPayments(): PublicTachiPayVaultPayment[] {
  return [...payments.values()].map(({ payment }) => publicTachiPayVaultPayment(payment));
}

export function getTachiPayVaultPayment(id: string): PublicTachiPayVaultPayment | null {
  const entry = payments.get(id);
  return entry ? publicTachiPayVaultPayment(entry.payment) : null;
}

/** True while a watcher is still able to claim deposits for its invoice. */
export function isTachiPayVaultInFlight(payment: Pick<TachiPayVaultPayment, "status">): boolean {
  return payment.status === "watching" || payment.status === "partial";
}

function bitcoinExplorerUrl(txid: string, network: string): string {
  const host = network === "regtest" ? "mempool.space/regtest" : "mempool.space/signet";
  return `https://${host}/tx/${encodeURIComponent(txid)}`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * True while this runner is still the payment's live runner. A simulated (or
 * real) restart drops the in-memory map and restores a fresh entry; the old
 * runner must then stop quietly instead of racing the resumed one. A
 * cancelled payment (invoice settled on another rail) also stops its runner.
 */
function isCurrent(entry: PaymentEntry): boolean {
  return payments.get(entry.payment.id) === entry && entry.payment.status !== "cancelled";
}

/**
 * Outpoint key for a deposit. A missing vout (legacy records, stub
 * scanners) keys as `txid:*`: the output is unknown, so it wildcards
 * every output of that txid rather than guessing one.
 */
function depositKey(txid: string, vout?: number): string {
  return vout == null ? `${txid.toLowerCase()}:*` : `${txid.toLowerCase()}:${vout}`;
}

/** True when a key set (claimed/baseline) covers this deposit output. */
function keySetCovers(keys: Set<string>, txid: string, vout?: number): boolean {
  if (keys.has(depositKey(txid, vout))) return true;
  if (keys.has(`${txid.toLowerCase()}:*`)) return true;
  // Legacy baseline entries are bare txids: wildcard, as above.
  return keys.has(txid.toLowerCase());
}

/** Outpoints claimed by any payment (including this one) — the claim registry. */
function claimedDepositKeys(): Set<string> {
  const claimed = new Set<string>();
  for (const { payment } of payments.values()) {
    for (const deposit of payment.deposits ?? []) claimed.add(depositKey(deposit.txid, deposit.vout));
  }
  return claimed;
}

/**
 * Records every registered deposit of a payment as a spendable extra
 * credit, store-scoped and deduped by VTXO id (addExtraCredit is
 * idempotent). Called at registration, at settlement, and on restore,
 * so deposits registered before this recording existed are backfilled
 * instead of staying orphaned from refund/payout selection. A deposit
 * with no vout has no known funding outpoint and cannot be spent as a
 * credit; the real scanner always returns the vout.
 */
export function recordRegisteredDepositCredits(
  payment: Pick<TachiPayVaultPayment, "storeId" | "deposits">,
): void {
  for (const deposit of payment.deposits ?? []) {
    if (!deposit.registration || deposit.vout == null) continue;
    addExtraCredit({
      storeId: payment.storeId,
      vtxoId: deposit.registration.vtxoId,
      fundingTxid: deposit.txid,
      fundingVout: deposit.vout,
      amountSats: deposit.amountSats,
    });
  }
}

export type VaultDepositCandidate = { txid: string; vout?: number; amountSats: bigint };

/**
 * Which of the newly visible deposits to claim for the amount still owed.
 * Preference order keeps surplus money unclaimed where possible:
 * 1. a subset summing exactly to the remainder (fewest deposits first);
 * 2. the smallest single deposit that covers the remainder (least excess);
 * 3. every deposit, when together they still fall short (partial top-ups).
 * Pure and exported for tests.
 */
export function selectDepositsToClaim<T extends VaultDepositCandidate>(candidates: T[], remainingSats: bigint): T[] {
  if (remainingSats <= 0n || candidates.length === 0) return [];
  const usable = candidates.filter((candidate) => candidate.amountSats > 0n);
  // Exact subset, smallest first. Vault deposit counts are small; cap the
  // search so a vault full of dust cannot make this exponential in practice.
  const pool = usable.slice(0, 20);
  for (let size = 1; size <= pool.length; size += 1) {
    const found = findExactSubset(pool, remainingSats, size, 0, []);
    if (found) return found;
  }
  const covering = usable
    .filter((candidate) => candidate.amountSats >= remainingSats)
    .sort((a, b) => (a.amountSats < b.amountSats ? -1 : a.amountSats > b.amountSats ? 1 : 0));
  if (covering.length > 0) return [covering[0]];
  return usable;
}

function findExactSubset<T extends VaultDepositCandidate>(
  pool: T[],
  target: bigint,
  size: number,
  start: number,
  chosen: T[],
): T[] | null {
  if (chosen.length === size) {
    return chosen.reduce((sum, item) => sum + item.amountSats, 0n) === target ? [...chosen] : null;
  }
  for (let index = start; index < pool.length; index += 1) {
    chosen.push(pool[index]);
    const sum = chosen.reduce((total, item) => total + item.amountSats, 0n);
    const found = sum <= target ? findExactSubset(pool, target, size, index + 1, chosen) : null;
    if (found) return found;
    chosen.pop();
  }
  return null;
}

async function notifyUpdate(entry: PaymentEntry): Promise<void> {
  if (!entry.handlers.onUpdate) return;
  try {
    await entry.handlers.onUpdate(publicTachiPayVaultPayment(entry.payment));
  } catch (error) {
    console.error(`[tachi-pay-vault] payment ${entry.payment.id} update handler failed:`, describeError(error));
  }
}

/**
 * Registers one claimed deposit. Throws with a merchant-readable message on
 * attribution block or daemon failure; the claim itself is already persisted.
 */
async function registerClaimedDeposit(
  entry: PaymentEntry,
  adapter: TachiAdapter,
  vaultId: string,
  deposit: TachiPayVaultClaimedDeposit,
): Promise<void> {
  const { payment } = entry;
  const amount = BigInt(deposit.amountSats);
  // Snapshot the VTXOs already registered for this amount, before this
  // deposit's registration. The attribution check below needs this list.
  // Re-snapshot on every attempt: a retry after the blocking VTXO was spent
  // must see the vault as it is now.
  const unspent = await adapter.listUnspentVtxos(vaultId);
  entry.priorVtxoIdsByAmount = {
    ...(entry.priorVtxoIdsByAmount ?? {}),
    [deposit.amountSats]: unspent.filter((vtxo) => vtxo.amountSats === amount).map((vtxo) => vtxo.id),
  };
  persistEntry(entry, false);
  payment.stage = "registering";
  touch(payment);

  const registered = await adapter.registerDeposit(vaultId, amount);
  if (!registered.broadcastHash) {
    const prior = entry.priorVtxoIdsByAmount[deposit.amountSats] ?? [];
    // A VTXO this same payment already registered for an earlier deposit of
    // the same amount is also "already there": the new deposit has no VTXO
    // of its own yet, so it is blocked exactly like the older-payment case.
    if (prior.includes(registered.vtxoId)) {
      deposit.registrationError =
        `A VTXO for ${deposit.amountSats} sats is already registered in the merchant vault (${registered.vtxoId}); ` +
        `deposit ${deposit.txid} is claimed to this invoice and recorded, but cannot be registered until that VTXO is spent. ` +
        `Retry this payment after spending it — the sats are in the vault and are not lost.`;
      touch(payment);
      throw new Error(deposit.registrationError);
    }
  }
  deposit.registration = {
    broadcastHash: registered.broadcastHash,
    explorerUrl: adapter.getExplorerUrl(registered.broadcastHash),
    vtxoId: registered.vtxoId,
    feeSats: registered.feeSats.toString(),
  };
  delete deposit.registrationError;
  payment.registration = deposit.registration;
  // The deposit is settled into a VTXO: mark it consumed before anything
  // else, so a restart from here cannot credit the same deposit twice.
  markDepositConsumed(deposit.txid, payment.storeId, deposit.vout);
  // And record it as spendable now, not at settlement: every registered
  // deposit funds refund/payout selection, settled invoice or not.
  recordRegisteredDepositCredits(payment);
  touch(payment);
}

/** Marks a fully-covered, fully-registered payment paid and notifies. */
async function settleCoveredPayment(entry: PaymentEntry): Promise<void> {
  const { payment } = entry;
  payment.stage = "paid";
  payment.status = "paid";
  payment.error = null;
  touch(payment);
  // The money moved; the server now confirms the invoice and records
  // the settlement (with excess/late). If that bookkeeping throws, the
  // payment stays paid (the VTXOs are real) and the error is recorded.
  if (isCurrent(entry) && entry.handlers.onSettled) {
    try {
      await entry.handlers.onSettled(publicTachiPayVaultPayment(payment));
    } catch (error) {
      payment.error = `Invoice bookkeeping failed after settlement: ${describeError(error)}`;
      touch(payment);
      console.error(`[tachi-pay-vault] payment ${payment.id} settled on-chain but the invoice was not confirmed:`, describeError(error));
    }
  }
}

function isCoveredAndRegistered(payment: TachiPayVaultPayment): boolean {
  return payment.deposits.length > 0
    && payment.deposits.every((deposit) => deposit.registration)
    && BigInt(tachiPayVaultSummary(payment).amountRemainingSats) === 0n;
}

/**
 * Merchant custody: pause on the first unregistered claimed deposit.
 * Snapshots the owner's VTXOs for that deposit's amount first, so a
 * registration that already existed before this deposit can never be
 * credited to it. Status stays "watching" (in-flight) while paused;
 * the summary still flags partial/overpaid/late.
 */
async function pauseForMerchantSignature(
  entry: PaymentEntry,
  deposit: TachiPayVaultClaimedDeposit,
): Promise<void> {
  const { payment } = entry;
  if (!deposit.priorVtxoIds) {
    const unspent = await listOwnerVtxos(payment.merchantXOnlyKey!);
    const ownRegistered = new Set(
      payment.deposits.flatMap((item) => item.registration ? [item.registration.vtxoId] : []),
    );
    deposit.priorVtxoIds = unspent
      .filter((vtxo) => vtxo.amountSats === BigInt(deposit.amountSats) && !ownRegistered.has(vtxo.id))
      .map((vtxo) => vtxo.id);
  }
  payment.stage = "awaiting-merchant-signature";
  payment.status = "watching";
  payment.error = null;
  touch(payment);
  await notifyUpdate(entry);
}

/**
 * Runs the payment to paid (or failed). Callers must not await this: it blocks
 * for however long signet takes to confirm deposits. Errors are recorded
 * on the payment verbatim, never thrown to the caller.
 */
async function runTachiPayVaultPayment(entry: PaymentEntry): Promise<void> {
  const { payment } = entry;
  try {
    const merchantSigned = payment.custody === "merchant";
    if (payment.stage === "awaiting-merchant-signature"
      && payment.deposits.some((deposit) => !deposit.registration)) return; // paused for the merchant's signature
    const runtime = merchantSigned ? null : getMerchantVaultRuntime(payment.storeId);
    if (!merchantSigned && !runtime) throw new Error("No merchant vault exists; create one first (POST /api/tachi/merchant-vault)");
    const adapter = runtime?.adapter;
    const vaultId = runtime?.vaultId;
    const explorerUrl = (txid: string) => adapter ? adapter.getExplorerUrl(txid) : `https://signet.tachibtcscan.com/tx/${txid}`;
    const deadline = Date.now() + tachiPayVaultDeadlineMs();

    for (;;) {
      if (!isCurrent(entry)) return;

      // Register anything claimed but unregistered first (fresh claims,
      // retry, restart resume) — settlement needs every claim registered.
      for (const deposit of payment.deposits) {
        if (deposit.registration) continue;
        if (!isCurrent(entry)) return;
        if (merchantSigned) {
          await pauseForMerchantSignature(entry, deposit);
          return;
        }
        await registerClaimedDeposit(entry, adapter!, vaultId!, deposit);
        await notifyUpdate(entry);
      }

      const summary = tachiPayVaultSummary(payment);
      if (isCoveredAndRegistered(payment)) {
        await settleCoveredPayment(entry);
        return;
      }

      payment.status = payment.deposits.length > 0 ? "partial" : "watching";
      payment.stage = payment.deposits.length > 0 ? "deposit-found" : "awaiting-payment";
      touch(payment);

      if (Date.now() >= deadline) {
        const deadlineMs = tachiPayVaultDeadlineMs();
        const deadlineText = deadlineMs >= 60_000 ? `${Math.round(deadlineMs / 60_000)} minutes` : `${Math.round(deadlineMs / 1000)} seconds`;
        if (payment.deposits.length > 0) {
          throw new Error(
            `Partial payment recorded: ${summary.amountReceivedSats} of ${payment.amountSats} sats received ` +
              `(${summary.amountRemainingSats} sats still owed) and no top-up reached the merchant vault within ${deadlineText}. ` +
              `The received sats are claimed to this invoice and registered in the vault — retry this payment to keep watching for the remainder, or refund the customer.`,
          );
        }
        if ((payment.unmatchedDeposits?.length ?? 0) > 0) {
          const seen = payment.unmatchedDeposits!.map((deposit) => deposit.amountSats).join(", ");
          throw new Error(
            `No ${payment.amountSats}-sat deposit reached the merchant vault within ${deadlineText}. ` +
              `Deposits already in the vault (${seen} sats) were recorded as unmatched and not claimed for this invoice. ` +
              `Retry this payment after the customer pays, or issue a new invoice.`,
          );
        }
        throw new Error(
          `No ${payment.amountSats}-sat deposit reached the merchant vault within ${deadlineText} ` +
            `(vault ${payment.vaultAddress}). Signet blocks average ~10 minutes; pay ${payment.amountSats} sats to the vault address and retry.`,
        );
      }

      // The daemon's scantxoutset cannot see the mempool, so a deposit is
      // invisible until a block confirms it. Poll the vault address (daemon
      // RPC only — no mempool.space dependency).
      const deposits = merchantSigned
        ? await scanConfirmedDeposits(payment.vaultAddress)
        : await adapter!.listConfirmedVaultDeposits(vaultId!);
      if (!isCurrent(entry)) return;
      if (entry.baselineTxids === null) {
        entry.baselineTxids = deposits.map((deposit) => depositKey(deposit.txid, deposit.vout));
        persistEntry(entry, false);
      }
      const baseline = new Set(entry.baselineTxids);
      const claimed = claimedDepositKeys();
      const remaining = BigInt(summary.amountRemainingSats);
      const candidates = deposits.filter((deposit) => {
        if (keySetCovers(claimed, deposit.txid, deposit.vout)) return false;
        if (isDepositConsumed(deposit.txid, payment.storeId, deposit.vout)) return false;
        // Pre-existing deposits: only an exact cover of what is still owed
        // is attributable (paid-before-intent / recovery). Off-amount money
        // that was already in the vault belongs to something else.
        if (keySetCovers(baseline, deposit.txid, deposit.vout)) return deposit.amountSats === remaining;
        return true;
      });
      const toClaim = selectDepositsToClaim(candidates, remaining);

      // Record everything visible but not claimed, so no deposit in the
      // vault is silently invisible to the merchant.
      const claimedNow = new Set(toClaim.map((deposit) => depositKey(deposit.txid, deposit.vout)));
      const unmatched = deposits
        .filter((deposit) => {
          return !keySetCovers(claimed, deposit.txid, deposit.vout)
            && !keySetCovers(claimedNow, deposit.txid, deposit.vout)
            && !isDepositConsumed(deposit.txid, payment.storeId, deposit.vout);
        })
        .map((deposit) => ({
          txid: deposit.txid,
          vout: deposit.vout,
          explorerUrl: explorerUrl(deposit.txid),
          bitcoinExplorerUrl: bitcoinExplorerUrl(deposit.txid, payment.network),
          amountSats: deposit.amountSats.toString(),
        }));
      if (JSON.stringify(unmatched) !== JSON.stringify(payment.unmatchedDeposits ?? [])) {
        payment.unmatchedDeposits = unmatched;
        touch(payment);
      }

      if (toClaim.length === 0) {
        await sleep(tachiPayVaultPollMs());
        continue;
      }

      // Claim synchronously, before any await: this is the check-and-record
      // that stops a second watcher (same amount or not) taking the same
      // deposit output, while a second output of the same txid stays
      // claimable. Persist before registering so a crash cannot lose the claim.
      const stillClaimed = claimedDepositKeys();
      let claimedAny = false;
      for (const deposit of toClaim) {
        if (keySetCovers(stillClaimed, deposit.txid, deposit.vout)) continue;
        if (isDepositConsumed(deposit.txid, payment.storeId, deposit.vout)) continue;
        const record: TachiPayVaultClaimedDeposit = {
          txid: deposit.txid,
          vout: deposit.vout,
          // The deposit is an L1 Bitcoin transaction: the Tachi explorer
          // does not index L1 txs, so its link renders an empty page. The
          // mempool.space link is the verifiable one; both are recorded.
          explorerUrl: explorerUrl(deposit.txid),
          bitcoinExplorerUrl: bitcoinExplorerUrl(deposit.txid, payment.network),
          amountSats: deposit.amountSats.toString(),
          claimedAt: new Date().toISOString(),
          registration: null,
        };
        payment.deposits.push(record);
        stillClaimed.add(depositKey(deposit.txid, deposit.vout));
        claimedAny = true;
      }
      if (!claimedAny) {
        await sleep(tachiPayVaultPollMs());
        continue;
      }
      payment.deposit = payment.deposits[0] ?? null;
      payment.depositVout = payment.deposits[0]?.vout;
      const afterClaim = tachiPayVaultSummary(payment);
      payment.status = BigInt(afterClaim.amountRemainingSats) > 0n ? "partial" : "watching";
      payment.stage = "deposit-found";
      touch(payment);
      await notifyUpdate(entry);
      // Loop: register the new claims, then settle or keep watching.
    }
  } catch (error) {
    if (!isCurrent(entry)) return;
    // A daemon/registration failure is recorded verbatim; the payment stops
    // here so a caller can see exactly what failed instead of a faked
    // success. Claims and baseline stay on the record, so a retry resumes
    // without re-claiming or losing a partial.
    payment.status = "failed";
    payment.error = describeError(error);
    touch(payment);
    await notifyUpdate(entry);
  }
}

/**
 * Starts a pay-vault payment for an invoice and returns it immediately; the
 * watcher proceeds in the background. The merchant vault must already exist.
 * `invoiceExpiresAt` is the invoice's original expiry: covering after it
 * settles as a late payment instead of being refused or hidden.
 */
export function startTachiPayVaultPayment(
  invoiceId: string,
  amountSats: bigint,
  handlers: TachiPayVaultSettledHandler | TachiPayVaultHandlers | null,
  storeId?: string,
  options?: string | { derived?: DerivedVaultAddress; invoiceExpiresAt?: string },
): PublicTachiPayVaultPayment {
  const invoiceExpiresAt = typeof options === "string" ? options : options?.invoiceExpiresAt;
  const derived = typeof options === "string" ? undefined : options?.derived;
  // In-flight guard: the invoice stays pending while the watcher waits, so
  // without this a second start would run a second watcher for the same
  // invoice and could settle it twice. The check and the payments.set below
  // are in the same synchronous run, so concurrent callers cannot both pass.
  const inFlight = [...payments.values()].find(
    (entry) => entry.payment.invoiceId === invoiceId && isTachiPayVaultInFlight(entry.payment),
  );
  if (inFlight) {
    throw new Error(
      `A pay-to-vault payment for invoice ${invoiceId} is already in flight (payment ${inFlight.payment.id}); ` +
        "wait for it to settle or fail before starting another",
    );
  }
  const vault = getMerchantVault(storeId);
  if (!vault) throw new Error("No merchant vault exists; create one first (POST /api/tachi/merchant-vault)");
  // Merchant-held key: the caller derived the deposit address from the
  // public key + live quorum (async, so it happens before this sync
  // start). The merchant signs each registration later in the console.
  const merchantSigned = vault.custody === "merchant";
  if (merchantSigned && (!derived?.vaultAddress || !vault.xOnlyKey)) {
    throw new Error("The deposit address for your key could not be derived; on-chain pay is unavailable right now. Instant pay still works.");
  }
  if (!merchantSigned && !vault.vaultAddress) throw new Error("No merchant vault exists; create one first (POST /api/tachi/merchant-vault)");
  const now = new Date().toISOString();
  const payment: TachiPayVaultPayment = {
    id: randomUUID(),
    invoiceId,
    merchantId: vault.merchantId,
    storeId: vault.storeId,
    amountSats: amountSats.toString(),
    vaultAddress: merchantSigned ? derived!.vaultAddress : vault.vaultAddress!,
    custody: merchantSigned ? "merchant" : "server",
    ...(merchantSigned ? { merchantXOnlyKey: vault.xOnlyKey, derivation: derived } : {}),
    status: "watching",
    stage: "awaiting-payment",
    network: vault.network,
    explorerUrl: "https://signet.tachibtcscan.com",
    invoiceExpiresAt,
    deposit: null,
    deposits: [],
    registration: null,
    error: null,
    createdAt: now,
    updatedAt: now,
  };
  const entry: PaymentEntry = {
    payment,
    priorVtxoIdsByAmount: null,
    baselineTxids: null,
    handlers: normalizeHandlers(handlers),
  };
  payments.set(payment.id, entry);
  try {
    // Fail fast if the record cannot be written: a payment that starts
    // without a persisted record is exactly the unrecoverable run this file
    // prevents.
    persistEntry(entry, true);
  } catch (error) {
    payments.delete(payment.id);
    throw error;
  }
  void runTachiPayVaultPayment(entry);
  return publicTachiPayVaultPayment(payment);
}

/**
 * Retries a failed payment, resuming with its claims and baseline intact.
 * Only valid from `failed`; anything else is a caller error, not a retry.
 */
export function retryTachiPayVaultPayment(
  id: string,
  handlers: TachiPayVaultSettledHandler | TachiPayVaultHandlers | null,
): PublicTachiPayVaultPayment | null {
  const entry = payments.get(id);
  if (!entry) return null;
  if (entry.payment.status !== "failed") {
    throw new Error(`Payment ${id} is ${entry.payment.status} (stage ${entry.payment.stage}); only a failed payment can be retried`);
  }
  // Same in-flight guard as start: a newer payment for this invoice may
  // already be watching (started after this one failed); retrying this one
  // alongside it could settle the invoice twice.
  const inFlight = [...payments.values()].find(
    (candidate) =>
      candidate.payment.id !== id &&
      candidate.payment.invoiceId === entry.payment.invoiceId &&
      isTachiPayVaultInFlight(candidate.payment),
  );
  if (inFlight) {
    throw new Error(
      `A pay-to-vault payment for invoice ${entry.payment.invoiceId} is already in flight (payment ${inFlight.payment.id}); ` +
        "wait for it to settle or fail before retrying this one",
    );
  }
  entry.payment.error = null;
  const normalized = normalizeHandlers(handlers);
  if (normalized.onSettled || normalized.onUpdate) entry.handlers = normalized;
  if (entry.payment.custody === "merchant"
    && entry.payment.deposits.some((deposit) => !deposit.registration)) {
    // A claimed deposit is still unregistered: back to waiting for the
    // merchant's signature on it.
    entry.payment.stage = "awaiting-merchant-signature";
    entry.payment.status = "watching";
    touch(entry.payment);
    return publicTachiPayVaultPayment(entry.payment);
  }
  entry.payment.status = entry.payment.deposits.length > 0 ? "partial" : "watching";
  touch(entry.payment);
  void runTachiPayVaultPayment(entry);
  return publicTachiPayVaultPayment(entry.payment);
}

/**
 * Stops a watcher whose invoice settled on another rail (e.g. the customer
 * paid the remaining amount instantly after a partial deposit). Claimed
 * deposits stay recorded and registered; the watcher simply stops claiming
 * new ones, so a stray top-up cannot double-settle the invoice.
 */
export function cancelTachiPayVaultPaymentsForInvoice(invoiceId: string, reason: string): number {
  let cancelled = 0;
  for (const entry of payments.values()) {
    if (entry.payment.invoiceId !== invoiceId || !isTachiPayVaultInFlight(entry.payment)) continue;
    entry.payment.status = "cancelled";
    entry.payment.error = reason;
    touch(entry.payment);
    cancelled += 1;
  }
  return cancelled;
}

/** Normalizes a persisted payment from before claimed-deposit records existed. */
function normalizeRestoredPayment(payment: TachiPayVaultPayment): TachiPayVaultPayment {
  if (!Array.isArray(payment.deposits)) {
    payment.deposits = payment.deposit?.amountSats
      ? [{
          ...payment.deposit,
          amountSats: payment.deposit.amountSats,
          claimedAt: payment.updatedAt ?? payment.createdAt,
          registration: payment.registration ?? null,
        }]
      : [];
  }
  if (!payment.deposit && payment.deposits.length > 0) payment.deposit = payment.deposits[0];
  if (payment.depositVout === undefined) payment.depositVout = payment.deposits[0]?.vout;
  return payment;
}

/**
 * Restores unfinished payments from their persisted files after a restart,
 * and resumes any that were mid-run (watching or partial). The server's
 * handlers are re-attached, so a resumed payment can still confirm its
 * invoice. Returns the restored public payments.
 */
export function restoreTachiPayVaultPayments(
  handlers: TachiPayVaultSettledHandler | TachiPayVaultHandlers | null,
): PublicTachiPayVaultPayment[] {
  const dir = tachiPayVaultPaymentsDir();
  if (!existsSync(dir)) return [];
  const restored: PublicTachiPayVaultPayment[] = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".json")).sort()) {
    let record: PersistedPayVaultPayment;
    try {
      record = JSON.parse(readFileSync(join(dir, file), "utf8")) as PersistedPayVaultPayment;
    } catch (error) {
      console.error(`[tachi-pay-vault] skipping unreadable payment file ${file}:`, error instanceof Error ? error.message : String(error));
      continue;
    }
    if (!record?.payment?.id || payments.has(record.payment.id)) continue;
    const payment = normalizeRestoredPayment(record.payment);
    // Pre-lifecycle merchant records kept one prior-VTXO snapshot on the
    // entry; it belongs to the first (only) claimed deposit.
    const firstUnregistered = payment.deposits.find((deposit) => !deposit.registration);
    if (firstUnregistered && !firstUnregistered.priorVtxoIds && record.priorVtxoIds) {
      firstUnregistered.priorVtxoIds = record.priorVtxoIds;
    }
    const entry: PaymentEntry = {
      payment,
      priorVtxoIdsByAmount: record.priorVtxoIdsByAmount ?? null,
      baselineTxids: record.baselineTxids ?? null,
      handlers: normalizeHandlers(handlers),
    };
    payments.set(payment.id, entry);
    // Backfill spendable credits for deposits registered before every
    // deposit was recorded (multi-deposit settlements orphaned all but
    // the largest). Deduped by VTXO id; spent VTXOs stay filtered out
    // of selection, so re-recording one is harmless.
    recordRegisteredDepositCredits(payment);
    restored.push(publicTachiPayVaultPayment(payment));
    if (!isTachiPayVaultInFlight(payment)) continue;
    if (payment.stage === "awaiting-merchant-signature") continue; // paused for the merchant's signature
    void runTachiPayVaultPayment(entry);
  }
  return restored;
}

/** Payments paused for a merchant signature, for one store's console. */
export function listAwaitingMerchantSignature(storeId?: string): PublicTachiPayVaultPayment[] {
  return [...payments.values()]
    .filter(({ payment }) => payment.stage === "awaiting-merchant-signature" && isTachiPayVaultInFlight(payment))
    .filter(({ payment }) => storeId === undefined || (payment.storeId ?? "legacy") === storeId)
    .map(({ payment }) => publicTachiPayVaultPayment(payment));
}

function awaitingEntry(id: string, storeId?: string): { entry: PaymentEntry; deposit: TachiPayVaultClaimedDeposit } {
  const entry = payments.get(id);
  if (!entry || (storeId !== undefined && (entry.payment.storeId ?? "legacy") !== storeId)) {
    throw new Error("Deposit registration not found for this store.");
  }
  const deposit = entry.payment.deposits.find((item) => !item.registration);
  if (entry.payment.stage !== "awaiting-merchant-signature" || !isTachiPayVaultInFlight(entry.payment) || !deposit) {
    throw new Error(
      entry.payment.status === "paid"
        ? "This deposit is already registered and the invoice is paid."
        : `This payment is ${entry.payment.status} (stage ${entry.payment.stage}); it is not waiting for your signature.`,
    );
  }
  return { entry, deposit };
}

function mergeHandlers(
  entry: PaymentEntry,
  handlers: TachiPayVaultSettledHandler | TachiPayVaultHandlers | null,
): void {
  const normalized = normalizeHandlers(handlers);
  if (normalized.onSettled) entry.handlers = { ...entry.handlers, onSettled: normalized.onSettled };
  if (normalized.onUpdate) entry.handlers = { ...entry.handlers, onUpdate: normalized.onUpdate };
}

/**
 * After one merchant-signed deposit registers: settle when the claimed
 * total covers the invoice and every claim is registered; pause again
 * when another claimed deposit still needs a signature; otherwise
 * resume watching for the top-up.
 */
async function afterMerchantRegistration(entry: PaymentEntry): Promise<void> {
  const { payment } = entry;
  payment.registration = payment.deposits.filter((deposit) => deposit.registration).at(-1)?.registration ?? null;
  await notifyUpdate(entry);
  if (isCoveredAndRegistered(payment)) {
    await settleCoveredPayment(entry);
    return;
  }
  const next = payment.deposits.find((deposit) => !deposit.registration);
  if (next) {
    await pauseForMerchantSignature(entry, next);
    return;
  }
  payment.status = payment.deposits.length > 0 ? "partial" : "watching";
  payment.stage = payment.deposits.length > 0 ? "deposit-found" : "awaiting-payment";
  touch(payment);
  void runTachiPayVaultPayment(entry);
}

/**
 * Prepares the unsigned registration for the merchant to sign, for the
 * first unregistered claimed deposit (its amount — a partial top-up is
 * registered for what arrived, not the invoice total). Fresh nonce +
 * fee every time, so a stale preparation never blocks signing. If a
 * VTXO for this amount already appeared after the deposit (the
 * merchant registered outside SatsLoom, or a submit committed but its
 * response was lost), it is reported instead of preparing a second
 * registration that would mint a duplicate.
 */
export async function prepareMerchantRegistration(
  id: string,
  storeId?: string,
): Promise<{ prepared: PreparedDepositRegistration } | { alreadyRegisteredVtxoId: string }> {
  const { entry, deposit } = awaitingEntry(id, storeId);
  const { payment } = entry;
  const unspent = await listOwnerVtxos(payment.merchantXOnlyKey!);
  const ownRegistered = new Set(
    payment.deposits.flatMap((item) => item.registration ? [item.registration.vtxoId] : []),
  );
  const fresh = unspent.find(
    (vtxo) => vtxo.amountSats === BigInt(deposit.amountSats)
      && !(deposit.priorVtxoIds ?? []).includes(vtxo.id)
      && !ownRegistered.has(vtxo.id),
  );
  if (fresh) return { alreadyRegisteredVtxoId: fresh.id };
  const prepared = await prepareDepositRegistration({
    merchantXOnlyKey: payment.merchantXOnlyKey!,
    amountSats: BigInt(deposit.amountSats),
    vaultAddress: payment.vaultAddress,
  });
  return { prepared };
}

/**
 * Broadcasts the merchant-signed registration for the awaiting deposit
 * and advances the payment (settle, next signature, or keep watching
 * for a top-up). The prepared fields must match the payment record —
 * a mismatch fails closed in the submitter's decode check.
 * Attribution: a VTXO that already existed before the deposit is
 * never credited to this payment.
 */
export async function submitMerchantRegistration(
  id: string,
  signedTxHex: string,
  prepared: PreparedDepositRegistration,
  handlers: TachiPayVaultSettledHandler | TachiPayVaultHandlers | null,
  storeId?: string,
): Promise<PublicTachiPayVaultPayment> {
  const { entry, deposit } = awaitingEntry(id, storeId);
  const { payment } = entry;
  if (prepared.merchantXOnlyKey.toLowerCase() !== payment.merchantXOnlyKey?.toLowerCase()
    || prepared.amountSats !== deposit.amountSats
    || prepared.vaultAddress !== payment.vaultAddress) {
    throw new Error("That signed registration does not match this deposit. Prepare it again from the console and sign the fresh one.");
  }
  const maxFeeSats = BigInt(process.env.TACHI_MAX_FEE_SATS ?? "1000");
  if (!/^\d+$/.test(prepared.feeSats) || BigInt(prepared.feeSats) <= 0n || BigInt(prepared.feeSats) > maxFeeSats) {
    throw new Error(`That registration fee is outside the allowed range (max ${maxFeeSats} sats). Prepare it again from the console.`);
  }
  mergeHandlers(entry, handlers);
  payment.stage = "registering";
  touch(payment);
  try {
    const result = await submitDepositRegistration(signedTxHex, prepared);
    if ((deposit.priorVtxoIds ?? []).includes(result.vtxoId)) {
      throw new Error(
        `A VTXO for ${deposit.amountSats} sats was already registered before this deposit (${result.vtxoId}); it cannot be credited to this invoice. Settle the next invoice for a distinct amount, or spend the existing VTXO first.`,
      );
    }
    deposit.registration = {
      broadcastHash: result.broadcastHash,
      explorerUrl: result.explorerUrl,
      vtxoId: result.vtxoId,
      feeSats: result.feeSats,
    };
    delete deposit.registrationError;
    markDepositConsumed(deposit.txid, payment.storeId, deposit.vout);
    recordRegisteredDepositCredits(payment);
    payment.error = null;
    touch(payment);
    await afterMerchantRegistration(entry);
    return publicTachiPayVaultPayment(payment);
  } catch (error) {
    // Back to awaiting signature: the deposit is still real and the
    // merchant can prepare a fresh registration and sign again. A
    // broadcast that committed despite the error is caught by the
    // already-registered check on the next prepare.
    if (!deposit.registration) {
      payment.stage = "awaiting-merchant-signature";
      payment.status = "watching";
      payment.error = describeError(error);
      touch(payment);
    }
    throw error;
  }
}

/**
 * Registers the awaiting deposit from a registration that already
 * exists on the ledger (see prepareMerchantRegistration). No
 * broadcast hash is invented.
 */
export async function settleAlreadyRegistered(
  id: string,
  vtxoId: string,
  handlers: TachiPayVaultSettledHandler | TachiPayVaultHandlers | null,
  storeId?: string,
): Promise<PublicTachiPayVaultPayment> {
  const { entry, deposit } = awaitingEntry(id, storeId);
  const { payment } = entry;
  if ((deposit.priorVtxoIds ?? []).includes(vtxoId)) {
    throw new Error("That VTXO existed before this deposit; it cannot be credited to this invoice.");
  }
  mergeHandlers(entry, handlers);
  deposit.registration = {
    broadcastHash: "",
    explorerUrl: "https://signet.tachibtcscan.com",
    vtxoId,
    feeSats: "0",
  };
  delete deposit.registrationError;
  markDepositConsumed(deposit.txid, payment.storeId, deposit.vout);
  recordRegisteredDepositCredits(payment);
  payment.error = null;
  touch(payment);
  await afterMerchantRegistration(entry);
  return publicTachiPayVaultPayment(payment);
}

// Re-exported so the server can ensure the vault before starting a payment.
export { ensureMerchantVault };
