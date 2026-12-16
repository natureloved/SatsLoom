import type { TachiCredit } from "@satsloom/domain";
import { TachiSdkAdapter } from "@satsloom/tachi-adapter";
import { getMerchantVault, getMerchantVaultRuntime } from "./tachi-merchant-vault.ts";

/**
 * Merchant withdrawals.
 *
 * A 64-character x-only key is a Tachi transfer. When the merchant holds the
 * key, the server prepares the unsigned transfer and the browser signs it.
 * The demo vault still signs on the server, because this process holds that key.
 *
 * A Bitcoin address is not a Tachi transfer output. Instant-payment VTXOs are
 * ledger balances owned by the x-only key. The SDK can unilaterally exit a
 * vault's on-chain deposit after 1,008 blocks, and that spends the deposit,
 * not this balance. This route does not broadcast that exit.
 */

export const ONCHAIN_PAYOUT_NOTE =
  "Nothing was broadcast. This balance moves by a Tachi transfer to a 64-character public key, which you sign. A Bitcoin address is not that transfer. Unilateral exit of a vault deposit waits 1,008 blocks and spends the deposit, not this balance.";

export const MAINNET_PAYOUT_NOTE =
  "Nothing was broadcast. That is a mainnet address. SatsLoom withdraws on signet only, and it does not send on-chain withdrawals.";

export const NO_CREDIT_NOTE =
  "Nothing was sent. The spendable balance does not cover that amount plus the network fee. Receive another payment or top the vault up, then try again.";

export const DUST_CHANGE_SATS = 1000n;

/**
 * Coin selection against the actual daemon fee estimate. Callers fetch the
 * estimate first, then run selection + reservation synchronously with that
 * fee, and lock the same fee into the transfer — so the dust check here is
 * the same arithmetic the adapter and prepare paths enforce. A set is only
 * returned when it covers amount + fee and leaves change of exactly 0 or
 * at least the dust floor; otherwise null (total below amount + fee, or
 * every covering set would leave dust change). Selection prefers one
 * best-fit VTXO, then combines smallest first (consolidating dust).
 */
/**
 * One VTXO, one candidate. Every registered deposit is recorded as a
 * spendable extra credit, and the largest deposit of a settled invoice
 * is also its recorded tachiCredit, so merged candidate lists carry that
 * VTXO twice; without dedupe, selection could spend it twice on paper.
 * First occurrence wins (callers list recorded credits before extras).
 */
export function dedupeCredits(credits: TachiCredit[]): TachiCredit[] {
  const byId = new Map<string, TachiCredit>();
  for (const credit of credits) {
    if (!byId.has(credit.vtxoId)) byId.set(credit.vtxoId, credit);
  }
  return [...byId.values()];
}

