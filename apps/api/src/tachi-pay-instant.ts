import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  clearCustomerVaultFunding,
  getCustomerVaultFunding,
  getCustomerVaultRuntime,
  setCustomerVaultFunding,
} from "./tachi-customer-vault.ts";
import { getMerchantReceivingKey, getMerchantVault } from "./tachi-merchant-vault.ts";
import { satsloomDataDir } from "./data-dir.ts";
import { scheduleDurableSync } from "./durable-sync.ts";
import { LEGACY_STORE_ID } from "./accounts.ts";
import { getPayInstantGrant, listPayInstantGrants } from "./pay-instant-grants.ts";
import { daemonRejectionFromError, type TransferBroadcast } from "@satsloom/tachi-adapter";

/**
 * Instant invoice settlement: the demo customer vault pays the invoice with
 * an owner-signed Tachi transfer (TxTransfer) to the merchant's x-only key.
 * No quorum cosign, no L1 transaction, no block confirmation on the payment
 * leg — the transfer commits on the Tachi ledger in seconds. This is the
 * flow the Tachi team asked for on 2026-11-28, and the one the signet
 * experiment proved the same day (transfer A51F1E4…, 5,000 sats,
 * epoch 1976781, merchant VTXO db85b1ba…).
 *
 * The 2026-11-30 fix changed what the transfer pays: the payment output
 * goes to the merchant's x-only public key and the change output goes back
 * to the sender vault's own x-only key — never to a vault P2TR address.
 * The old code paid the merchant vault's P2TR, minting VTXOs owned by the
 * vault address's Taproot output key, a key nobody holds; those VTXOs are
 * stranded and unrecoverable, and the transfer refuses that shape outright.
 * With the fix, the merchant VTXO is owned by the merchant's key, so the
 * merchant can re-spend it with their own signature, and the change VTXO
 * is owned by the customer key, so it becomes the next payment's input —
 * one top-up funds payments until its balance runs out.
 *
 * How a payment runs, exactly:
 * - The payment record is persisted to a mode-600 file BEFORE the transfer
 *   is broadcast, so a restart cannot lose a payment that is already
 *   on-ledger. The record holds no mnemonic — the customer vault file
 *   holds that.
 * - The runner executes the transfer synchronously (no watcher phase: there
 *   is no L1 deposit to wait for) and waits for the daemon to report it
 *   committed, then marks the invoice paid with the transfer hash, the
 *   merchant VTXO id, the epoch, and the Tachi Explorer links.
 * - The funding mapping is re-recorded to the change VTXO after the
 *   transfer commits (transfer hash + change output index): the input VTXO
 *   is spent, and the change is the next payment's spendable input. When
 *   a payment leaves no change, the mapping is cleared instead. A payment
 *   that fails before broadcast leaves the mapping alone — the VTXO is
 *   still spendable and the payment can be retried (by starting a new
 *   payment; there is no resume of a half-built transfer).
 *
 * The old pay-to-vault route (L1 deposit, ~10-minute wait) stays available
 * as the slower alternative.
 *
 * Restart behaviour: a payment whose broadcast was recorded is reconciled
 * by hash until the daemon answers, or until the terminal window passes
 * and the daemon proves the input and nonce were never consumed. One
 * interrupted before that point
 * ("paying" with no broadcast) is marked failed, never resumed — re-running the transfer would
 * double-spend the nonce / the VTXO, and the transfer may already have
 * committed. The failure message says to check both vaults on the Tachi
 * Explorer before paying again. Failures are recorded verbatim and the
 * payment stops — nothing is ever faked.
 */

export type TachiPayInstantStage = "transferring" | "paid";

