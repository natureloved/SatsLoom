import { describe, expect, it } from "vitest";
import {
  amountToPaySats,
  checkoutExceptionNotices,
  exceptionPaymentLabel,
  merchantExceptionNotices,
} from "./payment-exception";

const partial = {
  merchantStatus: "Processing",
  amountSats: "10000",
  amountReceivedSats: "4000",
  amountRemainingSats: "6000",
  excessSats: "0",
  paymentExceptions: ["partial"],
};

describe("payment exception copy", () => {
  it("tells a partial payer exactly what remains and charges only the remainder", () => {
    expect(amountToPaySats(partial)).toBe("6000");
    expect(exceptionPaymentLabel(partial)).toBe("Partially paid");
    const [notice] = checkoutExceptionNotices(partial);
    expect(notice.heading).toBe("Partial payment received");
    expect(notice.body).toContain("4,000 sats received");
    expect(notice.body).toContain("Send 6,000 more sats");
  });

  it("warns an expired partial payer not to send more", () => {
    const expired = { ...partial, merchantStatus: "Invalid" };
    expect(exceptionPaymentLabel(expired)).toBe("Partially paid · expired");
    expect(checkoutExceptionNotices(expired)[0].body).toContain("Do not send more");
    expect(merchantExceptionNotices(expired)[0].body).toContain("refund the customer");
  });

  it("records overpaid and late on the receipt label and notices", () => {
    const settled = {
      merchantStatus: "Settled",
      amountSats: "10000",
      amountReceivedSats: "12500",
      amountRemainingSats: "0",
      excessSats: "2500",
      paymentExceptions: ["overpaid", "late"],
    };
    expect(exceptionPaymentLabel(settled)).toBe("Paid · overpaid · late");
    const notices = checkoutExceptionNotices(settled);
    expect(notices.map((notice) => notice.kind)).toEqual(["overpaid", "late"]);
    expect(notices[0].body).toContain("2,500 sats more");
    expect(merchantExceptionNotices(settled)[0].body).toContain("CSV export");
  });

  it("stays silent for a plain invoice", () => {
    const plain = { merchantStatus: "New", amountSats: "10000", paymentExceptions: [] };
    expect(amountToPaySats(plain)).toBe("10000");
    expect(exceptionPaymentLabel(plain)).toBe("Waiting for payment");
    expect(checkoutExceptionNotices(plain)).toEqual([]);
    expect(merchantExceptionNotices(plain)).toEqual([]);
  });
});
