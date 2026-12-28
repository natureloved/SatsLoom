import { createHash } from "node:crypto";

/**
 * CometBFT / Tachi transaction hash: SHA256 of the exact signed bytes,
 * uppercase hex. Matches `@tachibtc/taurus-vault-core` 0.3.5, which
 * computes the same value locally before (and if) the daemon echoes it.
 */
export function tachiTransferHashFromBytes(txBytes: Buffer): string {
  return createHash("sha256").update(txBytes).digest("hex").toUpperCase();
}

export type DaemonRejection = {
  code: number;
  log: string;
};

/**
 * `@tachibtc/taurus-vault-core` 0.3.5 throws on both a daemon rejection
 * and a wait timeout. A returned non-zero `code` never happens. Treat a
 * thrown error that carries a daemon rejection as final; timeouts and
 * network errors stay pending so the same hash can be re-checked.
 */
export function daemonRejectionFromError(error: unknown): DaemonRejection | null {
  if (!error || typeof error !== "object") return null;
  const record = error as {
    tendermintCode?: unknown;
    tendermintLog?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  const message = typeof record.message === "string" ? record.message : "";
  if (/did not commit within/i.test(message) || /timed out/i.test(message) || /timeout/i.test(message)) {
    return null;
  }
  const code = typeof record.tendermintCode === "number" ? record.tendermintCode : null;
  const log = typeof record.tendermintLog === "string" ? record.tendermintLog : message;
  if (code !== null && code !== 0) return { code, log };
  if (/failed on the daemon/i.test(message) || /mempool rejected/i.test(message)) {
    return { code: code ?? -1, log };
  }
  if (record.cause) return daemonRejectionFromError(record.cause);
  return null;
}