export type TachiPayInstantPayment = {
  id: string;
  invoiceId: string;
  merchantId: string;
  /** Store that owns the invoice (and the receiving vault). Absent: legacy. */
  storeId?: string;
  amountSats: string;
  vaultAddress: string;
  /** The merchant's x-only public key (64 hex chars) the payment goes to. */
  merchantXOnlyKey: string;
  customerVaultAddress: string;
  status: "paying" | "paid" | "failed";
  stage: TachiPayInstantStage;
  network: string;
  explorerUrl: string;
  transfer: {
    hash: string;
    explorerUrl: string;
    merchantVtxoId: string;
    changeVtxoId: string | null;
    epoch: number;
    feeSats: string;
  } | null;
  error: string | null;
  /**
   * Set when a restart interrupted this payment mid-transfer: it is
   * marked failed, but the transfer may already have committed, so it
   * still counts against the demo allowance below.
   */
  poolSpendUncertain?: boolean;
  /** Set once broadcast is accepted; lets a timeout or restart reconcile. */
  broadcast?: TransferBroadcast;
  /** True while a broadcast transfer is still waiting for a final answer. */
  confirmationDelayed?: boolean;
  createdAt: string;
  updatedAt: string;
};

/**
 * Demo-pool guard for registered (non-legacy) stores. Registration is
 * open with no email verification, and pay-instant spends the single
 * operator-funded demo customer vault, so without a bound anyone
 * could register, connect their own key, invoice themselves and
 * drain the finite pool. Until per-store customer funding exists,
 * non-legacy stores share a small rolling 24-hour demo allowance:
 *
 * - one invoice at most PAY_INSTANT_DEMO_PER_INVOICE_CAP_SATS,
 * - one store at most PAY_INSTANT_DEMO_STORE_ALLOWANCE_SATS in total,
 * - all non-legacy stores together at most
 *   PAY_INSTANT_DEMO_GLOBAL_ALLOWANCE_SATS, so registering many
 *   accounts cannot multiply the drain.
 *
 * The legacy operator store is uncapped: it is the operator's own
 * demo, and the pool exists for it. Amounts count gross (a refund
 * does not restore allowance) and include in-flight payments, so
 * concurrent starts cannot race past a cap. A payment that fails
 * before committing does not count, except a restart-interrupted one
 * flagged poolSpendUncertain. The transfer fee (about a sat) is not
 * counted. Larger or later invoices can still be paid through
 * the pay-to-vault route; only the operator-funded instant path is
 * capped.
 *
 * Operator-approved stores (pay-instant-grants.ts) replace the two
 * per-store numbers with their grant and are counted against that
 * grant instead of the shared combined cap; unapproved stores keep
 * the defaults above. Either way a payment may never exceed the
 * pool's usable balance, so grants cannot promise sats the pool
 * does not hold.
 */
export const PAY_INSTANT_DEMO_PER_INVOICE_CAP_SATS = 2_500n;
export const PAY_INSTANT_DEMO_STORE_ALLOWANCE_SATS = 2_500n;
export const PAY_INSTANT_DEMO_GLOBAL_ALLOWANCE_SATS = 5_000n;
/** Default (ungranted) allowances refill: only spend inside this window counts. */
export const PAY_INSTANT_DEMO_WINDOW_MS = 24 * 60 * 60_000;

export type PayInstantDemoAllowance = {
  /** False for the legacy operator store: no demo cap applies. */
  capped: boolean;
  /** True when the operator granted this store a larger allowance. */
  approved: boolean;
  perInvoiceCapSats: string | null;
  storeAllowanceSats: string | null;
  storeUsedSats: string;
  storeRemainingSats: string | null;
  globalRemainingSats: string | null;
};

function countsAgainstDemoAllowance(payment: TachiPayInstantPayment): boolean {
  return payment.status === "paid" || payment.status === "paying" ||
    payment.poolSpendUncertain === true;
}

