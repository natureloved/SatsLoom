import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  PAY_VAULT_REQUIRES_DEMO,
  ensureMerchantVault,
  getMerchantVault,
  getMerchantVaultRuntime,
  isDepositConsumed,
  markDepositConsumed,
} from "./tachi-merchant-vault.ts";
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

export type TachiPayVaultStage = "awaiting-payment" | "deposit-found" | "registering" | "paid";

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
  /** Deposit txids already in the vault at first scan. Null until scanned. */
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

/** Txids claimed by any payment (including this one) — the claim registry. */
function claimedTxids(): Set<string> {
  const claimed = new Set<string>();
  for (const { payment } of payments.values()) {
    for (const deposit of payment.deposits ?? []) claimed.add(deposit.txid.toLowerCase());
  }
  return claimed;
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
  markDepositConsumed(deposit.txid, payment.storeId);
  touch(payment);
}

/**
 * Runs the payment to paid (or failed). Callers must not await this: it blocks
 * for however long signet takes to confirm deposits. Errors are recorded
 * on the payment verbatim, never thrown to the caller.
 */
async function runTachiPayVaultPayment(entry: PaymentEntry): Promise<void> {
  const { payment } = entry;
  try {
    const runtime = getMerchantVaultRuntime(payment.storeId);
    if (!runtime) throw new Error("No merchant vault exists; create one first (POST /api/tachi/merchant-vault)");
    const { adapter, vaultId } = runtime;
    const deadline = Date.now() + tachiPayVaultDeadlineMs();

    for (;;) {
      if (!isCurrent(entry)) return;

      // Register anything claimed but unregistered first (fresh claims,
      // retry, restart resume) — settlement needs every claim registered.
      for (const deposit of payment.deposits) {
        if (deposit.registration) continue;
        if (!isCurrent(entry)) return;
        await registerClaimedDeposit(entry, adapter, vaultId, deposit);
        await notifyUpdate(entry);
      }

      const summary = tachiPayVaultSummary(payment);
      if (BigInt(summary.amountRemainingSats) === 0n && payment.deposits.length > 0) {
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
      const deposits = await adapter.listConfirmedVaultDeposits(vaultId);
      if (!isCurrent(entry)) return;
      if (entry.baselineTxids === null) {
        entry.baselineTxids = deposits.map((deposit) => deposit.txid.toLowerCase());
        persistEntry(entry, false);
      }
      const baseline = new Set(entry.baselineTxids);
      const claimed = claimedTxids();
      const remaining = BigInt(summary.amountRemainingSats);
      const candidates = deposits.filter((deposit) => {
        const txid = deposit.txid.toLowerCase();
        if (claimed.has(txid) || isDepositConsumed(deposit.txid, payment.storeId)) return false;
        // Pre-existing deposits: only an exact cover of what is still owed
        // is attributable (paid-before-intent / recovery). Off-amount money
        // that was already in the vault belongs to something else.
        if (baseline.has(txid)) return deposit.amountSats === remaining;
        return true;
      });
      const toClaim = selectDepositsToClaim(candidates, remaining);

      // Record everything visible but not claimed, so no deposit in the
      // vault is silently invisible to the merchant.
      const claimedNow = new Set(toClaim.map((deposit) => deposit.txid.toLowerCase()));
      const unmatched = deposits
        .filter((deposit) => {
          const txid = deposit.txid.toLowerCase();
          return !claimed.has(txid) && !claimedNow.has(txid) && !isDepositConsumed(deposit.txid, payment.storeId);
        })
        .map((deposit) => ({
          txid: deposit.txid,
          vout: deposit.vout,
          explorerUrl: adapter.getExplorerUrl(deposit.txid),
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
      // deposit. Persist before registering so a crash cannot lose the claim.
      const stillClaimed = claimedTxids();
      let claimedAny = false;
      for (const deposit of toClaim) {
        if (stillClaimed.has(deposit.txid.toLowerCase())) continue;
        const record: TachiPayVaultClaimedDeposit = {
          txid: deposit.txid,
          vout: deposit.vout,
          // The deposit is an L1 Bitcoin transaction: the Tachi explorer
          // does not index L1 txs, so its link renders an empty page. The
          // mempool.space link is the verifiable one; both are recorded.
          explorerUrl: adapter.getExplorerUrl(deposit.txid),
          bitcoinExplorerUrl: bitcoinExplorerUrl(deposit.txid, payment.network),
          amountSats: deposit.amountSats.toString(),
          claimedAt: new Date().toISOString(),
          registration: null,
        };
        payment.deposits.push(record);
        stillClaimed.add(deposit.txid.toLowerCase());
        claimedAny = true;
      }
      if (!claimedAny) {
        await sleep(tachiPayVaultPollMs());
        continue;
      }
      payment.deposit = payment.deposits[0] ?? null;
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
  invoiceExpiresAt?: string,
): PublicTachiPayVaultPayment {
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
  if (vault.custody !== "server" || !vault.vaultAddress) throw new Error(PAY_VAULT_REQUIRES_DEMO);
  const now = new Date().toISOString();
  const payment: TachiPayVaultPayment = {
    id: randomUUID(),
    invoiceId,
    merchantId: vault.merchantId,
    storeId: vault.storeId,
    amountSats: amountSats.toString(),
    vaultAddress: vault.vaultAddress,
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
    const entry: PaymentEntry = {
      payment,
      priorVtxoIdsByAmount: record.priorVtxoIdsByAmount ?? null,
      baselineTxids: record.baselineTxids ?? null,
      handlers: normalizeHandlers(handlers),
    };
    payments.set(payment.id, entry);
    restored.push(publicTachiPayVaultPayment(payment));
    if (!isTachiPayVaultInFlight(payment)) continue;
    void runTachiPayVaultPayment(entry);
  }
  return restored;
}

// Re-exported so the server can ensure the vault before starting a payment.
export { ensureMerchantVault };
