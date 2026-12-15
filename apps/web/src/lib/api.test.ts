import { afterEach, describe, expect, it, vi } from "vitest";
import { apiFetch, isHeaderSafeCredential } from "./api";

afterEach(() => vi.restoreAllMocks());

describe("header-safe credentials", () => {
  it("accepts printable ASCII tokens and rejects snippets or non-Latin-1 text", () => {
    expect(isHeaderSafeCredential("sl_live_1234567890abcdef")).toBe(true);
    expect(isHeaderSafeCredential('<script data-key="sl_live_…">')).toBe(false);
    expect(isHeaderSafeCredential("₦1,500")).toBe(false);
    expect(isHeaderSafeCredential("token😀")).toBe(false);
  });

  it("turns an unsafe header into a friendly error without calling fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(apiFetch("/api/invoices", {
      headers: { authorization: "Bearer <script data-key=\"sl_live_…\">" },
    })).rejects.toThrow("Paste only the credential itself");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
