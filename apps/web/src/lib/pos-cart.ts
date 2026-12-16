import { formatFiat, formatSats } from "./payment-label";

export type ItemCurrency = "sats" | "USD" | "NGN";

export type StoreItem = {
  id: string;
  name: string;
  currency: ItemCurrency;
  /** Sats, or fiat major units (`10.00`). */
  price: string;
  active: boolean;
};

export type CartLine = {
  itemId: string;
  name: string;
  currency: ItemCurrency;
  unitPrice: string;
  quantity: number;
  lineTotal: string;
};

/** "2,100 sats" / "$4.50" / "₦3,500.00" — one price, merchant words. */
export function formatPrice(currency: ItemCurrency, amount: string): string {
  return currency === "sats" ? `${formatSats(amount)} sats` : formatFiat(currency, amount);
}

/** Exact minor-unit math, mirroring the server's cart total. */
function toMinor(currency: ItemCurrency, amount: string): bigint {
  if (currency === "sats") return BigInt(amount || "0");
  const [whole, frac = ""] = amount.split(".");
  return BigInt(whole || "0") * 100n + BigInt((frac + "00").slice(0, 2));
}

function fromMinor(currency: ItemCurrency, minor: bigint): string {
  if (currency === "sats") return minor.toString();
  return `${minor / 100n}.${String(minor % 100n).padStart(2, "0")}`;
}

export function cartLines(items: StoreItem[], quantities: Record<string, number>): CartLine[] {
  const lines: CartLine[] = [];
  for (const item of items) {
    const quantity = quantities[item.id] ?? 0;
    if (quantity <= 0) continue;
    lines.push({
      itemId: item.id,
      name: item.name,
      currency: item.currency,
      unitPrice: item.price,
      quantity,
      lineTotal: fromMinor(item.currency, toMinor(item.currency, item.price) * BigInt(quantity)),
    });
  }
  return lines;
}

export function cartTotals(lines: CartLine[]): Array<{ currency: ItemCurrency; amount: string }> {
  const order: ItemCurrency[] = [];
  const sums = new Map<ItemCurrency, bigint>();
  for (const line of lines) {
    if (!sums.has(line.currency)) order.push(line.currency);
    sums.set(line.currency, (sums.get(line.currency) ?? 0n) + toMinor(line.currency, line.lineTotal));
  }
  return order.map((currency) => ({ currency, amount: fromMinor(currency, sums.get(currency)!) }));
}

/** "4,200 sats + $5.00" — the cart total before the server locks it. */
export function formatCartTotal(lines: CartLine[]): string {
  return cartTotals(lines)
    .map((total) => formatPrice(total.currency, total.amount))
    .join(" + ");
}