/** Demo-pool usage: rolling 24h for default stores, lifetime for granted ones. */
export function payInstantDemoAllowance(
  storeId: string | undefined,
  payments: TachiPayInstantPayment[],
  now = Date.now(),
): PayInstantDemoAllowance {
  const effectiveStoreId = storeId ?? LEGACY_STORE_ID;
  const approvedStoreIds = new Set(listPayInstantGrants().map((grant) => grant.storeId));
  let storeUsed = 0n;
  let globalUsed = 0n;
  for (const payment of payments) {
    const paymentStoreId = payment.storeId ?? LEGACY_STORE_ID;
    if (paymentStoreId === LEGACY_STORE_ID || !countsAgainstDemoAllowance(payment)) continue;
    // In-flight payments always count, however old; settled ones age out.
    if (
      !approvedStoreIds.has(paymentStoreId) &&
      payment.status !== "paying" &&
      now - Date.parse(payment.createdAt) >= PAY_INSTANT_DEMO_WINDOW_MS
    ) continue;
    let amount: bigint;
    try {
      amount = BigInt(payment.amountSats);
    } catch {
      continue;
    }
    // Approved stores spend against their own grant, not the shared
    // combined cap that bounds unapproved registrations.
    if (!approvedStoreIds.has(paymentStoreId)) globalUsed += amount;
    if (paymentStoreId === effectiveStoreId) storeUsed += amount;
  }
  const capped = effectiveStoreId !== LEGACY_STORE_ID;
  const grant = capped ? getPayInstantGrant(effectiveStoreId) : null;
  const perInvoiceCap = grant ? BigInt(grant.perInvoiceCapSats) : PAY_INSTANT_DEMO_PER_INVOICE_CAP_SATS;
  const storeAllowance = grant ? BigInt(grant.lifetimeCapSats) : PAY_INSTANT_DEMO_STORE_ALLOWANCE_SATS;
  const storeRemaining = storeAllowance > storeUsed ? storeAllowance - storeUsed : 0n;
  const globalRemaining = PAY_INSTANT_DEMO_GLOBAL_ALLOWANCE_SATS > globalUsed
    ? PAY_INSTANT_DEMO_GLOBAL_ALLOWANCE_SATS - globalUsed
    : 0n;
  return {
    capped,
    approved: grant !== null,
    perInvoiceCapSats: capped ? perInvoiceCap.toString() : null,
    storeAllowanceSats: capped ? storeAllowance.toString() : null,
    storeUsedSats: storeUsed.toString(),
    storeRemainingSats: capped ? storeRemaining.toString() : null,
    globalRemainingSats: capped && !grant ? globalRemaining.toString() : null,
  };
}

/**
 * Why this instant payment may not spend from the demo pool, or null
 * when it may. The message is shown to the payer verbatim, so it says
 * what the cap is and what still works.
 */
export function payInstantDemoRefusal(
  storeId: string | undefined,
  amountSats: bigint,
  payments: TachiPayInstantPayment[],
  poolUsableSats?: bigint | null,
): string | null {
  const allowance = payInstantDemoAllowance(storeId, payments);
  if (!allowance.capped) return null;
  const format = (sats: bigint) => sats.toLocaleString("en-US");
  const perInvoiceCap = BigInt(allowance.perInvoiceCapSats ?? "0");
  const storeAllowance = BigInt(allowance.storeAllowanceSats ?? "0");
  if (amountSats > perInvoiceCap) {
    return allowance.approved
      ? `Instant payment for this store is capped at ${format(perInvoiceCap)} sats per invoice by its operator-approved allowance, and this invoice is ${format(amountSats)} sats. Issue a smaller invoice, or ask the operator to raise the allowance.`
      : `Instant payment from the demo pool is capped at ${format(perInvoiceCap)} sats per invoice for a registered store, and this invoice is ${format(amountSats)} sats. Issue a smaller invoice, or use on-chain pay.`;
  }
  const storeRemaining = BigInt(allowance.storeRemainingSats ?? "0");
  if (amountSats > storeRemaining) {
    if (storeRemaining === 0n) {
      return allowance.approved
        ? `This store has used its ${format(storeAllowance)}-sat operator-approved instant allowance, so the demo pool will not pay this invoice. Ask the operator to raise the allowance.`
        : `This store has used its ${format(storeAllowance)}-sat instant demo allowance, so the demo pool will not pay this invoice. The allowance refills 24 hours after each payment. On-chain pay still works: send to the store's address from a wallet on Tachi signet.`;
    }
    return `This store has ${format(storeRemaining)} sats of instant ${allowance.approved ? "allowance" : "demo allowance"} left, less than this ${format(amountSats)}-sat invoice. Issue a smaller invoice${allowance.approved ? ", or ask the operator to raise the allowance" : ", or use on-chain pay"}.`;
  }
  if (allowance.globalRemainingSats !== null) {
    const globalRemaining = BigInt(allowance.globalRemainingSats);
    if (amountSats > globalRemaining) {
      return "The shared instant demo allowance for registered stores is used up for now, so the demo pool will not pay this invoice. It refills over 24 hours. On-chain pay still works: send to the store's address from a wallet on Tachi signet.";
    }
  }
  // Pool protection: a grant can never spend sats the pool does not
  // hold. One sat of fee rides on top of the invoice amount.
  if (poolUsableSats !== undefined && poolUsableSats !== null && amountSats + 1n > poolUsableSats) {
    return `The demo pay-instant pool has ${format(poolUsableSats)} sats usable, less than this ${format(amountSats)}-sat invoice plus its fee, so it cannot pay instantly right now. The operator needs to top the pool up first.`;
  }
  return null;
}

