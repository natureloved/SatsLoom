import { describe, expect, it } from "vitest";
import { daemonRejectionFromError, tachiTransferHashFromBytes } from "./transfer-commit";

describe("tachi transfer hash", () => {
  it("is SHA256 of the signed bytes, uppercase hex, matching the SDK", () => {
    const bytes = Buffer.from("signed-tachi-transfer-bytes");
    expect(tachiTransferHashFromBytes(bytes)).toBe(
      "3226C26B98C1B650DD5F488CEFF26D1CD4DC255D0B818A388BD1FB1831B02198",
    );
    expect(tachiTransferHashFromBytes(bytes)).toHaveLength(64);
  });
});

describe("daemon rejection vs timeout", () => {
  it("treats a thrown SDK error with a daemon rejection code as final", () => {
    const rejected = Object.assign(
      new Error("waitForTachiTxCommit: tx ABC failed on the daemon (state=failed, code=7): insufficient fee"),
      { name: "VtxoBroadcastError", tendermintCode: 7, tendermintLog: "insufficient fee" },
    );
    expect(daemonRejectionFromError(rejected)).toEqual({ code: 7, log: "insufficient fee" });
  });

  it("treats a mempool rejection that carries a daemon code as final", () => {
    const rejected = Object.assign(
      new Error("tachi mempool rejected VTXO (code=12): bad nonce"),
      { tendermintCode: 12, tendermintLog: "bad nonce" },
    );
    expect(daemonRejectionFromError(rejected)).toEqual({ code: 12, log: "bad nonce" });
  });

  it("leaves a wait timeout pending so the same hash can be re-checked", () => {
    const timeout = Object.assign(
      new Error("waitForTachiTxCommit: tx ABC did not commit within 90000ms (last: not indexed by the daemon yet (HTTP 404))"),
      { name: "VtxoBroadcastError" },
    );
    expect(daemonRejectionFromError(timeout)).toBeNull();
  });

  it("leaves a broadcast network drop pending", () => {
    const dropped = Object.assign(
      new Error("broadcast to https://rpc-signet.tachibtc.com/tachi_txBroadcastSync failed: fetch failed"),
      { name: "VtxoBroadcastError" },
    );
    expect(daemonRejectionFromError(dropped)).toBeNull();
  });
});
