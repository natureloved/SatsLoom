import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { satsloomDataDir } from "./data-dir.ts";

/**
 * Optional Postgres durability for Render's free web service.
 *
 * The free instance has no disk that survives sleep. Local dev keeps writing
 * the JSON file and the vault files under the data directory. When
 * DATABASE_URL is set (and this is not a test), those same JSON files are
 * mirrored into Postgres and written back to the data directory before the
 * store loads and before pay-to-vault watchers resume.
 *
 * Schema is created on startup. There is no separate migration command.
 */

export type QueryFn = (text: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;

export const SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS satsloom_documents (
  key text PRIMARY KEY,
  body jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

export const UPSERT_SQL = `INSERT INTO satsloom_documents (key, body, updated_at)
VALUES ($1, $2::jsonb, now())
ON CONFLICT (key) DO UPDATE SET body = EXCLUDED.body, updated_at = now()`;

export const SELECT_SQL = `SELECT key, body FROM satsloom_documents`;

export const DELETE_STALE_SQL = `DELETE FROM satsloom_documents WHERE key LIKE 'dir:%' AND NOT (key = ANY($1::text[]))`;

/** Tests always use the JSON file. A stray DATABASE_URL must not redirect them. */
export function databaseUrl(): string | null {
  if (process.env.NODE_ENV === "test") return null;
  const url = process.env.DATABASE_URL?.trim();
  return url ? url : null;
}

/**
 * Always verify the server certificate. Neon chains to a public CA. For a
 * provider with its own CA (Supabase), put its PEM in DATABASE_CA_CERT.
 */
export function sslOption(connectionString: string): false | { rejectUnauthorized: true; ca?: string } | undefined {
  if (/sslmode=disable/i.test(connectionString)) return false;
  if (/@(localhost|127\.0\.0\.1)([:/?]|$)/.test(connectionString)) return undefined;
  const ca = process.env.DATABASE_CA_CERT?.replace(/\\n/g, "\n").trim();
  return { rejectUnauthorized: true, ...(ca ? { ca } : {}) };
}

export type CollectedDocuments = {
  documents: Map<string, unknown>;
  /** Keys for files that exist but could not be parsed. Sync must not delete these. */
  skippedKeys: string[];
};

/** JSON files under the data directory, keyed so they can round-trip through Postgres. */
export function collectDocuments(root: string): Map<string, unknown> {
  return collectDocumentsDetailed(root).documents;
}

export function collectDocumentsDetailed(root: string): CollectedDocuments {
  const documents = new Map<string, unknown>();
  const skippedKeys: string[] = [];
  if (!existsSync(root)) return { documents, skippedKeys };
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile() || entry.name.includes(".tmp")) continue;
      const rel = relative(root, full).split("\\").join("/");
      if (!rel || rel.startsWith("..") || rel.startsWith("/")) continue;
      try {
        documents.set(`dir:${rel}`, JSON.parse(readFileSync(full, "utf8")) as unknown);
      } catch (error) {
        skippedKeys.push(`dir:${rel}`);
        console.error(`[durable] skipping non-JSON file ${rel}:`, error instanceof Error ? error.message : String(error));
      }
    }
  };
  walk(root);
  return { documents, skippedKeys };
}

