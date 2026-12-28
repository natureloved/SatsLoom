import { afterEach, describe, expect, it } from "vitest";
import {
  issuePasswordReset,
  loginAccount,
  registerAccount,
  resetAccounts,
  resetPasswordWithCode,
  resolveSession,
} from "./accounts.ts";

const EMAIL = "reset@example.com";
const OLD = "old password 123";
const NEXT = "new password 456";

afterEach(() => resetAccounts());

describe("password reset codes", () => {
  it("changes the password once and signs every session out", async () => {
    const registered = await registerAccount({ email: EMAIL, password: OLD, storeName: "Shop" });
    if (!registered.ok) throw new Error(registered.error);
    const issued = issuePasswordReset(EMAIL)!;
    expect((await resetPasswordWithCode(issued.code, NEXT)).ok).toBe(true);
    expect(resolveSession(registered.sessionToken)).toBeNull();
    expect((await loginAccount({ email: EMAIL, password: OLD })).ok).toBe(false);
    expect((await loginAccount({ email: EMAIL, password: NEXT })).ok).toBe(true);
    expect((await resetPasswordWithCode(issued.code, OLD)).ok).toBe(false);
  });

  it("refuses unknown codes, weak passwords and replaced codes", async () => {
    await registerAccount({ email: EMAIL, password: OLD, storeName: "Shop" });
    expect(issuePasswordReset("nobody@example.com")).toBeNull();
    const first = issuePasswordReset(EMAIL)!;
    const second = issuePasswordReset(EMAIL)!;
    expect((await resetPasswordWithCode("nope", NEXT)).ok).toBe(false);
    expect((await resetPasswordWithCode(first.code, NEXT)).ok).toBe(false);
    expect((await resetPasswordWithCode(second.code, "short")).ok).toBe(false);
    expect((await resetPasswordWithCode(second.code, NEXT)).ok).toBe(true);
  });
});
