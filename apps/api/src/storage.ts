import { refuseCorruptStateInProduction } from "./corrupt-state.ts";
import fs from "node:fs";
import path from "node:path";
import type { InvoiceAggregate } from "@satsloom/domain";
import type { PaymentRequest } from "@satsloom/rails";
import type { RouteQuote, Settlement } from "@satsloom/shared";
import { scheduleDurableSync } from "./durable-sync.ts";

export type WebhookLog = {
  id: string;
  /** Owning store (the invoice's). Absent on pre-accounts rows: legacy. */
  storeId?: string;
  /** Outbox event this delivery belongs to; retries share it. */
  eventId?: string;
  invoiceId: string;
  event: string;
  /** Origin only. The full destination stays in `deliveryUrl` and is not returned by the log API. */
  url: string;
  deliveryUrl?: string;
  status: number | "error";
  payload: unknown;
  timestamp: string;
  error?: string;
  /** Delivery attempts so far, and where the outbox entry stands. */
  attempts?: number;
  deliveryState?: "pending" | "delivered" | "dead";
  /** Merchant endpoint this delivery went to; absent for legacy destinations. */
  endpointId?: string;
  /** When the next retry is due (pending deliveries). */
  nextAttemptAt?: string;
  deliveredAt?: string;
};

/** A Lightning payment request persisted so a restart can restore its watch. */
export type StoredLightningRequest = {
  invoiceId: string;
  request: Omit<PaymentRequest, "amountMsat"> & { amountMsat: string };
};

/** One durable webhook delivery, persisted before the first attempt. */
export type WebhookOutboxEntry = {
  id: string;
  storeId?: string;
  /** Merchant endpoint to sign with; absent for legacy env-gated destinations. */
  endpointId?: string;
  eventId: string;
  invoiceId: string;
  event: string;
  /** Origin only, for display. */
  url: string;
  deliveryUrl: string;
  payload: unknown;
  /** Event timestamp; the signed body is rebuilt identically on every retry. */
  timestamp: string;
  status: "pending" | "delivered" | "dead";
  attempts: number;
  nextAttemptAt: string;
  lastStatus?: number;
  lastError?: string;
  deliveredAt?: string;
};

/** Reliability state persisted alongside the store document. */
export type ReliabilityState = {
  lightningRequests: Map<string, StoredLightningRequest>;
  webhookOutbox: WebhookOutboxEntry[];
};

export type IdempotencyRecord = {
  scope: string;
  requestHash?: string;
  response: unknown;
  createdAt: string;
};

export type StoreData = {
  aggregates: Record<string, any>;
  quotes: Record<string, any>;
  transactions: Record<string, any>;
  refunds: Record<string, any>;
  payouts: Record<string, any>;
  webhookLogs: WebhookLog[];
  webhookUrls: Record<string, string>;
  idempotencyRecords: Record<string, IdempotencyRecord>;
  reservedLiquiditySats: string;
  lightningRequests?: Record<string, StoredLightningRequest>;
  webhookOutbox?: WebhookOutboxEntry[];
};

export type LoadedStoreData = {
  aggregates: Map<string, InvoiceAggregate>;
  quotes: Map<string, RouteQuote>;
  transactions: Map<string, Settlement>;
  refunds: Map<string, any>;
  payouts: Map<string, any>;
  webhookLogs: WebhookLog[];
  webhookUrls: Map<string, string>;
  idempotencyRecords: Map<string, IdempotencyRecord>;
  reservedLiquiditySats: bigint;
  lightningRequests: Map<string, StoredLightningRequest>;
  webhookOutbox: WebhookOutboxEntry[];
};

/**
 * Single-process JSON persistence for the self-hosted demo. This is not a
 * multi-instance or serverless database; production deployments that need
 * durable/shared state should use a transactional database.
 */
export class PersistentStore {
  private readonly filePath: string | null;
  private saveTimeout: NodeJS.Timeout | null = null;

  constructor(filePath?: string) {
    this.filePath = filePath ?? null;
    if (this.filePath) fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
  }

