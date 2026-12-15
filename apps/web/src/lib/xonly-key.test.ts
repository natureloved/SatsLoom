import { describe, expect, it } from "vitest";
import { xOnlyKeyProblem } from "./xonly-key";

const VAULT_ADDRESS = "tb1pvntu00a2n4450mttxygd2n82hrwjxpnej4s3uwgealmp130hfsqqxrxtxf";
const X_ONLY = "d581fae4" + "ab".repeat(28);

describe("xOnlyKeyProblem", () => {
  it("names a pasted vault address specifically", () => {
    expect(xOnlyKeyProblem(VAULT_ADDRESS)).toBe(
      "That is a vault address. Paste the 64-character x-only public key instead.",
    );
    expect(xOnlyKeyProblem(`  ${VAULT_ADDRESS.toUpperCase()}  `)).toContain("vault address");
    expect(xOnlyKeyProblem("bc1pvntu00a2n4450mttxygd2n82hrwjxpnej4s3uwgealmp130hfsqqxrxtxf")).toContain("vault address");
  });

  it("accepts a 64-character hex x-only key", () => {
    expect(X_ONLY).toHaveLength(64);
    expect(xOnlyKeyProblem(X_ONLY)).toBeNull();
    expect(xOnlyKeyProblem(X_ONLY.toUpperCase())).toBeNull();
  });

  it("rejects other wrong formats with the format guidance", () => {
    expect(xOnlyKeyProblem("")).toContain("64-character");
    expect(xOnlyKeyProblem("d581fae4")).toContain("64-character");
    expect(xOnlyKeyProblem("z".repeat(64))).toContain("64-character");
  });
});
