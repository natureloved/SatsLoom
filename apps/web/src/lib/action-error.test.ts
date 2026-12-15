import { describe, expect, it } from "vitest";
import { friendlyActionError } from "./action-error";

describe("friendlyActionError", () => {
  it("names the operator token fix for the admin 401", () => {
    const text = friendlyActionError(new Error("A valid administrative Bearer token is required"));
    expect(text).toContain("Operator token needed");
    expect(text).toContain("tap Save");
    expect(text).not.toContain("Bearer");
  });

  it("explains a disabled admin API without raw protocol text", () => {
    const text = friendlyActionError(new Error("Administrative API is disabled: configure SATSLOOM_ADMIN_TOKEN"));
    expect(text).toContain("no operator token configured");
  });

  it("maps network failures to a retry message", () => {
    expect(friendlyActionError(new TypeError("Failed to fetch"))).toContain("Could not reach the store API");
  });

  it("maps a timeout to refresh-and-retry guidance that names retry safety", () => {
    const text = friendlyActionError(new Error("Request timed out after 120 seconds."));
    expect(text).toContain("refresh this page to check");
    expect(text).toContain("reuses the same vault");
  });

  it("passes plain server messages through unchanged", () => {
    expect(friendlyActionError(new Error("That public key is not 64 hex characters."))).toBe(
      "That public key is not 64 hex characters.",
    );
  });
});
