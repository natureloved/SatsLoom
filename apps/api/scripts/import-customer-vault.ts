/**
 * One-time setup: imports the experiment customer vault (created 2026-11-28
 * for the instant-payment signet experiment) into the API's persisted
 * customer vault record, so the server restores it on start.
 *
 * Reads CUSTOMER_MNEMONIC from ../../.customer-vault-env (mode 600, never
 * printed) and writes apps/api/.data/tachi-customer-vault.json (mode 600).
 * The derived address must equal the experiment vault's P2TR, or the import
 * refuses.
 *
 * Run once, from apps/api:
 *   npx tsx scripts/import-customer-vault.ts
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { importCustomerVault, CUSTOMER_VAULT_ADDRESS } from "../src/tachi-customer-vault.ts";

function readEnvValue(path: string, key: string): string | undefined {
  if (!existsSync(path)) return undefined;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    if (trimmed.slice(0, eq).trim() !== key) continue;
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    return value;
  }
  return undefined;
}

async function main(): Promise<void> {
  const envPath = resolve(process.cwd(), "..", "..", "..", ".customer-vault-env");
  const mnemonic = readEnvValue(envPath, "CUSTOMER_MNEMONIC");
  if (!mnemonic) {
    console.error(`No CUSTOMER_MNEMONIC in ${envPath}; nothing imported.`);
    process.exitCode = 1;
    return;
  }
  const vault = await importCustomerVault(mnemonic);
  console.log(JSON.stringify({
    status: "CUSTOMER_VAULT_IMPORTED",
    vaultAddress: vault.vaultAddress,
    expected: CUSTOMER_VAULT_ADDRESS,
    network: vault.network,
    record: "apps/api/.data/tachi-customer-vault.json (mode 600)",
    next: "POST /api/tachi/customer-vault/top-up to fund it for one payment",
  }, null, 2));
}

main().catch((error) => {
  console.error("Import failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
