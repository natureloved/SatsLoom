/**
 * Merchant invoice CSV export (reporting). One row per invoice, payment
 * references joined into the row so the file opens cleanly in a
 * spreadsheet for bookkeeping. RFC 4180 quoting, CRLF line endings, and
 * a spreadsheet formula-injection guard: a cell starting with =, +, -,
 * @, tab or carriage return is prefixed with a single quote so a memo
 * like "=2+2" can never execute as a formula when the merchant opens
 * the export.
 */

export type InvoiceCsvRow = {
  id: string;
  createdAt: string;
  expiresAt: string;
  status: string;
  sandbox: boolean;
  amountSats: string;
  amountReceivedSats: string;
  excessSats?: string;
  paymentExceptions?: string;
  currency?: string;
  fiatAmount?: string;
  memo?: string;
  orderId?: string;
  buyerEmail?: string;
  paymentRails: string;
  paymentReferences: string;
  explorerUrls: string;
};

export const INVOICE_CSV_HEADER = [
  "invoice_id",
  "created_at",
  "expires_at",
  "status",
  "mode",
  "amount_sats",
  "amount_received_sats",
  "excess_sats",
  "payment_exceptions",
  "currency",
  "fiat_amount",
  "description",
  "order_id",
  "buyer_email",
  "payment_rails",
  "payment_references",
  "explorer_urls",
] as const;

export function csvCell(value: string | number | boolean | null | undefined): string {
  let text = value == null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) text = `"${text.replaceAll('"', '""')}"`;
  return text;
}

export function buildInvoiceCsv(rows: InvoiceCsvRow[]): string {
  const lines = [INVOICE_CSV_HEADER.join(",")];
  for (const row of rows) {
    lines.push([
      row.id,
      row.createdAt,
      row.expiresAt,
      row.status,
      row.sandbox ? "test" : "live",
      row.amountSats,
      row.amountReceivedSats,
      row.excessSats ?? "0",
      row.paymentExceptions ?? "",
      row.currency ?? "sats",
      row.fiatAmount ?? "",
      row.memo ?? "",
      row.orderId ?? "",
      row.buyerEmail ?? "",
      row.paymentRails,
      row.paymentReferences,
      row.explorerUrls,
    ].map(csvCell).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}