/** Everything the API returns for a payment. No internal bookkeeping. */
export function publicTachiPayInstantPayment(payment: TachiPayInstantPayment): TachiPayInstantPayment {
  // The broadcast record is internal bookkeeping (ledger snapshots).
  const { broadcast: _broadcast, ...visible } = payment;
  return visible;
}

/** Called by the server when a payment settles: confirm the invoice, record the settlement. */
export type TachiPayInstantSettledHandler = (payment: TachiPayInstantPayment) => Promise<void> | void;

type PaymentEntry = {
  payment: TachiPayInstantPayment;
  onSettled: TachiPayInstantSettledHandler | null;
};

const payments = new Map<string, PaymentEntry>();

/** Env override for the payments directory (tests point it at a temp dir). */
export const TACHI_PAY_INSTANT_PAYMENTS_DIR_ENV = "SATSLOOM_TACHI_INSTANT_PAYMENTS_DIR";

export function tachiPayInstantPaymentsDir(): string {
  return process.env[TACHI_PAY_INSTANT_PAYMENTS_DIR_ENV] ?? resolve(satsloomDataDir(), "tachi-instant-payments");
}

type PersistedPayInstantPayment = { version: 1; payment: TachiPayInstantPayment };

function paymentFilePath(dir: string, id: string): string {
  return join(dir, `${id}.json`);
}

