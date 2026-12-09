/** Merchant-facing status. The API keeps New / Processing / Settled internally. */
export function paymentLabel(status: string | undefined): string {
  switch (status) {
    case "Settled":
      return "Paid";
    case "New":
    case "Processing":
      return "Waiting for payment";
    case "Expired":
      return "Expired";
    case "Refunded":
      return "Refunded";
    case "Invalid":
      return "Could not complete";
    default:
      return status || "Waiting for payment";
  }
}

export function formatSats(value: string | number | undefined): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return "0";
  return Math.round(n).toLocaleString("en-US");
}
