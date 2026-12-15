import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { StoreCurrency, TachiCredit } from "@satsloom/domain";
import { canonicalFiat, currentPrices, fiatToSats, priceForCurrency, seedRateCache, type BtcPrices } from "./rates.ts";
import {
  addExtraCredit,
  addMerchantPayout,
  bindVtxoReservation,
  claimMerchantPayoutSubmission,
  failMerchantPayoutSubmission,
  getMerchantPayout,
  PAYOUT_PREPARE_TTL_MS,
  releaseVtxoReservation,
  reserveVtxo,
  reservedVtxoIds,
  spentVtxoIds,
  updateMerchantPayout,
  createApiKey,
  createPaymentLink,
  disablePaymentLink,
  extraCredits,
  getPaymentLink,
  getStoreSettings,
  isApiScope,
  listApiKeys,
  listMerchantPayouts,
  listPaymentLinks,
  markVtxoSpent,
  rememberPrices,
  revokeApiKey,
  savedPrices,
  updateStoreSettings,
  type ApiScope,
  type MerchantPayout,
} from "./commerce.ts";
import { checkStoreKey, type KeyCheck } from "./commerce-auth.ts";
import {
  MAINNET_PAYOUT_NOTE,
  NO_CREDIT_NOTE,
  ONCHAIN_PAYOUT_NOTE,
  classifyDestination,
  merchantPayoutExecutor,
  selectCredits,
  readVaultBalances,
  transferPayout,
} from "./merchant-payout.ts";
import { estimateClientTransferFeeSats, prepareClientTransfer, submitClientTransfer } from "./payout-prepare.ts";
import { getMerchantVault, getMerchantVaultRuntime } from "./tachi-merchant-vault.ts";

export type IssuedInvoice = {
  error?: string;
  invoice?: { id: string; amountSats: bigint; [key: string]: unknown };
  checkoutToken?: string;
};

export type CommerceDeps = {
  envelope: (requestId: string, data: unknown, extra?: Record<string, unknown>) => Record<string, unknown>;
  demoMode: boolean;
  storeName: string;
  bearerToken: (request: any) => string | undefined;
  requireAdmin: (request: any, reply: any) => boolean;
  optionalText: (value: unknown, max: number) => string | undefined | null;
  optionalRedirect: (value: unknown) => string | undefined | null;
  validatedWebhookUrl: (value: string) => string | null;
  parseSats: (value: unknown) => bigint | null;
  issueInvoice: (body: any, options?: { sandbox?: boolean; paymentLinkId?: string }) => Promise<IssuedInvoice>;
  checkoutPath: (invoiceId: string, token: string) => string;
  pendingSats: () => bigint;
  instantCredits: () => TachiCredit[];
  redeliverWebhook: (id: string) => Promise<unknown | null>;
  publicWebhookLogs: () => unknown[];
  hasInvalidIdempotencyKey: (request: any) => boolean;
  withIdempotency: (
    scope: string,
    request: any,
    produce: () => Promise<{ status: number; body: unknown; remember?: boolean }>,
  ) => Promise<{ status: number; body: unknown; remember?: boolean }>;
};

function currencyOf(value: unknown): StoreCurrency | null {
  if (value === "sats" || value === "USD" || value === "NGN") return value;
  if (value === undefined || value === null || value === "") return null;
  return null;
}

function deny(reply: any, check: KeyCheck, envelope: CommerceDeps["envelope"], requestId: string): boolean {
  if (check.state !== "deny") return false;
  reply.code(check.status).send(envelope(requestId, null, { error: check.error }));
  return true;
}

function newPayout(partial: Omit<MerchantPayout, "id" | "createdAt" | "simulation"> & { simulation?: false }): MerchantPayout {
  return {
    ...partial,
    id: crypto.randomUUID(),
    simulation: false,
    createdAt: new Date().toISOString(),
  };
}