export function selectCredits(
  credits: TachiCredit[],
  amountSats: bigint,
  feeSats: bigint,
  preferredVtxoId?: string,
): TachiCredit[] | null {
  if (feeSats <= 0n) return null;
  const usable = dedupeCredits(credits).filter((credit) => {
    // Both settlement rails mint VTXOs owned by the merchant key: an
    // instant transfer output, and a registered pay-to-vault deposit.
    // Either can fund a payout or refund transfer.
    if (credit.rail !== "tachi-pay-instant" && credit.rail !== "tachi-pay-vault") return false;
    try { return BigInt(credit.amountSats) > 0n; } catch { return false; }
  });
  const total = usable.reduce((sum, credit) => sum + BigInt(credit.amountSats), 0n);
  const target = amountSats + feeSats;
  if (total < target) return null;
  const byAmount = [...usable].sort((a, b) => {
    const left = BigInt(a.amountSats); const right = BigInt(b.amountSats);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const changeOk = (sum: bigint) => {
    const change = sum - amountSats - feeSats;
    return change === 0n || change >= DUST_CHANGE_SATS;
  };
  const acceptable = (sum: bigint) => sum >= target && changeOk(sum);
  // Preferred (recorded) VTXO first: alone if it covers, else combined
  // with the smallest others — the refund case where the recorded VTXO
  // holds exactly the invoice amount and cannot fund the fee alone.
  const preferred = preferredVtxoId ? usable.find((credit) => credit.vtxoId === preferredVtxoId) : undefined;
  if (preferred) {
    if (acceptable(BigInt(preferred.amountSats))) return [preferred];
    const selected = [preferred];
    let sum = BigInt(preferred.amountSats);
    for (const credit of byAmount) {
      if (acceptable(sum)) break;
      if (credit.vtxoId === preferred.vtxoId) continue;
      selected.push(credit);
      sum += BigInt(credit.amountSats);
    }
    return acceptable(sum) ? selected : null;
  }
  const single = byAmount.find((credit) => acceptable(BigInt(credit.amountSats)));
  if (single) return [single];
  const selected: TachiCredit[] = [];
  let sum = 0n;
  for (const credit of byAmount) {
    if (acceptable(sum)) break;
    selected.push(credit);
    sum += BigInt(credit.amountSats);
  }
  return acceptable(sum) ? selected : null;
}

export type DestinationKind = "x-only" | "signet-address" | "mainnet-address" | "invalid";

export function classifyDestination(value: string): DestinationKind {
  const trimmed = value.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return "x-only";
  if (/^tb1[a-z0-9]{20,90}$/i.test(trimmed)) return "signet-address";
  if (/^(bc1|bcrt1|[13])[a-zA-Z0-9]{20,90}$/.test(trimmed)) return "mainnet-address";
  return "invalid";
}

export type PayoutExecution = {
  transferHash: string;
  explorerUrl?: string;
  feeSats: string;
  recipientVtxoId?: string;
  changeVtxoId?: string | null;
  changeVout?: number | null;
  changeSats?: string;
  inputVtxoId: string;
};

export type PayoutExecutor = (input: { amountSats: bigint; destination: string }) => Promise<PayoutExecution>;

let executor: PayoutExecutor | null = null;

export function setMerchantPayoutExecutor(next: PayoutExecutor | null): void {
  executor = next;
}

export function merchantPayoutExecutor(): PayoutExecutor | null {
  return executor;
}

export function pickCredit(credits: TachiCredit[], amountSats: bigint): TachiCredit | null {
  const fits = credits.filter((credit) => {
    try {
      return BigInt(credit.amountSats) >= amountSats;
    } catch {
      return false;
    }
  });
  fits.sort((a, b) => {
    const left = BigInt(a.amountSats);
    const right = BigInt(b.amountSats);
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  });
  return fits[0] ?? null;
}

export async function readVaultBalances(storeId?: string): Promise<{
  vaultAddress: string | null;
  spendableSats: bigint | null;
  lockedSats: bigint | null;
  readError?: string;
}> {
  const vault = getMerchantVault(storeId);
  if (!vault) return { vaultAddress: null, spendableSats: null, lockedSats: null };
  if (vault.custody === "merchant") {
    let spendableSats: bigint | null = null;
    let readError: string | undefined;
    if (process.env.NODE_ENV !== "test" && vault.xOnlyKey) {
      try {
        const adapter = new TachiSdkAdapter();
        const vtxos = await adapter.listOwnerVtxos(vault.xOnlyKey);
        spendableSats = vtxos.reduce((sum, vtxo) => sum + vtxo.amountSats, 0n);
      } catch (error) {
        readError = error instanceof Error ? error.message : String(error);
      }
    }
    return { vaultAddress: vault.keyAddress || null, spendableSats, lockedSats: null, readError };
  }
  const runtime = getMerchantVaultRuntime(storeId);
  if (!runtime) return { vaultAddress: vault.vaultAddress, spendableSats: null, lockedSats: null, readError: "The vault is saved but not loaded, so the balance could not be read." };
  let spendableSats: bigint | null = null;
  let lockedSats: bigint | null = null;
  let readError: string | undefined;
  try {
    const vtxos = await runtime.adapter.listUnspentVtxos(runtime.vaultId);
    spendableSats = vtxos.reduce((sum, vtxo) => sum + vtxo.amountSats, 0n);
  } catch (error) {
    readError = error instanceof Error ? error.message : String(error);
  }
  const listLocked = (runtime.adapter as { listVaultKeyVtxos?: (id: string) => Promise<Array<{ amountSats: bigint }>> }).listVaultKeyVtxos;
  if (typeof listLocked === "function") {
    try {
      const locked = await listLocked.call(runtime.adapter, runtime.vaultId);
      lockedSats = locked.reduce((sum, vtxo) => sum + vtxo.amountSats, 0n);
    } catch (error) {
      readError = readError ?? (error instanceof Error ? error.message : String(error));
    }
  }
  return { vaultAddress: vault.vaultAddress, spendableSats, lockedSats, readError };
}

export async function transferPayout(input: {
  storeId?: string;
  amountSats: bigint;
  destination: string;
  credits: TachiCredit[];
  /** Fee estimate fetched before selection; locked into the transfer. */
  feeSats: bigint;
}): Promise<PayoutExecution & { spentVtxoId: string; spentVtxoIds: string[]; change?: { vtxoId: string; fundingTxid: string; fundingVout: number; amountSats: string } }> {
  const runtime = getMerchantVaultRuntime(input.storeId);
  if (!runtime) throw new Error("Connect your vault in Settings before withdrawing.");
  const selected = selectCredits(input.credits, input.amountSats, input.feeSats);
  if (!selected) throw new Error(NO_CREDIT_NOTE);
  const result = await runtime.adapter.transferToXOnlyKey({
    vaultId: runtime.vaultId,
    recipientXOnlyHex: input.destination.toLowerCase(),
    amountSats: input.amountSats,
    feeSats: input.feeSats,
    inputs: selected.map((credit) => ({
      fundingTxid: credit.fundingTxid,
      fundingVout: credit.fundingVout,
      vtxoId: credit.vtxoId,
    })),
  });
  const feeSats = result.feeSats;
  const inputSats = selected.reduce((sum, credit) => sum + BigInt(credit.amountSats), 0n);
  const changeSats = inputSats - input.amountSats - feeSats;
  const change = result.changeVtxoId && result.changeVout != null && changeSats > 0n
    ? {
      vtxoId: result.changeVtxoId,
      fundingTxid: result.transferHash,
      fundingVout: result.changeVout,
      amountSats: changeSats.toString(),
    }
    : undefined;
  return {
    transferHash: result.transferHash,
    explorerUrl: runtime.adapter.getExplorerUrl(result.transferHash),
    feeSats: feeSats.toString(),
    recipientVtxoId: result.recipientVtxoId,
    changeVtxoId: result.changeVtxoId,
    changeVout: result.changeVout,
    changeSats: changeSats > 0n ? changeSats.toString() : undefined,
    inputVtxoId: selected[0].vtxoId,
    spentVtxoId: selected[0].vtxoId,
    spentVtxoIds: result.inputVtxoIds ?? selected.map((credit) => credit.vtxoId),
    change,
  };
}