function persistEntry(entry: PaymentEntry, required: boolean): void {
  const record: PersistedPayInstantPayment = { version: 1, payment: entry.payment };
  try {
    const dir = tachiPayInstantPaymentsDir();
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o700);
    const tmp = `${paymentFilePath(dir, entry.payment.id)}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    chmodSync(tmp, 0o600);
    renameSync(tmp, paymentFilePath(dir, entry.payment.id));
    scheduleDurableSync();
  } catch (error) {
    if (required) throw error;
    console.error(`[tachi-pay-instant] failed to persist payment ${entry.payment.id}:`, error instanceof Error ? error.message : String(error));
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** SDK 0.3.5 throws on rejection; a TransferRejectedError or a daemon code is final. */
function isFinalTransferRejection(error: unknown): boolean {
  if (error instanceof Error && error.name === "TransferRejectedError") return true;
  return daemonRejectionFromError(error) !== null;
}

function touch(payment: TachiPayInstantPayment): void {
  payment.updatedAt = new Date().toISOString();
  const entry = [...payments.values()].find((candidate) => candidate.payment === payment);
  if (entry) persistEntry(entry, false);
}

/** Test hook: drop every in-memory payment without touching the persisted files. */
export function clearTachiPayInstantPayments(): void {
  payments.clear();
  poolQueue = Promise.resolve();
}

export function listTachiPayInstantPayments(): TachiPayInstantPayment[] {
  return [...payments.values()].map(({ payment }) => publicTachiPayInstantPayment(payment));
}

export function getTachiPayInstantPayment(id: string): TachiPayInstantPayment | null {
  const entry = payments.get(id);
  return entry ? publicTachiPayInstantPayment(entry.payment) : null;
}

type TransferResult = {
  transferHash: string;
  merchantVtxoId: string;
  changeVtxoId: string | null;
  changeVout: number | null;
  epoch: number;
  feeSats: bigint;
};

/** Record a committed transfer: advance the pool, mark paid, settle the invoice. */
async function settlePayment(
  entry: PaymentEntry,
  result: TransferResult,
  changeSats: bigint,
  explorerUrl: string,
): Promise<void> {
  const { payment } = entry;
  payment.transfer = {
    hash: result.transferHash,
    explorerUrl,
    merchantVtxoId: result.merchantVtxoId,
    changeVtxoId: result.changeVtxoId,
    epoch: result.epoch,
    feeSats: result.feeSats.toString(),
  };
  // The input VTXO is spent. Its change is owned by the customer vault's own
  // key, so it becomes the next payment's input; no change means a top-up.
  if (result.changeVtxoId && result.changeVout !== null) {
    setCustomerVaultFunding({
      txid: result.transferHash,
      vout: result.changeVout,
      vtxoId: result.changeVtxoId,
      amountSats: changeSats.toString(),
    });
  } else {
    clearCustomerVaultFunding();
  }
  payment.stage = "paid";
  payment.status = "paid";
  payment.error = null;
  payment.confirmationDelayed = false;
  touch(payment);

  if (entry.onSettled) {
    try {
      await entry.onSettled(publicTachiPayInstantPayment(payment));
    } catch (error) {
      payment.error = `Invoice bookkeeping failed after settlement: ${describeError(error)}`;
      touch(payment);
      console.error(`[tachi-pay-instant] payment ${payment.id} settled on-chain but the invoice was not confirmed:`, describeError(error));
    }
  }
}

function failPayment(payment: TachiPayInstantPayment, error: unknown): void {
  payment.status = "failed";
  payment.error = describeError(error);
  payment.confirmationDelayed = false;
  touch(payment);
}

let reconcileDelayMs = 15_000;
/** Test hook: shorten the wait between reconciliation reads. */
export function setReconcileDelayForTests(ms: number | null): void {
  reconcileDelayMs = ms ?? 15_000;
}

/**
 * How long a broadcast hash may stay unindexed before the daemon is asked
 * to prove it never landed. An hour is well beyond normal Tachi
 * commit/index lag, which is typically seconds, so a never-indexed
 * broadcast can be proven and unpaused within the hour. The signed bytes
 * are never persisted, so once the inputs and nonce are proven untouched
 * after that window the envelope cannot be replayed by this process.
 * Without that proof reconciliation keeps waiting.
 */
export const BROADCAST_RECONCILE_TERMINAL_AFTER_MS = 60 * 60_000;
let reconcileTerminalAfterMs = BROADCAST_RECONCILE_TERMINAL_AFTER_MS;
/** Test hook: shorten the terminal-proof window. */
export function setReconcileTerminalAfterForTests(ms: number | null): void {
  reconcileTerminalAfterMs = ms ?? BROADCAST_RECONCILE_TERMINAL_AFTER_MS;
}

type BroadcastProofAdapter = {
  listOwnerVtxos(xOnlyHex: string): Promise<Array<{ id: string; amountSats: bigint }>>;
  getAccountNonce(xOnlyHex: string): Promise<bigint>;
};

/**
 * Proof that a signed envelope never committed: after the terminal window,
 * every input is still unspent under the sender key and the daemon still
 * expects the envelope nonce. Either fact changing means the transfer, or
 * another spend of the same coin/nonce, may have landed, so no terminal
 * decision is made.
 *
 * Records written before broadcast time/nonce were persisted use the
 * payment creation time as the window start and must also show the same
 * account nonce across two proof reads. That gives an already-stuck old
 * record the same bounded escape without guessing from one snapshot.
 */
const legacyNonceObservations = new Map<string, { nonce: bigint; firstSeenAt: number }>();

async function broadcastProvenUncommitted(
  adapter: BroadcastProofAdapter,
  broadcast: TransferBroadcast,
  fallbackStartAt: string,
  now = Date.now(),
): Promise<boolean> {
  if (broadcast.inputVtxoIds.length === 0) return false;
  const startedAt = Date.parse(broadcast.broadcastAt ?? fallbackStartAt);
  if (!Number.isFinite(startedAt) || now - startedAt < reconcileTerminalAfterMs) return false;
  let expectedNonce: bigint | null = null;
  if (broadcast.accountNonce) {
    try {
      expectedNonce = BigInt(broadcast.accountNonce);
    } catch {
      return false;
    }
  }
  const [unspent, currentNonce] = await Promise.all([
    adapter.listOwnerVtxos(broadcast.senderXOnlyHex),
    adapter.getAccountNonce(broadcast.senderXOnlyHex),
  ]);
  const unspentIds = new Set(unspent.map((vtxo) => vtxo.id.toLowerCase()));
  const inputsUnspent = broadcast.inputVtxoIds.every((id) => unspentIds.has(id.toLowerCase()));
  if (!inputsUnspent) {
    legacyNonceObservations.delete(broadcast.transferHash);
    return false;
  }
  if (expectedNonce !== null) return currentNonce === expectedNonce;
  const prior = legacyNonceObservations.get(broadcast.transferHash);
  if (!prior || prior.nonce !== currentNonce) {
    legacyNonceObservations.set(broadcast.transferHash, { nonce: currentNonce, firstSeenAt: now });
    return false;
  }
  const stabilityWindowMs = Math.min(reconcileTerminalAfterMs, 60 * 60_000);
  if (now - prior.firstSeenAt < stabilityWindowMs) return false;
  legacyNonceObservations.delete(broadcast.transferHash);
  return true;
}

/**
 * A transfer was broadcast but its outcome is not known yet. Keep looking
 * the SAME hash up until the daemon gives a definitive answer. Never
 * re-signs or re-broadcasts, so it cannot pay twice.
 */
async function reconcileBroadcast(entry: PaymentEntry): Promise<void> {
  const { payment } = entry;
  const broadcast = payment.broadcast;
  if (!broadcast) return;
  payment.confirmationDelayed = true;
  touch(payment);
  while (payments.get(payment.id) === entry) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, reconcileDelayMs);
      timer.unref?.();
    });
    const customer = getCustomerVaultRuntime();
    if (!customer) continue;
    try {
      const result = await customer.adapter.finishTransfer(broadcast);
      if (payments.get(payment.id) !== entry) return;
      await settlePayment(
        entry,
        { ...result, merchantVtxoId: result.recipientVtxoId },
        BigInt(broadcast.changeSats),
        customer.adapter.getExplorerUrl(result.transferHash),
      );
      return;
    } catch (error) {
      if (isFinalTransferRejection(error)) {
        failPayment(payment, error);
        return;
      }
      try {
        if (await broadcastProvenUncommitted(customer.adapter, broadcast, payment.createdAt)) {
          if (payments.get(payment.id) !== entry || payment.status !== "paying") return;
          payment.poolSpendUncertain = true;
          failPayment(
            payment,
            new Error(
              "Transfer was not indexed after the reconciliation window and the daemon proved its input VTXO " +
                "is still unspent with the account nonce unused, so instant pay has been unpaused. " +
                "This payment is marked failed and still counts against the demo allowance; check the vaults " +
                "on the Tachi Explorer before paying this invoice again.",
            ),
          );
          return;
        }
      } catch (proofError) {
        console.error(
          `[tachi-pay-instant] payment ${payment.id} terminal proof unavailable (${broadcast.transferHash}):`,
          describeError(proofError),
        );
      }
      console.error(`[tachi-pay-instant] payment ${payment.id} still unconfirmed (${broadcast.transferHash}):`, describeError(error));
    }
  }
}

/**
 * Runs the payment to paid (or failed). Callers must not await this: it
 * blocks for however long the daemon takes to commit the transfer (seconds
 * on a healthy daemon). Errors are recorded on the payment verbatim, never
 * thrown to the caller.
 */
async function runTachiPayInstantPayment(entry: PaymentEntry): Promise<void> {
  const { payment } = entry;
  if (payments.get(payment.id) !== entry) return;
  try {
    const customer = getCustomerVaultRuntime();
    if (!customer) throw new Error("No customer vault exists; import one first (POST /api/tachi/customer-vault/top-up needs it)");
    const receiving = getMerchantReceivingKey(payment.storeId);
    if (!receiving) throw new Error("No merchant key is connected. Paste a public key or create a vault on this device.");
    const funding = getCustomerVaultFunding();
    if (!funding) {
      throw new Error(
        "Customer vault has no spendable VTXO; top it up first (POST /api/tachi/customer-vault/top-up).",
      );
    }

    payment.stage = "transferring";
    payment.status = "paying";
    touch(payment);

    const result = await customer.adapter.transferToMerchantVault({
      vaultId: customer.vaultId,
      merchantXOnlyHex: receiving.xOnlyKey,
      amountSats: BigInt(payment.amountSats),
      fundingTxid: funding.txid,
      fundingVout: funding.vout,
      vtxoId: funding.vtxoId,
      onBroadcast: (broadcast) => {
        payment.broadcast = broadcast;
        touch(payment);
      },
    });
    await settlePayment(
      entry,
      result,
      BigInt(funding.amountSats) - BigInt(payment.amountSats) - result.feeSats,
      customer.adapter.getExplorerUrl(result.transferHash),
    );
  } catch (error) {
    const rejected = isFinalTransferRejection(error);
    if (payment.broadcast && !rejected && payment.status === "paying") {
      // Broadcast accepted, outcome unknown (timeout, dropped connection,
      // slow index). Not a failure: the money may already have moved.
      await reconcileBroadcast(entry);
      return;
    }
    // Nothing reached the ledger, so the VTXO is still spendable and the
    // funding mapping is left alone; a new payment can use it.
    failPayment(payment, error);
  }
}

/**
 * The pool is one VTXO, so transfers must run one at a time: the second
 * needs the change VTXO that the first one creates.
 */
let poolQueue: Promise<void> = Promise.resolve();
function enqueuePoolWork(work: () => Promise<void>): void {
  poolQueue = poolQueue.then(work, work);
}

/**
 * Starts an instant payment for an invoice and returns it immediately; the
 * transfer runs in the background and commits in seconds. The merchant and
 * customer vaults must already exist.
 */
export function startTachiPayInstantPayment(
  invoiceId: string,
  amountSats: bigint,
  onSettled: TachiPayInstantSettledHandler | null,
  storeId?: string,
): TachiPayInstantPayment {
  // In-flight guard: the invoice stays pending while the background transfer
  // settles, so without this a second start in that window would launch a
  // second transfer against the same funding VTXO and pay the invoice twice.
  // The check and the payments.set below are in the same synchronous run, so
  // concurrent callers cannot both pass. The server maps the throw to 409.
  const inFlight = [...payments.values()].find(
    (entry) => entry.payment.invoiceId === invoiceId && entry.payment.status === "paying",
  );
  if (inFlight) {
    throw new Error(
      `An instant payment for invoice ${invoiceId} is already in flight (payment ${inFlight.payment.id}); ` +
        "wait for it to settle or fail before starting another",
    );
  }
  if ([...payments.values()].some((entry) => entry.payment.status === "paying" && entry.payment.confirmationDelayed)) {
    throw new Error(
      "Instant pay is paused while an earlier transfer is confirmed on the ledger. Try again shortly, or use on-chain pay.",
    );
  }
  const merchantVault = getMerchantVault(storeId);
  if (!merchantVault) throw new Error("No merchant vault exists; create one first (POST /api/tachi/merchant-vault)");
  const receiving = getMerchantReceivingKey(storeId);
  if (!receiving?.xOnlyKey) throw new Error("No merchant key is connected. Paste a public key or create a vault on this device.");
  const merchantXOnlyKey = receiving.xOnlyKey;
  const customer = getCustomerVaultRuntime();
  if (!customer) throw new Error("No customer vault exists; import one first");
  // Demo-pool guard, checked in the same synchronous run as the
  // payments.set below so concurrent starts cannot both pass a cap:
  // the first start is already recorded as paying when the second is
  // checked. The server pre-checks for a 403; this is the backstop.
  const fundingNow = getCustomerVaultFunding();
  const refusal = payInstantDemoRefusal(
    merchantVault.storeId ?? storeId,
    amountSats,
    [...payments.values()].map((entry) => entry.payment),
    fundingNow ? BigInt(fundingNow.amountSats) : 0n,
  );
  if (refusal) throw new Error(refusal);
  const now = new Date().toISOString();
  const payment: TachiPayInstantPayment = {
    id: randomUUID(),
    invoiceId,
    merchantId: merchantVault.merchantId,
    storeId: merchantVault.storeId,
    amountSats: amountSats.toString(),
    vaultAddress: receiving.address || merchantVault.vaultAddress || merchantVault.keyAddress,
    merchantXOnlyKey,
    customerVaultAddress: customer.vaultId,
    status: "paying",
    stage: "transferring",
    network: merchantVault.network,
    explorerUrl: "https://signet.tachibtcscan.com",
    transfer: null,
    error: null,
    createdAt: now,
    updatedAt: now,
  };
  const entry: PaymentEntry = { payment, onSettled };
  payments.set(payment.id, entry);
  try {
    // Fail fast if the record cannot be written: the record must exist
    // BEFORE the transfer broadcasts, so a restart cannot lose a payment
    // that is already on-ledger.
    persistEntry(entry, true);
  } catch (error) {
    payments.delete(payment.id);
    throw error;
  }
  enqueuePoolWork(() => runTachiPayInstantPayment(entry));
  return publicTachiPayInstantPayment(payment);
}

/**
 * Restores payments from their persisted files after a restart. A payment
 * interrupted mid-transfer is marked failed, never resumed — re-running the
 * transfer would double-spend, and it may already have committed. The
 * server's settlement callback is re-attached, so a payment that was
 * already paid can still confirm its invoice. Returns the restored public
 * payments.
 */
export function restoreTachiPayInstantPayments(onSettled: TachiPayInstantSettledHandler | null): TachiPayInstantPayment[] {
  const dir = tachiPayInstantPaymentsDir();
  if (!existsSync(dir)) return [];
  const restored: TachiPayInstantPayment[] = [];
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".json")).sort()) {
    let record: PersistedPayInstantPayment;
    try {
      record = JSON.parse(readFileSync(join(dir, file), "utf8")) as PersistedPayInstantPayment;
    } catch (error) {
      console.error(`[tachi-pay-instant] skipping unreadable payment file ${file}:`, error instanceof Error ? error.message : String(error));
      continue;
    }
    if (!record?.payment?.id || payments.has(record.payment.id)) continue;
    const entry: PaymentEntry = { payment: record.payment, onSettled };
    payments.set(record.payment.id, entry);
    if (record.payment.status === "paying" && record.payment.broadcast) {
      // Broadcast before the restart: look the same hash up, never re-send.
      record.payment.confirmationDelayed = true;
      enqueuePoolWork(() => reconcileBroadcast(entry));
    } else if (record.payment.status === "paying") {
      record.payment.status = "failed";
      record.payment.poolSpendUncertain = true;
      record.payment.error =
        "Payment was interrupted by a server restart before the transfer was confirmed. " +
        "The transfer may already have committed — check the customer and merchant vaults on the Tachi Explorer " +
        "before paying this invoice again, so it is not paid twice.";
      record.payment.updatedAt = new Date().toISOString();
      persistEntry(entry, false);
    }
    restored.push(publicTachiPayInstantPayment(record.payment));
  }
  return restored;
}
