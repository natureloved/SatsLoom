import { describe, expect, it } from "vitest";
import { app } from "./server.js";
import { buildInvoiceCsv, csvCell } from "./invoice-csv.ts";

describe("invoice CSV export", () => {
  it("escapes quotes, commas and newlines per RFC 4180", () => {
    expect(csvCell('Coffee, "large"')).toBe('"Coffee, ""large"""');
    expect(csvCell("line one\nline two")).toBe('"line one\nline two"');
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell(undefined)).toBe("");
  });

  it("neutralises spreadsheet formula injection", () => {
    expect(csvCell("=2+2")).toBe("'=2+2");
    expect(csvCell("+SUM(A1:A9)")).toBe("'+SUM(A1:A9)");
    expect(csvCell("@cmd")).toBe("'@cmd");
    expect(csvCell("-2+3")).toBe("'-2+3");
  });

  it("builds a header plus one CRLF row per invoice", () => {
    const csv = buildInvoiceCsv([{
      id: "inv-1",
      createdAt: "2026-12-15T10:00:00.000Z",
      expiresAt: "2026-12-15T10:15:00.000Z",
      status: "Settled",
      sandbox: false,
      amountSats: "5000",
      amountReceivedSats: "5000",
      memo: "Barbing, trim",
      orderId: "1042",
      buyerEmail: "ada@example.com",
      paymentRails: "tachi-pay-instant",
      paymentReferences: "abc123",
      explorerUrls: "https://signet.tachibtcscan.com/tx/abc123",
    }]);
    const lines = csv.split("\r\n");
    expect(lines[0]).toContain("invoice_id,created_at");
    expect(lines[1]).toContain('"Barbing, trim"');
    expect(lines[1]).toContain(",live,5000,5000,0,,sats,,");
    expect(lines[0]).toContain("excess_sats,payment_exceptions");
    expect(csv.endsWith("\r\n")).toBe(true);
  });

  it("serves the export over HTTP with a download filename", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/invoices",
      payload: { amountSats: "2100", memo: "CSV, export check", orderId: "csv-1", buyerEmail: "ada@example.com" },
    });
    expect(created.statusCode).toBe(200);
    const id = created.json().data.id;

    const exported = await app.inject({ method: "GET", url: "/api/invoices/export.csv?books=all" });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers["content-type"]).toContain("text/csv");
    expect(exported.headers["content-disposition"]).toContain("satsloom-invoices.csv");
    expect(exported.body).toContain("invoice_id,created_at");
    expect(exported.body).toContain(id);
    expect(exported.body).toContain('"CSV, export check"');
    expect(exported.body).toContain("ada@example.com");
    // The checkout token hash / token must never ride an export.
    expect(exported.body).not.toContain(created.json().data.checkoutToken);
  });

  it("filters by date range and rejects a bad range", async () => {
    const future = await app.inject({
      method: "GET",
      url: "/api/invoices/export.csv?books=all&from=2999-01-01T00:00:00.000Z",
    });
    expect(future.statusCode).toBe(200);
    expect(future.body.trim().split("\r\n")).toHaveLength(1);

    const bad = await app.inject({ method: "GET", url: "/api/invoices/export.csv?from=not-a-date" });
    expect(bad.statusCode).toBe(400);
  });
});
