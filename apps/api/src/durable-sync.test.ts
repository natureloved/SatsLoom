import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DELETE_STALE_SQL,
  SCHEMA_SQL,
  collectDocuments,
  databaseUrl,
  hydrateDirectory,
  materializeDocuments,
  sslOption,
  syncDirectory,
  type QueryFn,
} from "./durable-sync.ts";

class MemoryPostgres {
  rows = new Map<string, unknown>();
  readonly query: QueryFn = async (text, params = []) => {
    if (text === SCHEMA_SQL) return { rows: [] };
    if (text.startsWith("INSERT INTO satsloom_documents")) {
      const key = String(params[0]);
      const raw = params[1];
      this.rows.set(key, typeof raw === "string" ? JSON.parse(raw) as unknown : raw);
      return { rows: [] };
    }
    if (text === "SELECT key, body FROM satsloom_documents") {
      return { rows: [...this.rows].map(([key, body]) => ({ key, body })) };
    }
    if (text === DELETE_STALE_SQL) {
      const keep = new Set((params[0] as string[]) ?? []);
      for (const key of [...this.rows.keys()]) {
        if (key.startsWith("dir:") && !keep.has(key)) this.rows.delete(key);
      }
      return { rows: [] };
    }
    throw new Error(`unexpected SQL: ${text}`);
  };
}

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("durable documents", () => {
  it("does not select Postgres during tests, even if DATABASE_URL is set", () => {
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgres://example";
    expect(databaseUrl()).toBeNull();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  });

  it("requires TLS for hosted Postgres and not for localhost", () => {
    expect(sslOption("postgres://user:pass@ep-example.neon.tech/satsloom?sslmode=require")).toEqual({ rejectUnauthorized: false });
    expect(sslOption("postgresql://postgres:pass@db.example.supabase.co:6543/postgres")).toEqual({ rejectUnauthorized: false });
    expect(sslOption("postgres://satsloom:satsloom@127.0.0.1:5432/satsloom")).toBeUndefined();
    expect(sslOption("postgres://satsloom:satsloom@localhost/satsloom?sslmode=disable")).toBe(false);
  });

  it("round-trips the data directory through the document table and drops deleted files", async () => {
    const source = mkdtempSync(join(tmpdir(), "satsloom-durable-src-"));
    const restored = mkdtempSync(join(tmpdir(), "satsloom-durable-dst-"));
    directories.push(source, restored);
    materializeDocuments(source, new Map([
      ["dir:satsloom.json", { aggregates: { "inv-1": { invoice: { id: "inv-1" } } } }],
      ["dir:tachi-pay-vault-payments/pay-1.json", { version: 1, payment: { id: "pay-1", status: "watching", invoiceId: "inv-1" } }],
    ]));
    const db = new MemoryPostgres();
    await syncDirectory(db.query, source);
    expect(db.rows.has("dir:tachi-pay-vault-payments/pay-1.json")).toBe(true);

    rmSync(join(source, "tachi-pay-vault-payments"), { recursive: true, force: true });
    await syncDirectory(db.query, source);
    expect(db.rows.has("dir:tachi-pay-vault-payments/pay-1.json")).toBe(false);

    const count = await hydrateDirectory(db.query, restored);
    expect(count).toBe(1);
    const store = JSON.parse(readFileSync(join(restored, "satsloom.json"), "utf8")) as { aggregates: { "inv-1": { invoice: { id: string } } } };
    expect(store.aggregates["inv-1"].invoice.id).toBe("inv-1");
    expect(collectDocuments(restored).size).toBe(1);
  });
});
