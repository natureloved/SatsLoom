import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * WooCommerce gateway regression: an order created before plugin 0.2.0
 * carries only the legacy invoice pair. Upgrading and retrying checkout
 * must not orphan that still-open invoice, must keep the pre-0.2.0
 * idempotency key form, and its settled webhook must still mark the
 * order paid even after a newer invoice is recorded.
 */

const harness = resolve(dirname(fileURLToPath(import.meta.url)), "../../../plugins/woocommerce/tests/gateway-harness.php");
const phpAvailable = spawnSync("php", ["-v"], { encoding: "utf8" }).status === 0;

let dir: string | null = null;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

describe.skipIf(!phpAvailable)("WooCommerce gateway legacy invoice upgrade", () => {
  it("keeps the legacy invoice recognisable and marks the order paid from its webhook", () => {
    dir = mkdtempSync(join(tmpdir(), "satsloom-woo-"));
    const stateFile = join(dir, "state.json");
    const eventFile = join(dir, "event.json");
    writeFileSync(stateFile, JSON.stringify({
      meta: {
        _satsloom_invoice_id: "invoice-legacy",
        _satsloom_amount_sats: "800",
      },
      paid: false,
      notes: [],
    }));

    const processed = spawnSync("php", [harness, "process", stateFile], { encoding: "utf8" });
    expect(processed.status, processed.stderr).toBe(0);
    const output = JSON.parse(processed.stdout) as {
      result: { result: string };
      api_call: {
        idempotency_key: string;
        persisted_meta: Record<string, unknown>;
      };
      state: { meta: Record<string, unknown> };
    };
    expect(output.result.result).toBe("success");
    // Pre-0.2.0 key form, so the retry cannot mint a second invoice
    // beside the still-open legacy one.
    expect(output.api_call.idempotency_key).toBe("wc-order-42");
    // Seeded map and legacy-key marker were persisted before the API call,
    // so a lost response retries the same key with the legacy invoice kept.
    expect(output.api_call.persisted_meta._satsloom_invoices).toEqual({
      "invoice-legacy": "800",
    });
    expect(output.api_call.persisted_meta._satsloom_legacy_key).toBe("1");
    // After checkout both invoices are known for the order.
    expect(output.state.meta._satsloom_invoices).toEqual({
      "invoice-legacy": "800",
      "invoice-new": "800",
    });

    writeFileSync(eventFile, JSON.stringify({
      event: "invoice.settled",
      simulation: false,
      data: { orderId: "42", invoiceId: "invoice-legacy", amountSats: "800" },
    }));
    const webhook = spawnSync("php", [harness, "webhook", stateFile, eventFile], { encoding: "utf8" });
    expect(webhook.status, webhook.stderr).toBe(0);
    expect(webhook.stdout).toContain("ok");
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as {
      paid: boolean;
      transaction_id: string;
      webhook_status: number;
    };
    expect(state.webhook_status).toBe(200);
    expect(state.paid).toBe(true);
    expect(state.transaction_id).toBe("invoice-legacy");
  });

  it("persists an incremented attempt before the API call after expiry", () => {
    dir = mkdtempSync(join(tmpdir(), "satsloom-woo-"));
    const stateFile = join(dir, "state.json");
    writeFileSync(stateFile, JSON.stringify({
      meta: {
        _satsloom_invoices: { "invoice-old": "800" },
        _satsloom_invoice_id: "invoice-old",
        _satsloom_amount_sats: "800",
        _satsloom_attempt: 1,
        _satsloom_expires_at: new Date(Date.now() - 60_000).toISOString(),
      },
      paid: false,
      notes: [],
    }));

    const processed = spawnSync("php", [harness, "process", stateFile], { encoding: "utf8" });
    expect(processed.status, processed.stderr).toBe(0);
    const output = JSON.parse(processed.stdout) as {
      api_call: {
        idempotency_key: string;
        persisted_meta: Record<string, unknown>;
      };
    };
    expect(output.api_call.idempotency_key).toBe("wc-order-42-2");
    // The increment was already on disk when the API was called, so a lost
    // response retries attempt 2 instead of minting another invoice.
    expect(output.api_call.persisted_meta._satsloom_attempt).toBe(2);
  });
});
