import { describe, expect, it } from "vitest";
import { cartLines, cartTotals, formatCartTotal, formatPrice, type StoreItem } from "./pos-cart";

const items: StoreItem[] = [
  { id: "coffee", name: "Coffee", currency: "sats", price: "2100", active: true },
  { id: "cake", name: "Cake", currency: "USD", price: "4.50", active: true },
  { id: "suya", name: "Suya", currency: "NGN", price: "1500.00", active: true },
];

describe("pos cart math", () => {
  it("builds lines only for chosen items, in item order", () => {
    const lines = cartLines(items, { cake: 2, coffee: 3 });
    expect(lines.map((line) => [line.name, line.quantity, line.lineTotal])).toEqual([
      ["Coffee", 3, "6300"],
      ["Cake", 2, "9.00"],
    ]);
  });

  it("totals per currency without float drift", () => {
    const lines = cartLines(items, { coffee: 2, cake: 3, suya: 3 });
    expect(cartTotals(lines)).toEqual([
      { currency: "sats", amount: "4200" },
      { currency: "USD", amount: "13.50" },
      { currency: "NGN", amount: "4500.00" },
    ]);
    expect(formatCartTotal(lines)).toBe("4,200 sats + $13.50 + ₦4,500.00");
  });

  it("formats single prices in merchant words", () => {
    expect(formatPrice("sats", "2100")).toBe("2,100 sats");
    expect(formatPrice("USD", "4.50")).toBe("$4.50");
    expect(formatPrice("NGN", "3500.00")).toBe("₦3,500.00");
  });
});
