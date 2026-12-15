/**
 * Synchronous idempotency reservation.
 *
 * Sequential replay was already handled by the persisted record cache, but
 * check -> await create -> record let two simultaneous requests with the same
 * key both miss the cache. This registry reserves the key in the same
 * synchronous run that checks it: concurrent callers with the same body await
 * the one in-flight outcome (the same semantics as a sequential replay), a
 * different body conflicts immediately, and a failed outcome releases the
 * reservation so a later legitimate retry can proceed.
 */
export type IdempotentOutcome = {
  status: number;
  body: unknown;
  /** Set false for validation failures that must not be replayed later. */
  remember?: boolean;
};

type InFlight = {
  requestHash: string;
  promise: Promise<IdempotentOutcome>;
};

export class IdempotencyReservations {
  private readonly inFlight = new Map<string, InFlight>();

  /**
   * Run `produce` under the reservation for `key`, or join the run already in
   * flight. Returns "conflict" when the key is in flight with a different body.
   */
  async run(
    key: string,
    requestHash: string,
    produce: () => Promise<IdempotentOutcome>,
    onRemember: (outcome: IdempotentOutcome) => void,
  ): Promise<IdempotentOutcome | "conflict"> {
    const existing = this.inFlight.get(key);
    if (existing) {
      if (existing.requestHash !== requestHash) return "conflict";
      return existing.promise;
    }
    // No await between the check above and the set below: a second caller in
    // the same tick always sees the reservation.
    const promise = (async (): Promise<IdempotentOutcome> => {
      const outcome = await produce();
      if (outcome.remember !== false) onRemember(outcome);
      return outcome;
    })();
    this.inFlight.set(key, { requestHash, promise });
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(key)?.promise === promise) this.inFlight.delete(key);
    }
  }

  get size(): number {
    return this.inFlight.size;
  }
}
