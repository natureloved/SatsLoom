import type { WebhookOutboxEntry } from "./storage.ts";

/**
 * Durable webhook outbox.
 *
 * Delivery used to be fire-and-forget with the log written after the network
 * attempt, so a restart or a receiver outage permanently lost settlement
 * notifications. Deliveries are now persisted before the first attempt,
 * retried with bounded exponential backoff, dead-lettered visibly after the
 * attempt budget, deduplicated by event id + destination, and resumed on
 * startup. Signing (per-endpoint secret, or the legacy global secret) and
 * destination safety are re-checked on every attempt by the caller.
 */

export const WEBHOOK_MAX_ATTEMPTS = 8;

/** 5s, 15s, 45s, 2m, 5m, 15m, 30m between the 8 attempts (base overridable for tests). */
export function webhookBackoffMs(attempt: number, baseMs = 5_000): number {
  return Math.min(baseMs * 3 ** Math.max(0, attempt - 1), 30 * 60_000);
}

export class WebhookOutbox {
  readonly entries: WebhookOutboxEntry[];

  constructor(entries: WebhookOutboxEntry[] = []) {
    this.entries = entries;
  }

  /**
   * Add a delivery, or return the existing one for the same event +
   * destination. Returns null when this publish is a duplicate.
   */
  enqueue(entry: Omit<WebhookOutboxEntry, "status" | "attempts" | "nextAttemptAt">): WebhookOutboxEntry | null {
    const duplicate = this.entries.some(
      (existing) =>
        existing.eventId === entry.eventId &&
        existing.deliveryUrl === entry.deliveryUrl &&
        (existing.endpointId ?? "") === (entry.endpointId ?? ""),
    );
    if (duplicate) return null;
    const created: WebhookOutboxEntry = {
      ...entry,
      status: "pending",
      attempts: 0,
      nextAttemptAt: entry.timestamp,
    };
    this.entries.push(created);
    this.prune();
    return created;
  }

  /** Pending deliveries whose next attempt is due. */
  due(now = Date.now()): WebhookOutboxEntry[] {
    return this.entries.filter(
      (entry) => entry.status === "pending" && Date.parse(entry.nextAttemptAt) <= now,
    );
  }

  /** Earliest scheduled retry, for the wake-up timer. */
  nextDueAt(): number | null {
    let earliest: number | null = null;
    for (const entry of this.entries) {
      if (entry.status !== "pending") continue;
      const at = Date.parse(entry.nextAttemptAt);
      if (Number.isFinite(at) && (earliest === null || at < earliest)) earliest = at;
    }
    return earliest;
  }

  recordSuccess(entry: WebhookOutboxEntry, status: number): void {
    entry.attempts += 1;
    entry.status = "delivered";
    entry.lastStatus = status;
    entry.lastError = undefined;
    entry.deliveredAt = new Date().toISOString();
    this.prune();
  }

  /** Record a failed attempt; returns true when the entry dead-lettered. */
  recordFailure(entry: WebhookOutboxEntry, error: string, status?: number, baseMs?: number): boolean {
    entry.attempts += 1;
    entry.lastStatus = status;
    entry.lastError = error;
    if (entry.attempts >= WEBHOOK_MAX_ATTEMPTS) {
      entry.status = "dead";
      this.prune();
      return true;
    }
    entry.nextAttemptAt = new Date(Date.now() + webhookBackoffMs(entry.attempts, baseMs)).toISOString();
    return false;
  }

  /**
   * Dead-letter immediately, without burning the retry budget: the
   * destination is gone (endpoint deleted/disabled), so retrying cannot
   * succeed. The entry stays visible and can be redelivered by hand.
   */
  recordDead(entry: WebhookOutboxEntry, error: string): void {
    entry.attempts += 1;
    entry.status = "dead";
    entry.lastError = error;
    this.prune();
  }

  /** Cap delivered and dead history like the log; pending is never pruned. */
  private prune(): void {
    for (const status of ["delivered", "dead"] as const) {
      const rows = this.entries.filter((entry) => entry.status === status);
      if (rows.length <= 500) continue;
      const drop = new Set(rows.slice(0, rows.length - 500).map((entry) => entry.id));
      for (let i = this.entries.length - 1; i >= 0; i -= 1) {
        if (drop.has(this.entries[i].id)) this.entries.splice(i, 1);
      }
    }
  }
}
