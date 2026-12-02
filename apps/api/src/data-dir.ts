import { dirname, resolve } from "node:path";

/**
 * The one directory all server-persisted state defaults under.
 *
 * The main store file (SATSLOOM_DATA_FILE) is the anchor: a deployment that
 * points the store at a persistent volume gets the Tachi vaults, fund jobs
 * and payment records on the same volume with no extra variables, instead
 * of silently dropping them in a working-directory `.data/` that vanishes
 * on container restart. Explicit per-path env overrides still win.
 *
 * Precedence: SATSLOOM_DATA_DIR > dirname(SATSLOOM_DATA_FILE) > ./.data.
 * The last branch preserves the historic local default (the server is
 * started from the repo, so `.data` is apps/api/.data).
 */
export function satsloomDataDir(): string {
  const configured = process.env.SATSLOOM_DATA_DIR?.trim();
  if (configured) return resolve(configured);
  const storeFile = process.env.SATSLOOM_DATA_FILE?.trim();
  if (storeFile) return dirname(resolve(storeFile));
  return resolve(process.cwd(), ".data");
}