  load(): LoadedStoreData {
    const aggregates = new Map<string, InvoiceAggregate>();
    const quotes = new Map<string, RouteQuote>();
    const transactions = new Map<string, Settlement>();
    const refunds = new Map<string, any>();
    const payouts = new Map<string, any>();
    const webhookUrls = new Map<string, string>();
    const idempotencyRecords = new Map<string, IdempotencyRecord>();
    const lightningRequests = new Map<string, StoredLightningRequest>();
    let webhookOutbox: WebhookOutboxEntry[] = [];
    let webhookLogs: WebhookLog[] = [];
    let reservedLiquiditySats = 0n;

    if (!this.filePath || !fs.existsSync(this.filePath)) {
      return { aggregates, quotes, transactions, refunds, payouts, webhookLogs, webhookUrls, idempotencyRecords, reservedLiquiditySats, lightningRequests, webhookOutbox };
    }

    try {
      const data = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<StoreData>;

      for (const [id, aggregate] of Object.entries(data.aggregates ?? {})) {
        if (aggregate.invoice?.amountSats !== undefined) aggregate.invoice.amountSats = BigInt(aggregate.invoice.amountSats);
        if (aggregate.amountReceivedSats !== undefined) aggregate.amountReceivedSats = BigInt(aggregate.amountReceivedSats);
        if (aggregate.decision?.scoringInputs?.feeSats !== undefined) {
          aggregate.decision.scoringInputs.feeSats = BigInt(aggregate.decision.scoringInputs.feeSats);
        }
        if (aggregate.decision?.scoringInputs?.liquidityAvailable !== undefined) {
          aggregate.decision.scoringInputs.liquidityAvailable = BigInt(aggregate.decision.scoringInputs.liquidityAvailable);
        }
        aggregates.set(id, aggregate);
      }

      for (const [id, quote] of Object.entries(data.quotes ?? {})) {
        for (const route of quote.routes ?? []) {
          if (route.capacitySats !== undefined) route.capacitySats = BigInt(route.capacitySats);
          if (route.feeSats !== undefined) route.feeSats = BigInt(route.feeSats);
        }
        quotes.set(id, quote);
      }

      for (const [id, transaction] of Object.entries(data.transactions ?? {})) transactions.set(id, transaction);
      for (const [id, refund] of Object.entries(data.refunds ?? {})) {
        if (refund.amountSats !== undefined) refund.amountSats = BigInt(refund.amountSats);
        refunds.set(id, refund);
      }
      for (const [id, payout] of Object.entries(data.payouts ?? {})) {
        if (payout.amountSats !== undefined) payout.amountSats = BigInt(payout.amountSats);
        payouts.set(id, payout);
      }
      for (const [id, url] of Object.entries(data.webhookUrls ?? {})) webhookUrls.set(id, url);
      for (const [key, record] of Object.entries(data.idempotencyRecords ?? {})) idempotencyRecords.set(key, record);
      if (Array.isArray(data.webhookLogs)) webhookLogs = data.webhookLogs;
      for (const [hash, record] of Object.entries(data.lightningRequests ?? {})) lightningRequests.set(hash, record);
      if (Array.isArray(data.webhookOutbox)) webhookOutbox = data.webhookOutbox;
      if (data.reservedLiquiditySats !== undefined) reservedLiquiditySats = BigInt(data.reservedLiquiditySats);
    } catch (error) {
      refuseCorruptStateInProduction("invoice", error);
      console.error("[Storage] Failed to read store file; starting with empty demo state:", error);
    }

    return { aggregates, quotes, transactions, refunds, payouts, webhookLogs, webhookUrls, idempotencyRecords, reservedLiquiditySats, lightningRequests, webhookOutbox };
  }

  saveDebounced(
    aggregates: Map<string, InvoiceAggregate>,
    quotes: Map<string, RouteQuote>,
    transactions: Map<string, Settlement>,
    refunds: Map<string, any>,
    payouts: Map<string, any>,
    webhookLogs: WebhookLog[],
    webhookUrls: Map<string, string>,
    idempotencyRecords: Map<string, IdempotencyRecord>,
    reservedLiquiditySats: bigint,
    reliability?: ReliabilityState,
  ) {
    if (!this.filePath) return;
    if (this.saveTimeout) clearTimeout(this.saveTimeout);
    this.saveTimeout = setTimeout(() => {
      this.saveTimeout = null;
      this.saveSync(aggregates, quotes, transactions, refunds, payouts, webhookLogs, webhookUrls, idempotencyRecords, reservedLiquiditySats, reliability);
    }, 150);
  }

  flush(
    aggregates: Map<string, InvoiceAggregate>,
    quotes: Map<string, RouteQuote>,
    transactions: Map<string, Settlement>,
    refunds: Map<string, any>,
    payouts: Map<string, any>,
    webhookLogs: WebhookLog[],
    webhookUrls: Map<string, string>,
    idempotencyRecords: Map<string, IdempotencyRecord>,
    reservedLiquiditySats: bigint,
    reliability?: ReliabilityState,
  ) {
    if (this.saveTimeout) {
      clearTimeout(this.saveTimeout);
      this.saveTimeout = null;
    }
    this.saveSync(aggregates, quotes, transactions, refunds, payouts, webhookLogs, webhookUrls, idempotencyRecords, reservedLiquiditySats, reliability);
  }

  private saveSync(
    aggregates: Map<string, InvoiceAggregate>,
    quotes: Map<string, RouteQuote>,
    transactions: Map<string, Settlement>,
    refunds: Map<string, any>,
    payouts: Map<string, any>,
    webhookLogs: WebhookLog[],
    webhookUrls: Map<string, string>,
    idempotencyRecords: Map<string, IdempotencyRecord>,
    reservedLiquiditySats: bigint,
    reliability?: ReliabilityState,
  ) {
    if (!this.filePath) return;
    // Callers that do not carry reliability state must not wipe it: carry
    // the persisted Lightning requests / webhook outbox over untouched.
    let carried: Pick<StoreData, "lightningRequests" | "webhookOutbox"> = {};
    if (!reliability && fs.existsSync(this.filePath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<StoreData>;
        carried = { lightningRequests: existing.lightningRequests, webhookOutbox: existing.webhookOutbox };
      } catch { /* unreadable store is overwritten below, as before */ }
    }
    const data: StoreData = {
      aggregates: Object.fromEntries(aggregates),
      quotes: Object.fromEntries(quotes),
      transactions: Object.fromEntries(transactions),
      refunds: Object.fromEntries(refunds),
      payouts: Object.fromEntries(payouts),
      webhookLogs: webhookLogs.slice(-500),
      webhookUrls: Object.fromEntries(webhookUrls),
      idempotencyRecords: Object.fromEntries(idempotencyRecords),
      reservedLiquiditySats: reservedLiquiditySats.toString(),
      lightningRequests: reliability ? Object.fromEntries(reliability.lightningRequests) : carried.lightningRequests,
      webhookOutbox: reliability ? reliability.webhookOutbox : carried.webhookOutbox,
    };
    const json = JSON.stringify(data, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2);
    const temporaryPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;

    try {
      fs.writeFileSync(temporaryPath, json, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(temporaryPath, this.filePath);
      scheduleDurableSync();
    } catch (error) {
      try { fs.rmSync(temporaryPath, { force: true }); } catch { /* best-effort cleanup */ }
      console.error("[Storage] Failed to atomically persist demo state:", error);
    }
  }
}
