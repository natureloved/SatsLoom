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

  it("aborts a hung request at timeoutMs instead of spinning forever", async () => {
    // A waking free-tier host can hold the request open; the caller must get
    // a bounded, named failure rather than an endless pending promise.
    const fetchMock = vi.fn((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("The operation was aborted.", "AbortError")),
        );
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(apiFetch("/api/tachi/merchant-vault", { method: "POST", body: "{}", timeoutMs: 20 }))
      .rejects.toThrow("Request timed out");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not time out a request that answers in time", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(apiFetch("/api/health", { timeoutMs: 5_000 })).resolves.toEqual({ data: { ok: true } });
  });
});