export function registerCommerceRoutes(app: FastifyInstance, deps: CommerceDeps): void {
  const saved = savedPrices();
  if (saved) seedRateCache(saved);

  const guard = (request: any, reply: any, routePath: string, required: boolean): boolean => {
    const check = checkStoreKey(deps.bearerToken(request), request.method, routePath, required);
    if (deny(reply, check, deps.envelope, request.id)) return false;
    if (check.state === "ok") request.storeKey = check.key;
    return true;
  };

  const operator = (request: any, reply: any): boolean => {
    if (deps.demoMode || process.env.NODE_ENV === "test") return true;
    return deps.requireAdmin(request, reply);
  };

  app.get("/api/store/settings", async (request: any, reply) => {
    if (!guard(request, reply, "/api/store/settings", false)) return;
    if (!operator(request, reply)) return;
    return deps.envelope(request.id, { ...getStoreSettings(), storeName: deps.storeName });
  });

  app.post("/api/store/settings", async (request: any, reply) => {
    if (!guard(request, reply, "/api/store/settings", false)) return;
    if (!operator(request, reply)) return;
    const body = request.body ?? {};
    const next: { currency?: StoreCurrency; sandbox?: boolean; webhookUrl?: string } = {};
    if (body.currency !== undefined) {
      const currency = currencyOf(body.currency);
      if (!currency) return reply.code(400).send(deps.envelope(request.id, null, { error: "currency must be sats, USD, or NGN" }));
      next.currency = currency;
    }
    if (body.sandbox !== undefined) {
      if (typeof body.sandbox !== "boolean") return reply.code(400).send(deps.envelope(request.id, null, { error: "sandbox must be true or false" }));
      next.sandbox = body.sandbox;
    }
    if (body.webhookUrl !== undefined) {
      if (body.webhookUrl === "" || body.webhookUrl === null) next.webhookUrl = "";
      else if (typeof body.webhookUrl !== "string") return reply.code(400).send(deps.envelope(request.id, null, { error: "webhookUrl must be an https URL" }));
      else {
        const validated = deps.validatedWebhookUrl(body.webhookUrl.trim());
        if (!validated) {
          return reply.code(400).send(deps.envelope(request.id, null, {
            error: "Webhook URL requires HTTPS, an exact SATSLOOM_WEBHOOK_ALLOWED_ORIGINS match, and SATSLOOM_WEBHOOK_SECRET",
          }));
        }
        next.webhookUrl = validated;
      }
    }
    return deps.envelope(request.id, updateStoreSettings(next));
  });

  app.get("/api/keys", async (request: any, reply) => {
    if (!guard(request, reply, "/api/keys", false)) return;
    if (!operator(request, reply)) return;
    return deps.envelope(request.id, { keys: listApiKeys() });
  });

  app.post("/api/keys", async (request: any, reply) => {
    if (!guard(request, reply, "/api/keys", false)) return;
    if (!operator(request, reply)) return;
    const label = deps.optionalText(request.body?.label, 40);
    if (!label) return reply.code(400).send(deps.envelope(request.id, null, { error: "label is required" }));
    const rawScopes = Array.isArray(request.body?.scopes) ? request.body.scopes : ["invoices:write"];
    const scopes: ApiScope[] = [];
    for (const scope of rawScopes) {
      if (typeof scope !== "string" || !isApiScope(scope)) {
        return reply.code(400).send(deps.envelope(request.id, null, { error: "Unknown key permission." }));
      }
      if (!scopes.includes(scope)) scopes.push(scope);
    }
    if (scopes.length === 0) return reply.code(400).send(deps.envelope(request.id, null, { error: "Choose what this key can do." }));
    try {
      const created = createApiKey({ label, scopes, sandbox: getStoreSettings().sandbox });
      return deps.envelope(request.id, { ...created.key, secret: created.secret });
    } catch (error) {
      return reply.code(409).send(deps.envelope(request.id, null, { error: error instanceof Error ? error.message : String(error) }));
    }
  });

  app.post("/api/keys/:id/revoke", async (request: any, reply) => {
    if (!guard(request, reply, "/api/keys/:id/revoke", false)) return;
    if (!operator(request, reply)) return;
    const key = revokeApiKey(request.params.id);
    if (!key) return reply.code(404).send(deps.envelope(request.id, null, { error: "Key not found." }));
    return deps.envelope(request.id, key);
  });

  app.get("/api/payment-links", async (request: any, reply) => {
    if (!guard(request, reply, "/api/payment-links", false)) return;
    return deps.envelope(request.id, { links: listPaymentLinks() });
  });

  app.post("/api/payment-links", async (request: any, reply) => {
    if (!guard(request, reply, "/api/payment-links", false)) return;
    const title = deps.optionalText(request.body?.title, 80);
    if (!title) return reply.code(400).send(deps.envelope(request.id, null, { error: "Give the link a name." }));
    const kind = request.body?.kind === "open" ? "open" : request.body?.kind === "fixed" ? "fixed" : null;
    if (!kind) return reply.code(400).send(deps.envelope(request.id, null, { error: "kind must be fixed or open" }));
    if (request.body?.currency !== undefined && currencyOf(request.body.currency) === null) {
      return reply.code(400).send(deps.envelope(request.id, null, { error: "currency must be sats, USD, or NGN" }));
    }
    const currency = currencyOf(request.body?.currency) ?? getStoreSettings().currency;
    const note = deps.optionalText(request.body?.note, 200);
    if (note === null) return reply.code(400).send(deps.envelope(request.id, null, { error: "note must be plain text" }));
    let amount: string | undefined;
    if (kind === "fixed") {
      amount = fixedAmount(request.body?.amount, currency) ?? undefined;
      if (!amount) return reply.code(400).send(deps.envelope(request.id, null, { error: currency === "sats" ? "Enter an amount in sats." : "Enter a price like 10.00" }));
    }
    const link = createPaymentLink({ title, kind, currency, amount, note: note || undefined });
    return deps.envelope(request.id, link);
  });

  app.post("/api/payment-links/:id/disable", async (request: any, reply) => {
    if (!guard(request, reply, "/api/payment-links/:id/disable", false)) return;
    const link = disablePaymentLink(request.params.id);
    if (!link) return reply.code(404).send(deps.envelope(request.id, null, { error: "Payment link not found." }));
    return deps.envelope(request.id, link);
  });

  app.get("/api/pay/links/:id", async (request: any, reply) => {
    const link = getPaymentLink(request.params.id);
    if (!link) return reply.code(404).send(deps.envelope(request.id, null, { error: "Payment link not found." }));
    return deps.envelope(request.id, {
      id: link.id,
      title: link.title,
      kind: link.kind,
      currency: link.currency,
      amount: link.amount ?? null,
      note: link.note ?? null,
      active: link.active,
      storeName: deps.storeName,
      sandbox: getStoreSettings().sandbox,
    });
  });

  app.post("/api/pay/links/:id", async (request: any, reply) => {
    const link = getPaymentLink(request.params.id);
    if (!link || !link.active) {
      return reply.code(409).send(deps.envelope(request.id, null, { error: "This link is no longer accepting payments." }));
    }
    const amount = link.kind === "fixed" ? link.amount : request.body?.amount;
    const issued = await deps.issueInvoice(invoiceBody(link.currency, amount, link.title, link.note), {
      paymentLinkId: link.id,
    });
    if (!issued.invoice || !issued.checkoutToken) {
      return reply.code(400).send(deps.envelope(request.id, null, { error: issued.error ?? "Could not start this payment." }));
    }
    return deps.envelope(request.id, {
      invoiceId: issued.invoice.id,
      checkoutUrl: deps.checkoutPath(issued.invoice.id, issued.checkoutToken),
      amountSats: issued.invoice.amountSats.toString(),
    });
  });

  app.post("/api/pay/button", async (request: any, reply) => {
    if (!guard(request, reply, "/api/pay/button", true)) return;
    if (deps.hasInvalidIdempotencyKey(request)) {
      return reply.code(400).send(deps.envelope(request.id, null, { error: "Idempotency-Key must be 8-200 safe characters" }));
    }
    const outcome = await deps.withIdempotency("pay.button", request, async () => {
    if (request.body?.currency !== undefined && currencyOf(request.body.currency) === null) {
      return { status: 400, remember: false, body: deps.envelope(request.id, null, { error: "currency must be sats, USD, or NGN" }) };
    }
    const currency = currencyOf(request.body?.currency) ?? "sats";
    const description = deps.optionalText(request.body?.description ?? request.body?.memo, 200);
    if (description === null) return { status: 400, remember: false, body: deps.envelope(request.id, null, { error: "description must be plain text" }) };
    const redirectUrl = deps.optionalRedirect(request.body?.redirectUrl);
    if (redirectUrl === null) return { status: 400, remember: false, body: deps.envelope(request.id, null, { error: "redirectUrl must be an https URL, or http://localhost" }) };
    const orderId = deps.optionalText(request.body?.orderId, 64);
    if (orderId === null) return { status: 400, remember: false, body: deps.envelope(request.id, null, { error: "orderId must be plain text up to 64 characters" }) };
    const issued = await deps.issueInvoice({
      ...invoiceBody(currency, request.body?.amount ?? request.body?.amountSats, description || "Payment"),
      orderId: orderId || undefined,
      redirectUrl: redirectUrl || undefined,
      buyerEmail: request.body?.buyerEmail,
    }, { sandbox: request.storeKey?.sandbox });
    if (!issued.invoice || !issued.checkoutToken) {
      return { status: 400, remember: false, body: deps.envelope(request.id, null, { error: issued.error ?? "Could not start this payment." }) };
    }
    const response = deps.envelope(request.id, {
      invoiceId: issued.invoice.id,
      checkoutUrl: deps.checkoutPath(issued.invoice.id, issued.checkoutToken),
      amountSats: issued.invoice.amountSats.toString(),
      sandbox: request.storeKey?.sandbox === true,
    });
    return { status: 200, body: response };
    });
    return reply.code(outcome.status).send(outcome.body);
  });

  app.get("/api/merchant/balance", async (request: any, reply) => {
    if (!guard(request, reply, "/api/merchant/balance", false)) return;
    const vault = await readVaultBalances();
    const pendingSats = deps.pendingSats();
    const available = vault.spendableSats;
    let note = "Available is what your key can send on Tachi. Waiting is invoices that are not paid yet. Pay-to-vault deposits are not withdrawn to a Bitcoin address from here.";
    if (!vault.vaultAddress) note = "Connect your vault in Settings to see a balance.";
    else if (vault.readError) note = "The vault balance could not be read. Nothing was withdrawn.";
    return deps.envelope(request.id, {
      vaultAddress: vault.vaultAddress,
      spendableSats: available?.toString() ?? null,
      availableSats: available?.toString() ?? null,
      lockedSats: vault.lockedSats?.toString() ?? null,
      pendingSats: pendingSats.toString(),
      note,
    }, { simulation: false });
  });

  app.get("/api/merchant/payouts", async (request: any, reply) => {
    if (!guard(request, reply, "/api/merchant/payouts", false)) return;
    return deps.envelope(request.id, listMerchantPayouts(), { simulation: false });
  });

  app.post("/api/merchant/payouts", async (request: any, reply) => {
    if (!guard(request, reply, "/api/merchant/payouts", false)) return;
    const amountSats = deps.parseSats(request.body?.amountSats);
    if (amountSats === null) return reply.code(400).send(deps.envelope(request.id, null, { error: "Enter an amount in sats." }));
    const destination = typeof request.body?.destination === "string" ? request.body.destination.trim() : "";
    const kind = classifyDestination(destination);
    if (kind === "invalid") {
      return reply.code(400).send(deps.envelope(request.id, null, {
        error: "Enter the 64-character public key you control, or a signet address starting with tb1.",
      }));
    }
    if (kind === "signet-address" || kind === "mainnet-address") {
      const payout = addMerchantPayout(newPayout({
        amountSats: amountSats.toString(),
        destination,
        destinationKind: kind,
        status: "not-sent",
        executed: false,
        note: kind === "mainnet-address" ? MAINNET_PAYOUT_NOTE : ONCHAIN_PAYOUT_NOTE,
      }));
      return deps.envelope(request.id, payout, { simulation: false, executed: false });
    }

    const vault = getMerchantVault();
    if (vault?.custody === "merchant") {
      if (!vault.xOnlyKey) {
        return reply.code(409).send(deps.envelope(request.id, null, { error: "Connect your public key in Settings before withdrawing." }));
      }
      // Fee estimate first; selection + reservation then run synchronously
      // at that fee with no await in between, so a concurrent preparation
      // cannot select the same VTXO. The reservation is persisted, so the
      // hold survives a restart until it expires.
      let feeSats: bigint;
      try {
        feeSats = await estimateClientTransferFeeSats();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const payout = addMerchantPayout(newPayout({
          amountSats: amountSats.toString(),
          destination: destination.toLowerCase(),
          destinationKind: "x-only",
          status: "failed",
          executed: false,
          note: message || NO_CREDIT_NOTE,
        }));
        return reply.code(409).send(deps.envelope(request.id, payout, { error: message, simulation: false, executed: false }));
      }
      const reserved = reservedVtxoIds();
      const spent = spentVtxoIds();
      const credits = [...deps.instantCredits(), ...extraCredits().map((credit) => ({
        rail: "tachi-pay-instant" as const,
        ...credit,
      }))].filter((credit) => !reserved.has(credit.vtxoId) && !spent.has(credit.vtxoId));
      const selected = selectCredits(credits, amountSats, feeSats);
      const reservationTokens: string[] = [];
      let reservationFailed = false;
      for (const credit of selected ?? []) {
        const token = reserveVtxo(credit.vtxoId, "prepare", PAYOUT_PREPARE_TTL_MS);
        if (!token) { reservationFailed = true; break; }
        reservationTokens.push(token);
      }
      if (reservationFailed) {
        for (const token of reservationTokens) releaseVtxoReservation(token);
      }
      if (selected && reservationFailed) {
        const payout = addMerchantPayout(newPayout({
          amountSats: amountSats.toString(),
          destination: destination.toLowerCase(),
          destinationKind: "x-only",
          status: "failed",
          executed: false,
          note: "That balance is already reserved by another withdrawal in progress. Try again shortly.",
        }));
        return reply.code(409).send(deps.envelope(request.id, payout, { error: payout.note, simulation: false, executed: false }));
      }
      try {
        const prepared = await prepareClientTransfer({
          amountSats,
          destinationXOnly: destination.toLowerCase(),
          merchantXOnlyKey: vault.xOnlyKey,
          credits: selected ?? credits,
          feeSats,
        });
        const preparedIds = prepared.inputVtxoIds ?? [prepared.inputVtxoId];
        if (selected && !preparedIds.every((id) => selected.some((credit) => credit.vtxoId === id))) {
          throw new Error("Prepared transfer does not spend the reserved inputs.");
        }
        const payout = addMerchantPayout(newPayout({
          amountSats: amountSats.toString(),
          destination: destination.toLowerCase(),
          destinationKind: "x-only",
          status: "awaiting-signature",
          executed: false,
          note: "Sign this on your device. Nothing has been broadcast.",
          prepared,
          feeSats: prepared.feeSats,
        }));
        let reservationExpiresAt: string | undefined;
        for (const token of reservationTokens) {
          reservationExpiresAt = bindVtxoReservation(token, payout.id) ?? reservationExpiresAt;
        }
        if (reservationExpiresAt) updateMerchantPayout(payout.id, { reservationExpiresAt });
        return deps.envelope(request.id, getMerchantPayout(payout.id) ?? payout, { simulation: false, executed: false });
      } catch (error) {
        for (const token of reservationTokens) releaseVtxoReservation(token);
        const message = error instanceof Error ? error.message : String(error);
        const payout = addMerchantPayout(newPayout({
          amountSats: amountSats.toString(),
          destination: destination.toLowerCase(),
          destinationKind: "x-only",
          status: "failed",
          executed: false,
          note: message || NO_CREDIT_NOTE,
        }));
        return reply.code(409).send(deps.envelope(request.id, payout, { error: message, simulation: false, executed: false }));
      }
    }

    const stub = merchantPayoutExecutor();
    if (stub) {
      try {
        const result = await stub({ amountSats, destination: destination.toLowerCase() });
        const payout = addMerchantPayout(newPayout({
          amountSats: amountSats.toString(),
          destination: destination.toLowerCase(),
          destinationKind: "x-only",
          status: "sent",
          executed: true,
          note: "Sent on the Tachi ledger to the public key you entered.",
          transferHash: result.transferHash,
          explorerUrl: result.explorerUrl,
          feeSats: result.feeSats,
        }));
        return deps.envelope(request.id, payout, { simulation: false, executed: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const payout = addMerchantPayout(newPayout({
          amountSats: amountSats.toString(),
          destination: destination.toLowerCase(),
          destinationKind: "x-only",
          status: "failed",
          executed: false,
          note: message,
        }));
        return reply.code(409).send(deps.envelope(request.id, payout, { error: message, simulation: false, executed: false }));
      }
    }

    // Same fee-first rule for the server-signed path: estimate, then
    // synchronous selection + reservation at that fee.
    let feeSats: bigint;
    try {
      const runtime = getMerchantVaultRuntime();
      feeSats = runtime ? await runtime.adapter.estimateTransferFeeSats() : 1n;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const payout = addMerchantPayout(newPayout({
        amountSats: amountSats.toString(),
        destination: destination.toLowerCase(),
        destinationKind: "x-only",
        status: "failed",
        executed: false,
        note: message || NO_CREDIT_NOTE,
      }));
      return reply.code(409).send(deps.envelope(request.id, payout, { error: message, simulation: false, executed: false }));
    }
    const reserved = reservedVtxoIds();
    const spent = spentVtxoIds();
    const credits = [...deps.instantCredits(), ...extraCredits().map((credit) => ({
      rail: "tachi-pay-instant" as const,
      ...credit,
    }))].filter((credit) => !reserved.has(credit.vtxoId) && !spent.has(credit.vtxoId));
    const selected = selectCredits(credits, amountSats, feeSats);
    const reservationTokens: string[] = [];
    let reservationFailed = false;
    for (const credit of selected ?? []) {
      const token = reserveVtxo(credit.vtxoId, "server-transfer", PAYOUT_PREPARE_TTL_MS);
      if (!token) { reservationFailed = true; break; }
      reservationTokens.push(token);
    }
    if (reservationFailed) {
      for (const token of reservationTokens) releaseVtxoReservation(token);
    }
    if (selected && reservationFailed) {
      const payout = addMerchantPayout(newPayout({
        amountSats: amountSats.toString(),
        destination: destination.toLowerCase(),
        destinationKind: "x-only",
        status: "failed",
        executed: false,
        note: "That balance is already reserved by another withdrawal in progress. Try again shortly.",
      }));
      return reply.code(409).send(deps.envelope(request.id, payout, { error: payout.note, simulation: false, executed: false }));
    }
    try {
      const result = await transferPayout({ amountSats, destination, credits: selected ?? credits, feeSats });
      for (const vtxoId of result.spentVtxoIds ?? [result.spentVtxoId]) markVtxoSpent(vtxoId);
      for (const token of reservationTokens) releaseVtxoReservation(token);
      if (result.change) addExtraCredit(result.change);
      const payout = addMerchantPayout(newPayout({
        amountSats: amountSats.toString(),
        destination: destination.toLowerCase(),
        destinationKind: "x-only",
        status: "sent",
        executed: true,
        note: "Sent on the Tachi ledger to the public key you entered.",
        transferHash: result.transferHash,
        explorerUrl: result.explorerUrl,
        feeSats: result.feeSats,
      }));
      return deps.envelope(request.id, payout, { simulation: false, executed: true });
    } catch (error) {
      // Keep the reservation until expiry: a server-signed transfer failure
      // may be ambiguous (the transfer could have committed), so the input
      // must not be immediately reusable. The hold is bounded by the TTL.
      const message = error instanceof Error ? error.message : String(error);
      const payout = addMerchantPayout(newPayout({
        amountSats: amountSats.toString(),
        destination: destination.toLowerCase(),
        destinationKind: "x-only",
        status: "failed",
        executed: false,
        note: message || NO_CREDIT_NOTE,
      }));
      return reply.code(409).send(deps.envelope(request.id, payout, { error: message, simulation: false, executed: false }));
    }
  });

  app.post("/api/merchant/payouts/:id/cancel", async (request: any, reply) => {
    if (!guard(request, reply, "/api/merchant/payouts/:id/cancel", false)) return;
    const payout = getMerchantPayout(request.params.id);
    if (!payout) return reply.code(404).send(deps.envelope(request.id, null, { error: "Withdrawal not found." }));
    if (payout.status === "submitting") {
      return reply.code(409).send(deps.envelope(request.id, payout, { error: "This withdrawal is already being submitted, so it cannot be cancelled." }));
    }
    if (payout.status !== "awaiting-signature") {
      return reply.code(409).send(deps.envelope(request.id, payout, { error: "This withdrawal is not waiting for your signature, so it cannot be cancelled." }));
    }
    if (payout.submissionUncertain) {
      return reply.code(409).send(deps.envelope(request.id, payout, { error: "A submit attempt may already have reached the ledger, so this withdrawal cannot be cancelled yet. Retry the same signed withdrawal." }));
    }
    releaseVtxoReservation(payout.id);
    const updated = updateMerchantPayout(payout.id, {
      status: "cancelled",
      executed: false,
      note: "Cancelled before signing. Nothing was broadcast and the balance is available again.",
      prepared: undefined,
      reservationExpiresAt: undefined,
      submissionClaimedAt: undefined,
      submissionUncertain: undefined,
    });
    return deps.envelope(request.id, updated, { simulation: false, executed: false });
  });

  app.post("/api/merchant/payouts/:id/submit", async (request: any, reply) => {
    if (!guard(request, reply, "/api/merchant/payouts/:id/submit", false)) return;
    const payout = getMerchantPayout(request.params.id);
    if (!payout) return reply.code(404).send(deps.envelope(request.id, null, { error: "Withdrawal not found." }));
    if (payout.status === "sent") return deps.envelope(request.id, payout, { simulation: false, executed: true });
    if (payout.status === "submitting") {
      return reply.code(409).send(deps.envelope(request.id, payout, { error: "This withdrawal is already being submitted." }));
    }
    if (payout.status !== "awaiting-signature" || !payout.prepared) {
      return reply.code(409).send(deps.envelope(request.id, null, { error: "This withdrawal is not waiting for your signature." }));
    }
    const signedTxHex = typeof request.body?.signedTxHex === "string" ? request.body.signedTxHex.trim() : "";
    if (!/^[0-9a-fA-F]+$/.test(signedTxHex)) {
      return reply.code(400).send(deps.envelope(request.id, null, { error: "Send the signed transaction as hex." }));
    }
    // Claim synchronously before the broadcast await. From here, cancel and
    // the expiry sweep refuse this payout, and a concurrent submit cannot
    // also broadcast or record the change output.
    const claim = claimMerchantPayoutSubmission(payout.id);
    if (!claim) {
      const current = getMerchantPayout(payout.id);
      if (current?.status === "sent") return deps.envelope(request.id, current, { simulation: false, executed: true });
      return reply.code(409).send(deps.envelope(request.id, current, { error: "This withdrawal is already being submitted or is no longer waiting for your signature." }));
    }
    const prepared = claim.prepared;
    try {
      const result = await submitClientTransfer(signedTxHex, prepared);
      for (const vtxoId of prepared.inputVtxoIds ?? [prepared.inputVtxoId]) {
        if (vtxoId) markVtxoSpent(vtxoId);
      }
      releaseVtxoReservation(payout.id);
      if (result.change) addExtraCredit(result.change);
      const updated = updateMerchantPayout(payout.id, {
        status: "sent",
        executed: true,
        note: "Sent on the Tachi ledger. You signed it on your device.",
        transferHash: result.transferHash,
        explorerUrl: result.explorerUrl,
        feeSats: result.feeSats,
        prepared: undefined,
        reservationExpiresAt: undefined,
        submissionClaimedAt: undefined,
        submissionUncertain: undefined,
      });
      return deps.envelope(request.id, updated, { simulation: false, executed: true });
    } catch (error) {
      // Ambiguous failure: the transfer may have committed. Keep the input
      // held and the prepared transfer intact for a retry; do not free it.
      const current = failMerchantPayoutSubmission(payout.id) ?? getMerchantPayout(payout.id);
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(409).send(deps.envelope(request.id, current, { error: message, simulation: false, executed: false }));
    }
  });

  app.get("/api/webhooks", async (request: any, reply) => {
    if (!guard(request, reply, "/api/webhooks", false)) return;
    const rows = deps.publicWebhookLogs();
    const simulation = rows.length === 0 || rows.every((row) => {
      const payload = (row as { payload?: { simulation?: boolean } }).payload;
      return payload?.simulation !== false;
    });
    return deps.envelope(request.id, rows, { simulation });
  });

  app.post("/api/webhooks/:id/redeliver", async (request: any, reply) => {
    if (!guard(request, reply, "/api/webhooks/:id/redeliver", false)) return;
    const delivery = await deps.redeliverWebhook(request.params.id);
    if (!delivery) return reply.code(404).send(deps.envelope(request.id, null, { error: "Delivery not found, or it was recorded without a destination." }));
    return deps.envelope(request.id, delivery);
  });
}

function fixedAmount(value: unknown, currency: StoreCurrency): string | null {
  if (currency === "sats") {
    if (typeof value !== "string" && typeof value !== "number") return null;
    const text = String(value).trim();
    if (!/^\d+$/.test(text) || BigInt(text) <= 0n) return null;
    return text;
  }
  if (typeof value === "number" && Number.isFinite(value)) return canonicalFiat(value.toFixed(2));
  if (typeof value !== "string") return null;
  return canonicalFiat(value);
}

function invoiceBody(currency: StoreCurrency, amount: unknown, memo: string, note?: string): Record<string, unknown> {
  const description = [memo, note].filter(Boolean).join(" — ");
  if (currency === "sats") return { amountSats: String(amount ?? "").trim(), memo: description, currency: "sats" };
  const text = typeof amount === "number" ? amount.toFixed(2) : String(amount ?? "");
  return { currency, amount: text.trim(), memo: description };
}

export async function quoteFiat(currency: "USD" | "NGN", amount: string): Promise<{ sats: bigint; prices: BtcPrices; canonical: string } | { error: string }> {
  const canonical = canonicalFiat(amount);
  if (!canonical) return { error: `Enter a ${currency} price like 10.00` };
  const prices = await currentPrices();
  const sats = fiatToSats(canonical, priceForCurrency(prices, currency));
  if (sats === null) return { error: "That price does not convert to a payable amount of sats." };
  if (!prices.fallback) rememberPrices(prices);
  return { sats, prices, canonical };
}
