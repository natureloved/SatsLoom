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
  "Nothing was sent. No received instant payment is large enough, or its outpoint was not recorded. Pay-to-vault deposits sit on the vault address and are not withdrawn here. The network fee comes out of the payment, so a payment cannot be withdrawn in full.";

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

export async function readVaultBalances(): Promise<{
  vaultAddress: string | null;
  spendableSats: bigint | null;
  lockedSats: bigint | null;
  readError?: string;
}> {
  const vault = getMerchantVault();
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
  const runtime = getMerchantVaultRuntime();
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
  amountSats: bigint;
  destination: string;
  credits: TachiCredit[];
}): Promise<PayoutExecution & { spentVtxoId: string; change?: { vtxoId: string; fundingTxid: string; fundingVout: number; amountSats: string } }> {
  const runtime = getMerchantVaultRuntime();
  if (!runtime) throw new Error("Connect your vault in Settings before withdrawing.");
  const credit = pickCredit(input.credits, input.amountSats);
  if (!credit || credit.rail !== "tachi-pay-instant") throw new Error(NO_CREDIT_NOTE);
  const result = await runtime.adapter.transferToXOnlyKey({
    vaultId: runtime.vaultId,
    recipientXOnlyHex: input.destination.toLowerCase(),
    amountSats: input.amountSats,
    fundingTxid: credit.fundingTxid,
    fundingVout: credit.fundingVout,
    vtxoId: credit.vtxoId,
  });
  const feeSats = result.feeSats;
  const changeSats = BigInt(credit.amountSats) - input.amountSats - feeSats;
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
    inputVtxoId: credit.vtxoId,
    spentVtxoId: credit.vtxoId,
    change,
  };
}
