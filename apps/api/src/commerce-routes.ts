import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { PosCart, PosCartLine, StoreCurrency, TachiCredit } from "@satsloom/domain";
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
  createStoreItem,
  deleteStoreItem,
  disablePaymentLink,
  getStoreItem,
  listStoreItems,
  updateStoreItem,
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
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  getWebhookEndpoint,
  listWebhookEndpoints,
  rotateWebhookEndpointSecret,
  updateWebhookEndpoint,
  savedPrices,
  updateStoreSettings,
  type ApiScope,
  type MerchantPayout,
} from "./commerce.ts";
import { recordStoreId } from "./commerce.ts";
import { ENDPOINT_URL_ERROR, validatedEndpointUrl } from "./webhook-target.ts";
import type { AuthContext } from "./request-auth.ts";
import {
  MAINNET_PAYOUT_NOTE,
  NO_CREDIT_NOTE,
  ONCHAIN_PAYOUT_NOTE,
  classifyDestination,
  dedupeCredits,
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
  aggregate?: { pricing?: unknown; posCart?: PosCart };
  checkoutToken?: string;
};

export type CommerceDeps = {
  envelope: (requestId: string, data: unknown, extra?: Record<string, unknown>) => Record<string, unknown>;
  demoMode: boolean;
  /** Display name for a store (account store name, or the legacy env name). */
  storeName: (storeId: string) => string;
  /** Auth context resolved by the server preHandler. */
  authOf: (request: any) => AuthContext;
  optionalText: (value: unknown, max: number) => string | undefined | null;
  optionalRedirect: (value: unknown) => string | undefined | null;
  validatedWebhookUrl: (value: string) => string | null;
  parseSats: (value: unknown) => bigint | null;
  issueInvoice: (body: any, options?: { sandbox?: boolean; paymentLinkId?: string; storeId?: string; posCart?: PosCart }) => Promise<IssuedInvoice>;
  checkoutPath: (invoiceId: string, token: string) => string;
  pendingSats: (storeId: string) => bigint;
  instantCredits: (storeId: string) => TachiCredit[];
  redeliverWebhook: (id: string, storeId: string) => Promise<unknown | null>;
  publicWebhookLogs: (storeId: string) => unknown[];
  /** Queue + attempt a signed webhook.test delivery to one endpoint. */
  sendTestWebhook: (endpointId: string, storeId: string) => Promise<unknown | null>;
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

/** Public payout shape: the storeId is routing, not merchant data. */
function publicPayout(payout: MerchantPayout): MerchantPayout {
  const { storeId: _storeId, ...rest } = payout;
  return rest as MerchantPayout;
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

  /**
   * Merchant-console guard. The server preHandler already resolved the
   * caller (session / store key / operator / demo) and scope-checked any
   * API key; here we only refuse the unauthenticated and, for
   * console-only routes, API keys. Returns the caller's storeId.
   */
  const guard = (request: any, reply: any, options: { consoleOnly?: boolean } = {}): string | null => {
    const auth = deps.authOf(request);
    if (auth.kind === "none" || !auth.storeId) {
      reply.code(401).header("www-authenticate", "Bearer").send(deps.envelope(request.id, null, { error: "Sign in to continue." }));
      return null;
    }
    if (options.consoleOnly && auth.kind === "apiKey") {
      reply.code(403).send(deps.envelope(request.id, null, { error: "Store API keys cannot do that. Sign in to the console instead." }));
      return null;
    }
    if (auth.kind === "apiKey") request.storeKey = auth.key;
    return auth.storeId;
  };

  app.get("/api/store/settings", async (request: any, reply) => {
    const storeId = guard(request, reply, { consoleOnly: true });
    if (!storeId) return;
    return deps.envelope(request.id, { ...getStoreSettings(storeId), storeName: deps.storeName(storeId) });
  });

  app.post("/api/store/settings", async (request: any, reply) => {
    const storeId = guard(request, reply, { consoleOnly: true });
    if (!storeId) return;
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
            error: "That legacy webhook URL requires HTTPS, an exact SATSLOOM_WEBHOOK_ALLOWED_ORIGINS match, and SATSLOOM_WEBHOOK_SECRET. Add a webhook endpoint instead — it needs no server configuration.",
          }));
        }
        next.webhookUrl = validated;
      }
    }
    return deps.envelope(request.id, updateStoreSettings(next, storeId));
  });

  app.get("/api/keys", async (request: any, reply) => {
    const storeId = guard(request, reply, { consoleOnly: true });
    if (!storeId) return;
    return deps.envelope(request.id, { keys: listApiKeys(storeId) });
  });

  app.post("/api/keys", async (request: any, reply) => {
    const storeId = guard(request, reply, { consoleOnly: true });
    if (!storeId) return;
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
      const created = createApiKey({ label, scopes, sandbox: getStoreSettings(storeId).sandbox, storeId });
      return deps.envelope(request.id, { ...created.key, secret: created.secret });
    } catch (error) {
      return reply.code(409).send(deps.envelope(request.id, null, { error: error instanceof Error ? error.message : String(error) }));
    }
  });

  app.post("/api/keys/:id/revoke", async (request: any, reply) => {
    const storeId = guard(request, reply, { consoleOnly: true });
    if (!storeId) return;
    const key = revokeApiKey(request.params.id, storeId);
    if (!key) return reply.code(404).send(deps.envelope(request.id, null, { error: "Key not found." }));
    return deps.envelope(request.id, key);
  });

  app.get("/api/payment-links", async (request: any, reply) => {
    const storeId = guard(request, reply);
    if (!storeId) return;
    return deps.envelope(request.id, { links: listPaymentLinks(storeId) });
  });

  app.post("/api/payment-links", async (request: any, reply) => {
    const storeId = guard(request, reply);
    if (!storeId) return;
    const title = deps.optionalText(request.body?.title, 80);
    if (!title) return reply.code(400).send(deps.envelope(request.id, null, { error: "Give the link a name." }));
    const kind = request.body?.kind === "open" ? "open" : request.body?.kind === "fixed" ? "fixed" : null;
    if (!kind) return reply.code(400).send(deps.envelope(request.id, null, { error: "kind must be fixed or open" }));
    if (request.body?.currency !== undefined && currencyOf(request.body.currency) === null) {
      return reply.code(400).send(deps.envelope(request.id, null, { error: "currency must be sats, USD, or NGN" }));
    }
    const currency = currencyOf(request.body?.currency) ?? getStoreSettings(storeId).currency;
    const note = deps.optionalText(request.body?.note, 200);
    if (note === null) return reply.code(400).send(deps.envelope(request.id, null, { error: "note must be plain text" }));
    let amount: string | undefined;
    if (kind === "fixed") {
      amount = fixedAmount(request.body?.amount, currency) ?? undefined;
      if (!amount) return reply.code(400).send(deps.envelope(request.id, null, { error: currency === "sats" ? "Enter an amount in sats." : "Enter a price like 10.00" }));
    }
    const link = createPaymentLink({ title, kind, currency, amount, note: note || undefined, storeId });
    return deps.envelope(request.id, link);
  });

  app.post("/api/payment-links/:id/disable", async (request: any, reply) => {
    const storeId = guard(request, reply);
    if (!storeId) return;
    const link = disablePaymentLink(request.params.id, storeId);
    if (!link) return reply.code(404).send(deps.envelope(request.id, null, { error: "Payment link not found." }));
    return deps.envelope(request.id, link);
  });

  // Point-of-sale items: the store's sellable list, priced in sats or
  // fiat. Console-only — the till and the console are merchant surfaces,
  // and a store API key has no item scope. Every read and write is
  // scoped to the caller's store; another store's item answers 404.
  app.get("/api/items", async (request: any, reply) => {
    const storeId = guard(request, reply, { consoleOnly: true });
    if (!storeId) return;
    return deps.envelope(request.id, { items: listStoreItems(storeId) });
  });

  app.post("/api/items", async (request: any, reply) => {
    const storeId = guard(request, reply, { consoleOnly: true });
    if (!storeId) return;
    const name = deps.optionalText(request.body?.name, 80);
    if (!name) return reply.code(400).send(deps.envelope(request.id, null, { error: "Give the item a name." }));
    if (request.body?.currency !== undefined && currencyOf(request.body.currency) === null) {
      return reply.code(400).send(deps.envelope(request.id, null, { error: "currency must be sats, USD, or NGN" }));
    }
    const currency = currencyOf(request.body?.currency) ?? getStoreSettings(storeId).currency;
    const price = itemPrice(request.body?.price, currency);
    if (!price) return reply.code(400).send(deps.envelope(request.id, null, { error: currency === "sats" ? "Enter a price in sats." : "Enter a price like 10.00" }));
    try {
      return deps.envelope(request.id, createStoreItem({ name, currency, price, storeId }));
    } catch (error) {
      return reply.code(409).send(deps.envelope(request.id, null, { error: error instanceof Error ? error.message : String(error) }));
    }
  });

  app.patch("/api/items/:id", async (request: any, reply) => {
    const storeId = guard(request, reply, { consoleOnly: true });
    if (!storeId) return;
    const existing = getStoreItem(request.params.id, storeId);
    if (!existing) return reply.code(404).send(deps.envelope(request.id, null, { error: "Item not found." }));
    const body = request.body ?? {};
    const patch: { name?: string; currency?: StoreCurrency; price?: string; active?: boolean } = {};
    if (body.name !== undefined) {
      const name = deps.optionalText(body.name, 80);
      if (!name) return reply.code(400).send(deps.envelope(request.id, null, { error: "Give the item a name." }));
      patch.name = name;
    }
    if (body.currency !== undefined) {
      const currency = currencyOf(body.currency);
      if (!currency) return reply.code(400).send(deps.envelope(request.id, null, { error: "currency must be sats, USD, or NGN" }));
      // A price means different money in a different currency; never
      // reinterpret the old number silently.
      if (currency !== existing.currency && body.price === undefined) {
        return reply.code(400).send(deps.envelope(request.id, null, { error: "Send the new price with the new currency." }));
      }
      patch.currency = currency;
    }
    if (body.price !== undefined) {
      const price = itemPrice(body.price, patch.currency ?? existing.currency);
      if (!price) return reply.code(400).send(deps.envelope(request.id, null, { error: (patch.currency ?? existing.currency) === "sats" ? "Enter a price in sats." : "Enter a price like 10.00" }));
      patch.price = price;
    }
    if (body.active !== undefined) {
      if (typeof body.active !== "boolean") return reply.code(400).send(deps.envelope(request.id, null, { error: "active must be true or false" }));
      patch.active = body.active;
    }
    if (Object.keys(patch).length === 0) {
      return reply.code(400).send(deps.envelope(request.id, null, { error: "Nothing to change." }));
    }
    return deps.envelope(request.id, updateStoreItem(existing.id, patch, storeId));
  });

  app.delete("/api/items/:id", async (request: any, reply) => {
    const storeId = guard(request, reply, { consoleOnly: true });
    if (!storeId) return;
    if (!deleteStoreItem(request.params.id, storeId)) {
      return reply.code(404).send(deps.envelope(request.id, null, { error: "Item not found." }));
    }
    return deps.envelope(request.id, { id: request.params.id, deleted: true });
  });

  /**
   * Charge a cart. The client sends item ids and quantities only — the
   * server re-reads this store's items, recomputes every line and the
   * total, and snapshots names/prices onto the invoice, so a stale or
   * tampered till can never charge a different amount than the items
   * say. One currency charges in that currency (fiat locks its rate on
   * the invoice, as everywhere else); a mixed cart converts each fiat
   * subtotal at the current rate and settles in sats.
   */
  app.post("/api/pos/cart", async (request: any, reply) => {
    const storeId = guard(request, reply, { consoleOnly: true });
    if (!storeId) return;
    if (deps.hasInvalidIdempotencyKey(request)) {
      return reply.code(400).send(deps.envelope(request.id, null, { error: "Idempotency-Key must be 8-200 safe characters" }));
    }
    const outcome = await deps.withIdempotency(`pos.cart:${storeId}`, request, async () => {
      const fail = (status: number, error: string) => ({
        status,
        remember: false,
        body: deps.envelope(request.id, null, { error }),
      });
      const rawLines = request.body?.lines;
      if (!Array.isArray(rawLines) || rawLines.length === 0) return fail(400, "Add at least one item to the cart.");
      if (rawLines.length > 50) return fail(400, "That cart has too many lines.");
      const note = deps.optionalText(request.body?.note, 120);
      if (note === null) return fail(400, "note must be plain text");

      // Merge repeated items so the snapshot has one line per item.
      const quantities = new Map<string, number>();
      for (const raw of rawLines) {
        const itemId = typeof raw?.itemId === "string" ? raw.itemId : "";
        const quantity = raw?.quantity;
        if (!itemId || !Number.isInteger(quantity) || quantity < 1 || quantity > 999) {
          return fail(400, "Each cart line needs an item and a quantity from 1 to 999.");
        }
        quantities.set(itemId, (quantities.get(itemId) ?? 0) + quantity);
      }

      const lines: PosCartLine[] = [];
      for (const [itemId, quantity] of quantities) {
        if (quantity > 999) return fail(400, "Each cart line needs an item and a quantity from 1 to 999.");
        const item = getStoreItem(itemId, storeId);
        if (!item) return fail(404, "An item in this cart is no longer on your list. Refresh the till and try again.");
        if (!item.active) return fail(409, `${item.name} is hidden from the till. Show it in Items before selling it.`);
        lines.push({
          itemId: item.id,
          name: item.name,
          currency: item.currency,
          unitPrice: item.price,
          quantity,
          lineTotal: lineTotal(item.currency, item.price, quantity),
        });
      }

      const totals = cartTotals(lines);
      const cart: PosCart = { lines, totals };
      const memo = cartMemo(lines, note || undefined);

      let body: Record<string, unknown>;
      if (totals.length === 1 && totals[0].currency !== "sats") {
        body = { currency: totals[0].currency, amount: totals[0].amount, memo };
      } else if (totals.length === 1) {
        body = { amountSats: totals[0].amount, memo };
      } else {
        let amountSats = 0n;
        for (const total of totals) {
          if (total.currency === "sats") {
            amountSats += BigInt(total.amount);
          } else {
            const quoted = await quoteFiat(total.currency, total.amount);
            if ("error" in quoted) return fail(400, quoted.error);
            amountSats += quoted.sats;
          }
        }
        body = { amountSats: amountSats.toString(), memo };
      }

      const issued = await deps.issueInvoice(body, { storeId, posCart: cart });
      if (!issued.invoice || !issued.checkoutToken) {
        return fail(400, issued.error ?? "Could not start this sale.");
      }
      return {
        status: 200,
        body: deps.envelope(request.id, {
          id: issued.invoice.id,
          amountSats: issued.invoice.amountSats.toString(),
          memo,
          merchantStatus: "New",
          checkoutToken: issued.checkoutToken,
          checkoutUrl: deps.checkoutPath(issued.invoice.id, issued.checkoutToken),
          pricing: issued.aggregate?.pricing ?? null,
          cart,
        }),
      };
    });
    return reply.code(outcome.status).send(outcome.body);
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
      storeName: deps.storeName(recordStoreId(link)),
      sandbox: getStoreSettings(recordStoreId(link)).sandbox,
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
      storeId: recordStoreId(link),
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
    const storeId = guard(request, reply);
    if (!storeId) return;
    if (deps.authOf(request).kind !== "apiKey") {
      return reply.code(401).send(deps.envelope(request.id, null, { error: "A store API key is required (Authorization: Bearer sl_…)." }));
    }
    if (deps.hasInvalidIdempotencyKey(request)) {
      return reply.code(400).send(deps.envelope(request.id, null, { error: "Idempotency-Key must be 8-200 safe characters" }));
    }
    const outcome = await deps.withIdempotency(`pay.button:${storeId}`, request, async () => {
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
    }, { sandbox: request.storeKey?.sandbox, storeId });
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
    const storeId = guard(request, reply);
    if (!storeId) return;
    const vault = await readVaultBalances(storeId);
    const pendingSats = deps.pendingSats(storeId);
    const available = vault.spendableSats;
    let note = "Available is what your key can send on Tachi, including registered on-chain deposits. Waiting is invoices that are not paid yet. Withdrawals are Tachi transfers to a public key, not Bitcoin-address payments.";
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
    const storeId = guard(request, reply);
    if (!storeId) return;
    return deps.envelope(request.id, listMerchantPayouts(storeId).map(publicPayout), { simulation: false });
  });

  app.post("/api/merchant/payouts", async (request: any, reply) => {
    const storeId = guard(request, reply);
    if (!storeId) return;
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
        storeId,
        amountSats: amountSats.toString(),
        destination,
        destinationKind: kind,
        status: "not-sent",
        executed: false,
        note: kind === "mainnet-address" ? MAINNET_PAYOUT_NOTE : ONCHAIN_PAYOUT_NOTE,
      }));
      return deps.envelope(request.id, publicPayout(payout), { simulation: false, executed: false });
    }

    const vault = getMerchantVault(storeId);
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
        storeId,
          amountSats: amountSats.toString(),
          destination: destination.toLowerCase(),
          destinationKind: "x-only",
          status: "failed",
          executed: false,
          note: message || NO_CREDIT_NOTE,
        }));
        return reply.code(409).send(deps.envelope(request.id, publicPayout(payout), { error: message, simulation: false, executed: false }));
      }
      const reserved = reservedVtxoIds(Date.now(), storeId);
      const spent = spentVtxoIds();
      const credits = dedupeCredits([...deps.instantCredits(storeId), ...extraCredits(storeId).map((credit) => ({
        rail: "tachi-pay-instant" as const,
        ...credit,
      }))]).filter((credit) => !reserved.has(credit.vtxoId) && !spent.has(credit.vtxoId));
      const selected = selectCredits(credits, amountSats, feeSats);
      const reservationTokens: string[] = [];
      let reservationFailed = false;
      for (const credit of selected ?? []) {
        const token = reserveVtxo(credit.vtxoId, "prepare", PAYOUT_PREPARE_TTL_MS, Date.now(), storeId);
        if (!token) { reservationFailed = true; break; }
        reservationTokens.push(token);
      }
      if (reservationFailed) {
        for (const token of reservationTokens) releaseVtxoReservation(token);
      }
      if (selected && reservationFailed) {
        const payout = addMerchantPayout(newPayout({
        storeId,
          amountSats: amountSats.toString(),
          destination: destination.toLowerCase(),
          destinationKind: "x-only",
          status: "failed",
          executed: false,
          note: "That balance is already reserved by another withdrawal in progress. Try again shortly.",
        }));
        return reply.code(409).send(deps.envelope(request.id, publicPayout(payout), { error: payout.note, simulation: false, executed: false }));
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
        storeId,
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
        return deps.envelope(request.id, publicPayout(getMerchantPayout(payout.id, storeId) ?? payout), { simulation: false, executed: false });
      } catch (error) {
        for (const token of reservationTokens) releaseVtxoReservation(token);
        const message = error instanceof Error ? error.message : String(error);
        const payout = addMerchantPayout(newPayout({
        storeId,
          amountSats: amountSats.toString(),
          destination: destination.toLowerCase(),
          destinationKind: "x-only",
          status: "failed",
          executed: false,
          note: message || NO_CREDIT_NOTE,
        }));
        return reply.code(409).send(deps.envelope(request.id, publicPayout(payout), { error: message, simulation: false, executed: false }));
      }
    }

    const stub = merchantPayoutExecutor();
    if (stub) {
      try {
        const result = await stub({ amountSats, destination: destination.toLowerCase() });
        const payout = addMerchantPayout(newPayout({
        storeId,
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
        return deps.envelope(request.id, publicPayout(payout), { simulation: false, executed: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const payout = addMerchantPayout(newPayout({
        storeId,
          amountSats: amountSats.toString(),
          destination: destination.toLowerCase(),
          destinationKind: "x-only",
          status: "failed",
          executed: false,
          note: message,
        }));
        return reply.code(409).send(deps.envelope(request.id, publicPayout(payout), { error: message, simulation: false, executed: false }));
      }
    }

    // Same fee-first rule for the server-signed path: estimate, then
    // synchronous selection + reservation at that fee.
    let feeSats: bigint;
    try {
      const runtime = getMerchantVaultRuntime(storeId);
      feeSats = runtime ? await runtime.adapter.estimateTransferFeeSats() : 1n;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const payout = addMerchantPayout(newPayout({
        storeId,
        amountSats: amountSats.toString(),
        destination: destination.toLowerCase(),
        destinationKind: "x-only",
        status: "failed",
        executed: false,
        note: message || NO_CREDIT_NOTE,
      }));
      return reply.code(409).send(deps.envelope(request.id, publicPayout(payout), { error: message, simulation: false, executed: false }));
    }
    const reserved = reservedVtxoIds(Date.now(), storeId);
    const spent = spentVtxoIds();
    const credits = dedupeCredits([...deps.instantCredits(storeId), ...extraCredits(storeId).map((credit) => ({
      rail: "tachi-pay-instant" as const,
      ...credit,
    }))]).filter((credit) => !reserved.has(credit.vtxoId) && !spent.has(credit.vtxoId));
    const selected = selectCredits(credits, amountSats, feeSats);
    const reservationTokens: string[] = [];
    let reservationFailed = false;
    for (const credit of selected ?? []) {
      const token = reserveVtxo(credit.vtxoId, "server-transfer", PAYOUT_PREPARE_TTL_MS, Date.now(), storeId);
      if (!token) { reservationFailed = true; break; }
      reservationTokens.push(token);
    }
    if (reservationFailed) {
      for (const token of reservationTokens) releaseVtxoReservation(token);
    }
    if (selected && reservationFailed) {
      const payout = addMerchantPayout(newPayout({
        storeId,
        amountSats: amountSats.toString(),
        destination: destination.toLowerCase(),
        destinationKind: "x-only",
        status: "failed",
        executed: false,
        note: "That balance is already reserved by another withdrawal in progress. Try again shortly.",
      }));
      return reply.code(409).send(deps.envelope(request.id, publicPayout(payout), { error: payout.note, simulation: false, executed: false }));
    }
    try {
      const result = await transferPayout({ storeId, amountSats, destination, credits: selected ?? credits, feeSats });
      for (const vtxoId of result.spentVtxoIds ?? [result.spentVtxoId]) markVtxoSpent(vtxoId);
      for (const token of reservationTokens) releaseVtxoReservation(token);
      if (result.change) addExtraCredit({ ...result.change, storeId });
      const payout = addMerchantPayout(newPayout({
        storeId,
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
      return deps.envelope(request.id, publicPayout(payout), { simulation: false, executed: true });
    } catch (error) {
      // Keep the reservation until expiry: a server-signed transfer failure
      // may be ambiguous (the transfer could have committed), so the input
      // must not be immediately reusable. The hold is bounded by the TTL.
      const message = error instanceof Error ? error.message : String(error);
      const payout = addMerchantPayout(newPayout({
        storeId,
        amountSats: amountSats.toString(),
        destination: destination.toLowerCase(),
        destinationKind: "x-only",
        status: "failed",
        executed: false,
        note: message || NO_CREDIT_NOTE,
      }));
      return reply.code(409).send(deps.envelope(request.id, publicPayout(payout), { error: message, simulation: false, executed: false }));
    }
  });

  app.post("/api/merchant/payouts/:id/cancel", async (request: any, reply) => {
    const storeId = guard(request, reply);
    if (!storeId) return;
    const payout = getMerchantPayout(request.params.id, storeId);
    if (!payout) return reply.code(404).send(deps.envelope(request.id, null, { error: "Withdrawal not found." }));
    if (payout.status === "submitting") {
      return reply.code(409).send(deps.envelope(request.id, publicPayout(payout), { error: "This withdrawal is already being submitted, so it cannot be cancelled." }));
    }
    if (payout.status !== "awaiting-signature") {
      return reply.code(409).send(deps.envelope(request.id, publicPayout(payout), { error: "This withdrawal is not waiting for your signature, so it cannot be cancelled." }));
    }
    if (payout.submissionUncertain) {
      return reply.code(409).send(deps.envelope(request.id, publicPayout(payout), { error: "A submit attempt may already have reached the ledger, so this withdrawal cannot be cancelled yet. Retry the same signed withdrawal." }));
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
    return deps.envelope(request.id, updated ? publicPayout(updated) : updated, { simulation: false, executed: false });
  });

  app.post("/api/merchant/payouts/:id/submit", async (request: any, reply) => {
    const storeId = guard(request, reply);
    if (!storeId) return;
    const payout = getMerchantPayout(request.params.id, storeId);
    if (!payout) return reply.code(404).send(deps.envelope(request.id, null, { error: "Withdrawal not found." }));
    if (payout.status === "sent") return deps.envelope(request.id, publicPayout(payout), { simulation: false, executed: true });
    if (payout.status === "submitting") {
      return reply.code(409).send(deps.envelope(request.id, publicPayout(payout), { error: "This withdrawal is already being submitted." }));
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
    const claim = claimMerchantPayoutSubmission(payout.id, Date.now(), storeId);
    if (!claim) {
      const current = getMerchantPayout(payout.id, storeId);
      if (current?.status === "sent") return deps.envelope(request.id, publicPayout(current), { simulation: false, executed: true });
      return reply.code(409).send(deps.envelope(request.id, current ? publicPayout(current) : current, { error: "This withdrawal is already being submitted or is no longer waiting for your signature." }));
    }
    const prepared = claim.prepared;
    try {
      const result = await submitClientTransfer(signedTxHex, prepared);
      for (const vtxoId of prepared.inputVtxoIds ?? [prepared.inputVtxoId]) {
        if (vtxoId) markVtxoSpent(vtxoId);
      }
      releaseVtxoReservation(payout.id);
      if (result.change) addExtraCredit({ ...result.change, storeId });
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
      return deps.envelope(request.id, updated ? publicPayout(updated) : updated, { simulation: false, executed: true });
    } catch (error) {
      // Ambiguous failure: the transfer may have committed. Keep the input
      // held and the prepared transfer intact for a retry; do not free it.
      const current = failMerchantPayoutSubmission(payout.id) ?? getMerchantPayout(payout.id, storeId);
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(409).send(deps.envelope(request.id, current ? publicPayout(current) : current, { error: message, simulation: false, executed: false }));
    }
  });


  /* ------------------------------------------------ webhook endpoints
   * Self-serve endpoints: console-only (session/operator/demo), like API
   * keys and settings. Store API keys are denied by scope resolution in
   * commerce-auth.ts and again by the consoleOnly guard here; a
   * webhooks:manage key may read deliveries and redeliver (below), but
   * cannot create endpoints, rotate secrets, or fire test deliveries.
   * Every lookup is store-scoped: another store's endpoint id answers 404.
   */

  app.get("/api/webhook-endpoints", async (request: any, reply) => {
    const storeId = guard(request, reply, { consoleOnly: true });
    if (!storeId) return;
    return deps.envelope(request.id, { endpoints: listWebhookEndpoints(storeId) });
  });

  app.post("/api/webhook-endpoints", async (request: any, reply) => {
    const storeId = guard(request, reply, { consoleOnly: true });
    if (!storeId) return;
    const rawUrl = typeof request.body?.url === "string" ? request.body.url.trim() : "";
    const url = rawUrl ? validatedEndpointUrl(rawUrl) : null;
    if (!url) return reply.code(400).send(deps.envelope(request.id, null, { error: ENDPOINT_URL_ERROR }));
    const description = deps.optionalText(request.body?.description, 120);
    if (description === null) return reply.code(400).send(deps.envelope(request.id, null, { error: "description must be plain text" }));
    try {
      const created = createWebhookEndpoint({ url, description: description || undefined, storeId });
      // The signing secret rides this response only; it is never listed again.
      return reply.code(201).send(deps.envelope(request.id, { ...created.endpoint, secret: created.secret }));
    } catch (error) {
      return reply.code(409).send(deps.envelope(request.id, null, { error: error instanceof Error ? error.message : String(error) }));
    }
  });

  app.patch("/api/webhook-endpoints/:id", async (request: any, reply) => {
    const storeId = guard(request, reply, { consoleOnly: true });
    if (!storeId) return;
    if (!getWebhookEndpoint(request.params.id, storeId)) {
      return reply.code(404).send(deps.envelope(request.id, null, { error: "Webhook endpoint not found." }));
    }
    const body = request.body ?? {};
    const patch: { url?: string; description?: string; enabled?: boolean } = {};
    if (body.url !== undefined) {
      const url = typeof body.url === "string" ? validatedEndpointUrl(body.url.trim()) : null;
      if (!url) return reply.code(400).send(deps.envelope(request.id, null, { error: ENDPOINT_URL_ERROR }));
      patch.url = url;
    }
    if (body.description !== undefined) {
      const description = deps.optionalText(body.description, 120);
      if (description === null) return reply.code(400).send(deps.envelope(request.id, null, { error: "description must be plain text" }));
      patch.description = description ?? "";
    }
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== "boolean") return reply.code(400).send(deps.envelope(request.id, null, { error: "enabled must be true or false" }));
      patch.enabled = body.enabled;
    }
    const updated = updateWebhookEndpoint(request.params.id, storeId, patch);
    if (!updated) return reply.code(404).send(deps.envelope(request.id, null, { error: "Webhook endpoint not found." }));
    return deps.envelope(request.id, updated);
  });

  app.delete("/api/webhook-endpoints/:id", async (request: any, reply) => {
    const storeId = guard(request, reply, { consoleOnly: true });
    if (!storeId) return;
    if (!deleteWebhookEndpoint(request.params.id, storeId)) {
      return reply.code(404).send(deps.envelope(request.id, null, { error: "Webhook endpoint not found." }));
    }
    return deps.envelope(request.id, { deleted: true });
  });

  app.post("/api/webhook-endpoints/:id/rotate-secret", async (request: any, reply) => {
    const storeId = guard(request, reply, { consoleOnly: true });
    if (!storeId) return;
    const rotated = rotateWebhookEndpointSecret(request.params.id, storeId);
    if (!rotated) return reply.code(404).send(deps.envelope(request.id, null, { error: "Webhook endpoint not found." }));
    return deps.envelope(request.id, { ...rotated.endpoint, secret: rotated.secret });
  });

  app.post("/api/webhook-endpoints/:id/test", async (request: any, reply) => {
    const storeId = guard(request, reply, { consoleOnly: true });
    if (!storeId) return;
    if (!getWebhookEndpoint(request.params.id, storeId)) {
      return reply.code(404).send(deps.envelope(request.id, null, { error: "Webhook endpoint not found." }));
    }
    const delivery = await deps.sendTestWebhook(request.params.id, storeId);
    if (!delivery) return reply.code(404).send(deps.envelope(request.id, null, { error: "Webhook endpoint not found." }));
    return deps.envelope(request.id, delivery);
  });

  app.get("/api/webhooks", async (request: any, reply) => {
    const storeId = guard(request, reply);
    if (!storeId) return;
    const rows = deps.publicWebhookLogs(storeId);
    const simulation = rows.length === 0 || rows.every((row) => {
      const payload = (row as { payload?: { simulation?: boolean } }).payload;
      return payload?.simulation !== false;
    });
    return deps.envelope(request.id, rows, { simulation });
  });

  app.post("/api/webhooks/:id/redeliver", async (request: any, reply) => {
    const storeId = guard(request, reply);
    if (!storeId) return;
    const delivery = await deps.redeliverWebhook(request.params.id, storeId);
    if (!delivery) return reply.code(404).send(deps.envelope(request.id, null, { error: "Delivery not found, or it was recorded without a destination." }));
    return deps.envelope(request.id, delivery);
  });
}

/** A canonical item price, or null. Sats prices stay within the supply. */
function itemPrice(value: unknown, currency: StoreCurrency): string | null {
  const price = fixedAmount(value, currency);
  if (!price) return null;
  if (currency === "sats" && BigInt(price) > 21_000_000n * 100_000_000n) return null;
  return price;
}

/** Exact money math in minor units — a cart total never floats. */
function toMinor(currency: StoreCurrency, amount: string): bigint {
  if (currency === "sats") return BigInt(amount);
  const [whole, frac = ""] = amount.split(".");
  return BigInt(whole) * 100n + BigInt((frac + "00").slice(0, 2));
}

function fromMinor(currency: StoreCurrency, minor: bigint): string {
  if (currency === "sats") return minor.toString();
  return `${minor / 100n}.${String(minor % 100n).padStart(2, "0")}`;
}

function lineTotal(currency: StoreCurrency, unitPrice: string, quantity: number): string {
  return fromMinor(currency, toMinor(currency, unitPrice) * BigInt(quantity));
}

function cartTotals(lines: PosCartLine[]): Array<{ currency: StoreCurrency; amount: string }> {
  const order: StoreCurrency[] = [];
  const sums = new Map<StoreCurrency, bigint>();
  for (const line of lines) {
    if (!sums.has(line.currency)) order.push(line.currency);
    sums.set(line.currency, (sums.get(line.currency) ?? 0n) + toMinor(line.currency, line.lineTotal));
  }
  return order.map((currency) => ({ currency, amount: fromMinor(currency, sums.get(currency)!) }));
}

/** "2× Coffee, 1× Cake" (+ the merchant's note), fitted to the memo cap. */
function cartMemo(lines: PosCartLine[], note?: string): string {
  const parts = lines.map((line) => `${line.quantity}× ${line.name}`);
  let summary = parts.join(", ");
  while (summary.length > 160 && parts.length > 1) {
    parts.pop();
    summary = `${parts.join(", ")} +${lines.length - parts.length} more`;
  }
  if (summary.length > 180) summary = `${summary.slice(0, 179)}…`;
  const memo = note ? `${summary} — ${note}` : summary;
  return memo.length > 200 ? `${memo.slice(0, 199)}…` : memo;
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
  // Persist every real quote (rememberPrices refuses the stand-in), so the
  // last-good price survives restarts via durable sync.
  rememberPrices(prices);
  return { sats, prices, canonical };
}