export function materializeDocuments(root: string, documents: Map<string, unknown>): void {
  mkdirSync(root, { recursive: true });
  try { chmodSync(root, 0o700); } catch { /* the directory may already be owned with a stricter mode */ }
  for (const [key, body] of documents) {
    if (!key.startsWith("dir:")) continue;
    const rel = key.slice("dir:".length);
    if (!rel || rel.includes("..") || rel.startsWith("/")) continue;
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `${JSON.stringify(body, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  }
}

/**
 * node-postgres lets sslmode in the URL replace the ssl object, which would
 * drop our CA. Strip it so sslOption is the single source of truth.
 */
export function withoutSslMode(connectionString: string): string {
  const url = new URL(connectionString);
  url.searchParams.delete("sslmode");
  return url.toString();
}

export async function ensureDocumentSchema(query: QueryFn): Promise<void> {
  await query(SCHEMA_SQL);
}

export async function syncDirectory(query: QueryFn, root: string): Promise<void> {
  const { documents, skippedKeys } = collectDocumentsDetailed(root);
  // An empty directory is a failed hydrate or a wiped disk, never a real
  // state. Mirroring it would delete every saved document.
  if (documents.size === 0) return;
  for (const [key, body] of documents) {
    await query(UPSERT_SQL, [key, JSON.stringify(body)]);
  }
  // A skipped corrupt file is still on disk. Deleting its Postgres row
  // would drop the last good copy of that record.
  await query(DELETE_STALE_SQL, [[...documents.keys(), ...skippedKeys]]);
}

export async function hydrateDirectory(query: QueryFn, root: string): Promise<number> {
  await ensureDocumentSchema(query);
  const result = await query(SELECT_SQL);
  const documents = new Map<string, unknown>();
  for (const row of result.rows) {
    const key = String(row.key ?? "");
    let body = row.body;
    if (typeof body === "string") {
      try { body = JSON.parse(body) as unknown; } catch { continue; }
    }
    if (key) documents.set(key, body);
  }
  materializeDocuments(root, documents);
  return documents.size;
}

type PoolClient = { query: QueryFn; release: (error?: Error) => void };
type DurablePool = { query: QueryFn; connect: () => Promise<PoolClient>; end: () => Promise<void> };
let pool: DurablePool | null = null;
let syncEnabled = false;
let timer: NodeJS.Timeout | null = null;
let chain: Promise<void> = Promise.resolve();

async function getPool(): Promise<DurablePool> {
  if (pool) return pool;
  const url = databaseUrl();
  if (!url) throw new Error("DATABASE_URL is not set");
  const mod = await import("pg") as {
    Pool?: new (config: object) => DurablePool;
    default?: { Pool?: new (config: object) => DurablePool };
  };
  const Pool = mod.Pool ?? mod.default?.Pool;
  if (!Pool) throw new Error("pg.Pool is not available");
  pool = new Pool({
    connectionString: withoutSslMode(url),
    max: 1,
    ssl: sslOption(url),
    connectionTimeoutMillis: 10_000,
  });
  return pool;
}

/** Create the table if needed and write saved JSON files back onto the data directory. */
export async function hydrateDurableFiles(): Promise<void> {
  if (!databaseUrl()) return;
  const client = await getPool();
  await hydrateDirectory(client.query.bind(client), satsloomDataDir());
  syncEnabled = true;
}

async function runSync(): Promise<void> {
  const client = await (await getPool()).connect();
  const query = client.query.bind(client) as QueryFn;
  try {
    await query("BEGIN");
    await syncDirectory(query, satsloomDataDir());
    await query("COMMIT");
    client.release();
  } catch (error) {
    await query("ROLLBACK").catch(() => undefined);
    client.release(error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
}

let failedSyncs = 0;
/** For readiness: how many syncs in a row have failed. */
export function durableSyncFailures(): number {
  return failedSyncs;
}

/** Debounced upload of the data directory. No-op without DATABASE_URL. */
export function scheduleDurableSync(): void {
  if (!databaseUrl() || !syncEnabled) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    chain = chain.then(() => runSync()).then(() => { failedSyncs = 0; }).catch((error) => {
      failedSyncs += 1;
      console.error("[durable] sync failed:", error instanceof Error ? error.message : String(error));
      // Local files still hold the change; try again with backoff.
      const retry = setTimeout(scheduleDurableSync, Math.min(60_000, 1_000 * 2 ** Math.min(failedSyncs, 6)));
      retry.unref?.();
    });
  }, 200);
}

/** Upload the data directory now. Called on shutdown so a sleeping host does not drop the last write. */
export async function flushDurableSync(): Promise<void> {
  if (!databaseUrl() || !syncEnabled) return;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  const flushed = chain.then(() => runSync());
  chain = flushed.catch(() => undefined);
  await flushed;
}

/**
 * Bounded persistence probe for the readiness endpoint. Liveness
 * (/api/health) must never wait on the database; readiness may, briefly.
 */
export async function pingDurableSync(timeoutMs = 1_500): Promise<{ configured: boolean; reachable: boolean; detail?: string }> {
  if (!databaseUrl()) return { configured: false, reachable: false, detail: "DATABASE_URL is not set" };
  try {
    const client = await getPool();
    await Promise.race([
      client.query("SELECT 1"),
      new Promise((_, reject) => setTimeout(() => reject(new Error("persistence probe timed out")), timeoutMs)),
    ]);
    if (failedSyncs > 0) {
      return { configured: true, reachable: false, detail: `${failedSyncs} consecutive persistence syncs failed` };
    }
    return { configured: true, reachable: true };
  } catch (error) {
    return { configured: true, reachable: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

/** Test hook. Production code never swaps the pool. */
export function resetDurableSyncForTests(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  chain = Promise.resolve();
  syncEnabled = false;
  failedSyncs = 0;
  pool = null;
}
