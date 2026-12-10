import { sha256 } from "@noble/hashes/sha2";
import { Buffer } from "buffer";

/** Browser stand-in for the `crypto` import in the Tachi SDK. SHA-256 only. */
export function createHash(algorithm: string) {
  if (algorithm !== "sha256") throw new Error(`Unsupported hash ${algorithm}`);
  const parts: Uint8Array[] = [];
  return {
    update(data: Uint8Array | string) {
      parts.push(typeof data === "string" ? new TextEncoder().encode(data) : data);
      return this;
    },
    digest(encoding?: "hex") {
      const length = parts.reduce((sum, part) => sum + part.length, 0);
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
      }
      const out = sha256(bytes);
      if (encoding === "hex") return Buffer.from(out).toString("hex");
      return Buffer.from(out);
    },
  };
}
