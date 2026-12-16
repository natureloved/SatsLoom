# Transactional persistence migration design

Status: design only. No code in this change. Grounded in `main` at `bc2f951`
(suite 247/247) and in the code as read on 2026-12-15. A concurrent change is
adding an app-level VTXO reservation (token + TTL) to `apps/api/src/commerce.ts`;
this design assumes that shape lands and gives it a database home, but does not
depend on its exact field names.

## 0. Summary and recommendation

Today SatsLoom's state is a set of JSON documents under one data directory
(`apps/api/src/data-dir.ts`), held in process memory as `Map`s, written back
whole-file, and mirrored whole-file into Neon Postgres
(`satsloom_documents(key, body jsonb, updated_at)`,
`apps/api/src/durable-sync.ts`). That design is honest about what it is —
`storage.ts` says so in its own docstring — and the recent reliability work
(idempotency reservation, webhook outbox, Lightning request persistence,
double-pay guards, opt-in vault encryption) has closed the worst single-process
holes. What it cannot give us, by construction:

- **Atomicity across documents.** A credit touches the invoice aggregate, the
  payout/settlement record, the webhook outbox, and sometimes `commerce.json`
  (spent VTXO, change credit). Those are separate whole-file writes, debounced
  independently, mirrored to Neon on another debounce. A crash between them
  leaves a state no single document describes.
- **Uniqueness enforced anywhere but in memory.** Exactly-once credit per
  payment hash, one active reservation per VTXO, one webhook delivery per
  event+destination, one refund per invoice: all are `Map`/`Array` checks in
  one process. A second instance, or a restart that loses the last debounced
  write, silently voids them.
- **A safe failure mode for corrupt state.** `PersistentStore.load()` catches a
  parse error and starts empty (`apps/api/src/storage.ts`); `loadCommerce()`
  does the same. On the Render free instance, "empty" then gets mirrored to
  Neon by durable-sync, and `DELETE_STALE_SQL` deletes every `dir:%` document
  not present locally. The mirror that exists to survive sleep can therefore
  propagate an empty or partial local directory over the seeded live state.

The migration moves the money-bearing collections into relational tables in the
**same Neon database**, behind an env gate that defaults off, with the seeded
`satsloom_documents` rows left valid throughout. Vault secret-bearing files
stay as documents (Section 2.13 gives the rationale); everything that needs a
unique constraint or a multi-row transaction moves.

Recommended cutover, in one paragraph: land additive schema + backfill +
verification tooling with the gate off; backfill from `satsloom_documents` and
prove row counts and canonical hashes match; run a shadow phase where
documents stay authoritative and Postgres receives the same mutations
best-effort with a compare job reporting divergence; flip during a short
quiesced window (mutations paused, final sync flushed, final backfill,
verify, gate on, manual Render deploy); keep a reverse document mirror during
a burn-in so rollback is "quiesce, export, gate off"; only after burn-in,
scope durable-sync down to the vault/fund documents and retire the migrated
document keys by explicit operator action. Section 4 details each step and its
rollback.

Non-goal up front: this does not make SatsLoom multi-instance. It makes the
invariants enforceable and the writes atomic on the single Render instance we
have, and removes persistence as the blocker if a second instance is ever
wanted. The remaining blockers (in-memory watchers, SSE clients, rate limits,
vault runtimes) are listed in Section 6.3.

---

## 1. Current-state inventory

### 1.1 Where state lives

One data directory (`satsloomDataDir()`: `SATSLOOM_DATA_DIR`, else the
directory of `SATSLOOM_DATA_FILE`, else `./.data`; on Render
`/tmp/satsloom` per `render.yaml`). Every JSON file under it is mirrored to
Neon as `dir:<relative-path>` by `collectDocuments()` in
`apps/api/src/durable-sync.ts`, hydrated back to disk on boot before the store
loads (`hydrateDurableFiles()` in `apps/api/src/server.ts`), and re-uploaded
on a 200 ms debounce after any writer calls `scheduleDurableSync()`, plus a
flush on SIGTERM/SIGINT. The pool is `max: 1`.

| Document | Path (relative) | Writer(s) | Contents |
|---|---|---|---|
| Main store | `satsloom.json` (`SATSLOOM_DATA_FILE`) | `PersistentStore` (`apps/api/src/storage.ts`), driven by `persist()`/`persistNow()` in `server.ts` | See 1.2 — eleven collections in one document |
| Commerce | `commerce.json` (`SATSLOOM_COMMERCE_FILE`) | `persist()` in `apps/api/src/commerce.ts`, called by every mutator there; routes in `commerce-routes.ts` | Settings, API keys, payment links, merchant payouts, change credits, spent VTXOs, last prices |
| Merchant vault | `tachi-merchant-vault.json` | `persist()` in `apps/api/src/tachi-merchant-vault.ts` | Public key / demo vault record, mnemonic (plaintext or `enc:v1:`), consumed deposit outpoints (`txid:vout`; legacy bare txids wildcard) |
| Customer vault | `tachi-customer-vault.json` | `persist()` in `apps/api/src/tachi-customer-vault.ts` | Vault record, mnemonic, funding outpoint mapping, top-up state |
| Fund jobs | `tachi-fund-jobs/<jobId>.json` | `persistEntry()` in `apps/api/src/tachi-fund.ts` | One disposable vault per job: stage, tx records, mnemonic |
| Pay-to-vault payments | `tachi-payments/<paymentId>.json` | `persistEntry()` in `apps/api/src/tachi-pay-vault.ts` | Deposit watch state, registration, prior-VTXO snapshot. No mnemonic |
| Instant payments | `tachi-instant-payments/<paymentId>.json` | `persistEntry()` in `apps/api/src/tachi-pay-instant.ts` | Transfer state. No mnemonic |

Writes are tmp-file + rename (atomic on local disk, mode 0600, no `fsync`).
The main store write is debounced 150 ms (`saveDebounced`); `persistNow()`
flushes synchronously for Lightning requests and webhook enqueue. The Neon
mirror is a further 200 ms debounce with a serialised promise chain; a failed
sync is logged and retried only when the next write schedules one (or at
shutdown flush).

Two gaps worth naming because the migration must not inherit them:

1. At `bc2f951`, `commerce.ts` `persist()` does **not** call
   `scheduleDurableSync()`. A commerce-only change (API key created, payout
   recorded, VTXO marked spent) reaches Neon only when some other writer
   schedules a sync, or at shutdown flush. On a sleeping free instance that
   window is real: the local file is on `/tmp`.
2. `DELETE_STALE_SQL` deletes any `dir:%` row whose file is absent locally at
   sync time. Combined with hydrate-on-boot this is normally consistent, but
   any path that starts with a partial/empty data directory and then syncs —
   corrupt store parsed as empty, a seed applied under a live instance, a
   future code change that stops writing a file — deletes the Neon copy. This
   is the single most dangerous interaction for the cutover (Section 4.6).

### 1.2 Collections inside `satsloom.json`

`StoreData` in `apps/api/src/storage.ts`. All are loaded into `Map`s in
`server.ts` at boot and mutated in place; `persist()` serialises the whole
thing (bigints as strings).

| Collection | Key | Value | Writers (in `server.ts` unless noted) |
|---|---|---|---|
| `aggregates` | invoice id | `InvoiceAggregate` (`packages/domain/src/index.ts`): invoice, lifecycle, decision, settlement, fallback history, purpose, checkout token hash, timeline events (capped 100), amount received, `tachiCredit`, locked pricing, sandbox flag, payment link id | Invoice creation (merchant, checkout, x402, payment-link), `onRailObservation`, `markTachiInvoiceSettled`, refund route, settle routes, `publishInvoiceEvent` (timeline) |
| `quotes` | invoice id | `RouteQuote` (routes with capacity/fee sats) | Invoice creation (`createDemoQuote`) |
| `transactions` | settlement txid | `Settlement` (`packages/shared/src/index.ts`) | `markTachiInvoiceSettled`, settle routes |
| `refunds` | invoice id | Refund record (simulation or executed Tachi refund; `any`-typed) | `POST /api/invoices/:id/refund` |
| `payouts` | **overloaded**: invoice id for a credited Lightning payment; payout id for simulation and live Lightning payouts | Credit record (payment hash, preimage, amount msat/sats) or payout record | `onRailObservation`, `POST /api/payouts` (simulation), `POST /api/live/payouts` |
| `webhookLogs` | array, capped 500 | `WebhookLog` — display projection of the outbox entry | `syncWebhookLog` |
| `webhookUrls` | invoice id | Per-invoice webhook destination | Invoice creation |
| `idempotencyRecords` | `"<scope>:<key>"` | `{scope, requestHash, response, createdAt}`; 24 h TTL, pruned past 10,000 | `rememberIdempotentResponse` (scopes: `invoice.create`, `checkout.session`, `pay.button`) |
| `reservedLiquiditySats` | scalar string | Simulation liquidity reservation total | `POST /api/payouts` |
| `lightningRequests` | payment hash | `StoredLightningRequest` (`apps/api/src/lightning-requests.ts`): invoice id + BOLT11 request | `registerLightningRequest`; pruned after settle/expiry + 7-day grace in reconcile |
| `webhookOutbox` | array; delivered/dead capped 500 each, pending never pruned | `WebhookOutboxEntry`: event id, destination, payload, attempts, next attempt | `WebhookOutbox` (`apps/api/src/webhook-outbox.ts`) via `enqueueWebhook`/`attemptWebhook` |

### 1.3 Collections inside `commerce.json`

`CommerceState` in `apps/api/src/commerce.ts`, module-level singleton loaded at
import (`loadCommerce()`), mutated by exported functions, persisted whole-file
on each mutation:

| Collection | Contents | Writers |
|---|---|---|
| `settings` | Currency, sandbox flag, store webhook URL | `updateStoreSettings` |
| `keys` | API keys: id, label, prefix, **sha256 hash only**, scopes, sandbox, created/revoked | `createApiKey` (max 25 active), `revokeApiKey` |
| `links` | Payment links (fixed/open, currency, amount, active) | `createPaymentLink`, `disablePaymentLink` |
| `payouts` | `MerchantPayout[]`, capped 500: amount, destination, status (`sent`/`not-sent`/`failed`/`awaiting-signature`), transfer hash, fee, unsigned `PreparedTransfer` until signed | `addMerchantPayout`, `updateMerchantPayout` (routes in `commerce-routes.ts`) |
| `credits` | `SpendableCredit[]` — change outputs from withdrawals | `addExtraCredit` |
| `spentVtxos` | VTXO ids already spent by a withdrawal/refund path | `markVtxoSpent` |
| `lastPrices` | Last non-fallback BTC prices (`apps/api/src/rates.ts`) | `rememberPrices` |

Spendable merchant credit is **derived, not stored in one place**:
`instantCredits()` in `server.ts` scans settled aggregates' `tachiCredit`
minus `spentVtxoIds()`, and the payout routes union that with
`extraCredits()` (change) minus `reservedVtxoIds()` (inputs of
`awaiting-signature` payouts). Three sources, two documents, one invariant
("a VTXO funds at most one withdrawal") enforced by filtering at read time.

### 1.4 Vault and Tachi documents

- **Merchant vault** (`tachi-merchant-vault.ts`): singleton. Either a
  merchant-held x-only public key (no secret) or the server-held demo vault
  (mnemonic, signet only). Also carries `consumedDepositTxids` — `txid:vout` entries (legacy bare
  txids wildcard the transaction) stopping a pay-to-vault deposit output
  being matched to a second invoice.
  That list is a money invariant living inside a secret-bearing document.
- **Customer vault** (`tachi-customer-vault.ts`): singleton demo vault with
  mnemonic, plus the `funding` outpoint mapping (the one spendable VTXO) and
  top-up state. The funding mapping is authoritative for instant payments and
  is re-recorded to the change VTXO after each payment.
- **Fund jobs** (`tachi-fund.ts`): one file per job, mnemonic included, stage
  machine resumed on restart. Stage writes after creation are best-effort.
- **Pay-to-vault / instant payments**: one file per payment, no secrets, stage
  machine, `onSettled` callback re-attached on restore. Instant payments found
  mid-transfer (`paying`) at restore are marked failed, never resumed.
- **Vault encryption** (`apps/api/src/vault-secret.ts`): opt-in
  `SATSLOOM_VAULT_KEY`, AES-256-GCM `enc:v1:` envelope on the mnemonic field
  only; legacy plaintext reads pass through; an encrypted record with a
  missing/wrong key throws and the ciphertext is carried forward unmodified
  (`sealedMnemonic` in the merchant vault) so a later correct key recovers it.

### 1.5 Invariants currently enforced only in-process

Each of these is correct today **iff** there is exactly one process and it
does not lose its last debounced writes. None survives a second instance.

| Invariant | Mechanism today | Where |
|---|---|---|
| Exactly-once Lightning credit per payment hash | Lifecycle check (`SETTLED` → no-op), rail-level duplicate verdict, `payouts.set(invoiceId, …)` overwrite | `onRailObservation` in `server.ts`; `packages/rails` |
| Exactly-once Tachi settle per invoice | Lifecycle check in `markTachiInvoiceSettled`; one in-flight payment per invoice across both rails | `server.ts` (`inFlightTachiPayment`), start guards in `tachi-pay-instant.ts` / `tachi-pay-vault.ts` |
| Deposit outpoint credited once | `consumedDepositTxids` array check + exact-amount match + prior-VTXO snapshot attribution | `tachi-merchant-vault.ts`, `tachi-pay-vault.ts` |
| Idempotent creation (concurrent) | Synchronous in-memory reservation map; joiners await the one outcome; different body → 409 | `apps/api/src/idempotency.ts`, `withIdempotency` in `server.ts` |
| Idempotent replay (sequential) | Persisted record cache, 24 h | `cachedIdempotentResponse` in `server.ts` |
| Webhook delivery dedupe | Array scan on `(eventId, deliveryUrl)` | `WebhookOutbox.enqueue` |
| Webhook single attempt at a time | `webhookAttemptsInFlight` set; one timer | `server.ts` |
| VTXO spent once (withdrawal) | Read-time filtering: spent list + reserved-from-awaiting-signature; concurrent prepare race is what the in-flight `commerce.ts` reservation fix addresses | `commerce.ts`, `commerce-routes.ts` |
| Refund once per invoice | `refunds.get(invoiceId)?.executed` check before executing | Refund route in `server.ts` |
| Settlement executed once | `executionStarted` flag + `settlementJobs` promise map | `packages/domain`, `server.ts` |
| Customer funding VTXO spent once | Single `funding` mapping; top-up single-run flag | `tachi-customer-vault.ts` |
| API key cap / uniqueness | Count check; hash lookup by scan with `timingSafeEqual` | `commerce.ts` |
| Rate limits | In-memory buckets | `server.ts` (stays in-process; see non-goals) |

Also in-process only, by design or by accident: `paymentRequests` +
`PaymentCorrespondence` (rebuilt from `lightningRequests` on boot),
`liveMacaroons` (rebuilt for credited x402 invoices on boot), SSE
`eventClients`, the invoice watcher, webhook timer, vault adapter runtimes.
Persistence migration does not need to move these, but Section 3.7 notes which
ones need claim/lease semantics before any second instance.

### 1.6 Failure modes of the current design (the honest list)

1. Crash inside the 150 ms store debounce + 200 ms mirror debounce: the last
   mutation(s) exist nowhere. `persistNow()` narrows this for Lightning
   requests and webhook enqueue only.
2. Crash between documents: e.g. payout submit marks VTXO spent and adds
   change credit in `commerce.json`, but the invoice aggregate in
   `satsloom.json` was not yet flushed (or vice versa). No reconciliation pass
   compares them.
3. Corrupt/unreadable document → empty state → mirrored over Neon, with
   delete-stale removing sibling documents absent locally.
4. Whole-file last-writer-wins: any future second writer (second instance,
   manual seed under a live instance) silently overwrites.
5. Caps are silent data loss by design: webhook logs/outbox history 500,
   merchant payouts 500, invoice timeline 100, idempotency 10,000/24 h.
   Acceptable for display history; not acceptable if any of those rows is the
   only record of money movement (merchant payout history is close).
6. No query surface: every read is a full in-memory scan; fine at current
   scale, and not the reason for this migration.

---

## 2. Target schema

Conventions:

- Same Neon database as `satsloom_documents`. New tables only; nothing is
  dropped or altered in place during cutover.
- Money is `bigint` sats (`amount_msat bigint` where the rail speaks msat).
  No floats, no numeric-for-money. Fiat locked prices keep their string form
  in `jsonb` (they are display/audit data, never arithmetic inputs after
  creation — the sats amount is the column).
- Timestamps are `timestamptz`. Existing ISO strings parse into them;
  epoch-second fields (`PaymentRequest.createdAt/expiresAt`) convert with
  `to_timestamp()`.
- IDs stay `text` with their current formats (invoice ids, `key_…`, `pl_…`,
  UUIDs). No re-keying during migration; backfill must be a faithful copy.
- `jsonb` only for genuinely schemaless or versioned-blob payloads: webhook
  payload, idempotency response body, locked pricing, route-decision scoring
  inputs, prepared-transfer bundle, decoded BOLT11, last prices. Everything
  queried, joined, or constrained is a column.
- Every table gets `created_at timestamptz NOT NULL DEFAULT now()` and, where
  mutable, `updated_at` maintained by the writing transaction (not a trigger —
  explicit, so backfill can preserve original times).
- Status/lifecycle columns are `text` with `CHECK` constraints listing the
  current enum values. Adding a value later is a migration; that friction is
  intentional for money states.
- `merchant_id text NOT NULL DEFAULT 'merchant-demo'` appears where the
  current record already carries it (Tachi payments) or where a future
  multi-merchant split would otherwise need a backfill of a constant
  (invoices, merchant payouts). This is **not** multi-tenancy: auth, settings,
  and vaults remain single-merchant (Section 6.3).

### 2.1 `invoices` (from `aggregates`)

```sql
CREATE TABLE invoices (
  id                  text PRIMARY KEY,
  merchant_id         text NOT NULL DEFAULT 'merchant-demo',
  amount_sats         bigint NOT NULL CHECK (amount_sats > 0),
  amount_received_sats bigint NOT NULL DEFAULT 0 CHECK (amount_received_sats >= 0),
  status              text NOT NULL CHECK (status IN
                        ('created','pending','confirmed','failed','refunded')),
  lifecycle           text NOT NULL CHECK (lifecycle IN
                        ('CREATED','QUOTED','PAYMENT_PENDING','PAYMENT_CONFIRMED',
                         'ROUTE_SELECTED','SETTLING','SETTLED','QUOTE_EXPIRED',
                         'INSUFFICIENT_LIQUIDITY','SETTLEMENT_FAILED',
                         'FALLBACK_SELECTED','REFUND_REQUIRED','REFUNDED')),
  execution_started   boolean NOT NULL DEFAULT false,
  purpose             text CHECK (purpose IN ('x402-demo','x402-live')),
  sandbox             boolean NOT NULL DEFAULT false,
  memo                text,
  order_id            text,
  buyer_email         text,
  redirect_url        text,
  checkout_token_hash text,
  webhook_url         text,            -- replaces webhookUrls map (one per invoice today)
  payment_link_id     text REFERENCES payment_links(id),
  pricing             jsonb,           -- LockedPrice, verbatim
  decision            jsonb,           -- RouteDecision incl. scoringInputs (bigint as string)
  version             bigint NOT NULL DEFAULT 1,  -- optimistic concurrency, see 3.1
  created_at          timestamptz NOT NULL,
  expires_at          timestamptz NOT NULL,
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invoices_lifecycle_idx ON invoices (lifecycle, expires_at);
CREATE INDEX invoices_order_id_idx  ON invoices (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX invoices_created_idx   ON invoices (created_at DESC);
```

`order_id` is deliberately **not** unique: nothing today prevents two invoices
sharing an order reference, and inventing that constraint during backfill
would fail on legitimate seeded data. If the owner wants it, it is a separate
product decision (Section 7).

The aggregate's embedded `settlement` and `tachiCredit` do not stay embedded:
settlement becomes a row in `settlements` (2.3), the credit becomes a row in
`spendable_credits` (2.4). `fallbackHistory` and `events` become
`invoice_events` rows (2.2). The read model (`invoiceView` in `server.ts`) is
reassembled by the repository layer; API shapes do not change.

### 2.2 `invoice_events`

```sql
CREATE TABLE invoice_events (
  id          text PRIMARY KEY,        -- the eventId publishInvoiceEvent already mints
  invoice_id  text NOT NULL REFERENCES invoices(id),
  type        text NOT NULL,           -- 'payment.received', 'invoice.settled', ...
  simulation  boolean NOT NULL,
  data        jsonb,                   -- payload as published (nullable for backfilled timeline rows)
  created_at  timestamptz NOT NULL
);
CREATE INDEX invoice_events_invoice_idx ON invoice_events (invoice_id, created_at);
```

Today the timeline is capped at 100 per invoice and carries no payload; the
webhook outbox carries the payload. After migration the event row is written
in the same transaction as the state change and the outbox rows (Section 3.2),
which is what makes "the event happened iff the money moved" true. Retention
replaces the cap (Section 7).

### 2.3 `settlements` (from `transactions` + embedded `aggregate.settlement`)

```sql
CREATE TABLE settlements (
  id                 text PRIMARY KEY,
  invoice_id         text NOT NULL REFERENCES invoices(id),
  route_id           text NOT NULL,
  status             text NOT NULL CHECK (status IN
                       ('not_started','pending','settled','fallback','failed','refund_required')),
  txid               text,
  vtxo_id            text,
  explorer_url       text,
  bitcoin_explorer_url text,
  error              text,
  simulation         boolean NOT NULL,
  late               boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
-- One settled settlement per invoice, ever.
CREATE UNIQUE INDEX settlements_one_settled_per_invoice
  ON settlements (invoice_id) WHERE status = 'settled';
-- An external transaction settles at most one invoice.
CREATE UNIQUE INDEX settlements_txid_unique
  ON settlements (route_id, txid) WHERE txid IS NOT NULL AND simulation = false;
CREATE INDEX settlements_invoice_idx ON settlements (invoice_id);
```

Backfill note: `transactions` is keyed by txid and the same settlement also
lives inside its aggregate. Backfill deduplicates on settlement `id`, then on
`(route_id, txid)`; a mismatch between the two copies is a verification
failure to surface, not to silently resolve (Section 4.3).

### 2.4 `payment_credits` and `spendable_credits`

The overloaded `payouts` map splits into three tables by meaning:
`payment_credits` (value received), `spendable_credits` (VTXOs the merchant
can spend), and `simulation_payouts` / live payouts (2.10). This split is the
core of the design; do not re-merge them.

```sql
CREATE TABLE payment_credits (
  id            text PRIMARY KEY,
  invoice_id    text NOT NULL REFERENCES invoices(id),
  rail          text NOT NULL,         -- 'lightning', 'tachi-pay-instant', 'tachi-pay-vault'
  external_id   text NOT NULL,         -- payment hash (LN) / transfer hash / registration hash
  payment_hash  text,                  -- LN only, lowercase hex
  preimage      text,                  -- LN only; see note below
  amount_sats   bigint NOT NULL CHECK (amount_sats >= 0),
  amount_msat   bigint,
  surplus_msat  bigint,
  vtxo_id       text,                  -- Tachi rails
  network       text,
  mode          text,
  verification  text,                  -- 'preimage-sha256', etc.
  simulation    boolean NOT NULL DEFAULT false,
  settled_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (rail, external_id)
);
-- Exactly-once credit per payment hash, across all rails and invoices.
CREATE UNIQUE INDEX payment_credits_payment_hash_unique
  ON payment_credits (payment_hash) WHERE payment_hash IS NOT NULL;
CREATE INDEX payment_credits_invoice_idx ON payment_credits (invoice_id);
```

Preimage note: today the credit record stores the preimage and the x402 path
verifies a presented preimage against the payment hash. Keeping the column
preserves backfill fidelity; whether to keep storing it long-term (it is a
bearer proof for that one payment) is an owner decision in Section 7. It must
never be returned by invoice reads — that rule already exists for the
checkout view and carries over.

```sql
CREATE TABLE spendable_credits (
  vtxo_id       text PRIMARY KEY,
  owner_xonly   text,                  -- merchant key that can spend it, when known
  rail          text NOT NULL,         -- 'tachi-pay-instant' today
  funding_txid  text NOT NULL,
  funding_vout  integer NOT NULL CHECK (funding_vout >= 0),
  amount_sats   bigint NOT NULL CHECK (amount_sats > 0),
  source        text NOT NULL CHECK (source IN
                  ('instant-payment','payout-change','refund-change','backfill')),
  invoice_id    text REFERENCES invoices(id),   -- set for instant-payment source
  payout_id     text,                           -- set for payout-change source (FK added with merchant_payouts)
  status        text NOT NULL DEFAULT 'available'
                  CHECK (status IN ('available','reserved','spent')),
  spent_by      text,                  -- payout id / refund id / 'external'
  spent_at      timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (funding_txid, funding_vout)
);
CREATE INDEX spendable_credits_available_idx
  ON spendable_credits (status, amount_sats) WHERE status = 'available';
```

This one table replaces all three current sources: settled aggregates'
`tachiCredit` (`source='instant-payment'`), `commerce.credits`
(`source='payout-change'`), and `commerce.spentVtxos` (`status='spent'`).
Backfill must reconcile overlaps: a VTXO in both `tachiCredit` and
`spentVtxos` lands as `spent`; a change credit whose VTXO is also an
aggregate credit is one row, not two. The `UNIQUE (funding_txid,
funding_vout)` constraint is the outpoint-level guard behind the VTXO-id one.

Customer-vault funding is the same shape with a different owner; it stays in
the customer vault document for now (Section 2.13) but its spend is guarded by
a `vtxo_reservations` row (2.9) so instant payments get the same
one-spender guarantee as payouts.

### 2.5 `lightning_requests`

```sql
CREATE TABLE lightning_requests (
  payment_hash   text PRIMARY KEY,     -- lowercase hex
  invoice_id     text NOT NULL REFERENCES invoices(id),
  rail           text NOT NULL,
  rail_request_id text NOT NULL,
  amount_msat    bigint NOT NULL CHECK (amount_msat > 0),
  bolt11         text NOT NULL,        -- PaymentRequest.invoice
  network        text NOT NULL,
  mode           text NOT NULL,
  description    text NOT NULL DEFAULT '',
  onchain_uri    text,
  decoded        jsonb NOT NULL,       -- DecodedInvoice, verbatim
  state          text NOT NULL DEFAULT 'pending'
                   CHECK (state IN ('pending','paid','expired','cancelled','unknown')),
  created_at     timestamptz NOT NULL,
  expires_at     timestamptz NOT NULL,
  pruned_at      timestamptz           -- soft-prune; see retention, Section 7
);
CREATE INDEX lightning_requests_invoice_idx ON lightning_requests (invoice_id);
CREATE INDEX lightning_requests_watch_idx
  ON lightning_requests (expires_at) WHERE state = 'pending' AND pruned_at IS NULL;
```

One row per payment hash is the constraint the in-memory
`paymentRequests`/`correspondence` maps assume. An invoice may have several
requests over its life (re-issue), so `invoice_id` is indexed, not unique.
Restore-on-boot becomes `SELECT … WHERE pruned_at IS NULL`, and reconcile
semantics in `lightning-requests.ts` are unchanged — only the storage moves.
The 7-day prune becomes `pruned_at = now()` plus a later hard delete, so a
prune bug is recoverable during burn-in.

### 2.6 `idempotency_records`

```sql
CREATE TABLE idempotency_records (
  scope           text NOT NULL,       -- 'invoice.create', 'checkout.session', 'pay.button'
  key             text NOT NULL,
  request_hash    text NOT NULL,
  status          text NOT NULL CHECK (status IN ('pending','completed','failed')),
  response_status integer,
  response_body   jsonb,
  resource_id     text,                -- invoice id etc., when the outcome created one
  lease_expires_at timestamptz,        -- pending rows only; see 3.3
  created_at      timestamptz NOT NULL DEFAULT now(),
  completed_at    timestamptz,
  expires_at      timestamptz NOT NULL,  -- created_at + 24h, matching today
  PRIMARY KEY (scope, key)
);
CREATE INDEX idempotency_records_expiry_idx ON idempotency_records (expires_at);
```

Today only completed outcomes are persisted and the map key is
`"<scope>:<key>"` with the scope also inside the record. Backfill splits on
the known scope prefix (keys may themselves contain `:` — the header regex in
`server.ts` allows it), and imports rows as `status='completed'` with their
original `created_at`; rows already past 24 h are imported expired or skipped
with a count in the backfill report, never resurrected as fresh.

### 2.7 `webhook_outbox` (absorbs `webhookLogs`)

```sql
CREATE TABLE webhook_outbox (
  id              text PRIMARY KEY,    -- delivery id, as today
  event_id        text NOT NULL REFERENCES invoice_events(id),
  invoice_id      text NOT NULL REFERENCES invoices(id),
  event           text NOT NULL,
  destination_url text NOT NULL,       -- full URL; origin derived for display
  payload         jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','delivered','dead')),
  attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL,
  claim_token     text,                -- set while a worker holds the delivery
  claimed_until   timestamptz,
  last_status     integer,
  last_error      text,
  event_at        timestamptz NOT NULL,  -- signed-body timestamp; stable across retries
  delivered_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, destination_url)
);
CREATE INDEX webhook_outbox_due_idx
  ON webhook_outbox (next_attempt_at) WHERE status = 'pending';
CREATE INDEX webhook_outbox_invoice_idx ON webhook_outbox (invoice_id, created_at DESC);
```

`webhookLogs` is a display projection of the same rows (`syncWebhookLog`
mirrors entry → log); after migration the log API reads this table and strips
`destination_url` to origin exactly as `publicWebhookLogs` does today.
Backfill imports outbox entries as authoritative and logs that have no outbox
entry (pre-outbox history, or entries pruned from one cap but not the other)
as `delivered`/`dead` rows with `attempts` from the log — flagged in the
backfill report, because a log-only row's payload/destination may be partial.
Redelivery keeps today's semantics: a fresh event id, a fresh row.

### 2.8 Commerce: settings, keys, links

```sql
CREATE TABLE store_settings (
  id           integer PRIMARY KEY CHECK (id = 1),  -- singleton, enforced
  currency     text NOT NULL DEFAULT 'sats' CHECK (currency IN ('sats','USD','NGN')),
  sandbox      boolean NOT NULL DEFAULT false,
  webhook_url  text,
  last_prices  jsonb,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id          text PRIMARY KEY,
  label       text NOT NULL,
  prefix      text NOT NULL,
  hash        text NOT NULL UNIQUE,    -- sha256 hex; secret itself never stored, as today
  scopes      text[] NOT NULL,
  sandbox     boolean NOT NULL,
  created_at  timestamptz NOT NULL,
  revoked_at  timestamptz
);
CREATE INDEX api_keys_active_idx ON api_keys (created_at) WHERE revoked_at IS NULL;

CREATE TABLE payment_links (
  id          text PRIMARY KEY,
  title       text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('fixed','open')),
  currency    text NOT NULL CHECK (currency IN ('sats','USD','NGN')),
  amount      text,                    -- fiat major units or sats, as today; display data
  note        text,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL,
  CHECK (kind = 'open' OR amount IS NOT NULL)
);
```

The 25-active-keys cap becomes a count inside the insert transaction
(`SELECT count(*) … WHERE revoked_at IS NULL` under an advisory lock or
serializable retry — Section 3.6); the unique hash makes lookup an index probe
instead of a scan, with the constant-time compare kept for the matched row.

### 2.9 `merchant_payouts` and `vtxo_reservations`

```sql
CREATE TABLE merchant_payouts (
  id               text PRIMARY KEY,
  merchant_id      text NOT NULL DEFAULT 'merchant-demo',
  amount_sats      bigint NOT NULL CHECK (amount_sats > 0),
  destination      text NOT NULL,
  destination_kind text NOT NULL CHECK (destination_kind IN
                     ('x-only','signet-address','mainnet-address')),
  status           text NOT NULL CHECK (status IN
                     ('preparing','awaiting-signature','submitting',
                      'sent','not-sent','failed','cancelled','expired')),
  executed         boolean NOT NULL DEFAULT false,
  note             text NOT NULL DEFAULT '',
  transfer_hash    text,
  explorer_url     text,
  fee_sats         bigint,
  input_vtxo_id    text,               -- extracted from prepared.inputVtxoId
  prepared         jsonb,              -- PreparedTransfer bundle (PSBT etc.), until signed
  reservation_expires_at timestamptz,
  created_at       timestamptz NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX merchant_payouts_transfer_hash_unique
  ON merchant_payouts (transfer_hash) WHERE transfer_hash IS NOT NULL;
CREATE INDEX merchant_payouts_created_idx ON merchant_payouts (created_at DESC);

CREATE TABLE vtxo_reservations (
  id            text PRIMARY KEY,
  input_vtxo_id text NOT NULL,
  purpose       text NOT NULL CHECK (purpose IN
                  ('payout-prepare','awaiting-signature','server-transfer',
                   'refund','instant-payment')),
  payout_id     text REFERENCES merchant_payouts(id),
  refund_id     text,
  payment_id    text,                  -- tachi_payments.id for instant-payment
  token         text NOT NULL,         -- opaque owner token; only the holder releases/binds
  status        text NOT NULL DEFAULT 'active'
                  CHECK (status IN ('active','released','consumed','expired')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  released_at   timestamptz
);
-- The invariant the whole payout path depends on: one active hold per VTXO.
CREATE UNIQUE INDEX vtxo_reservations_one_active_per_vtxo
  ON vtxo_reservations (input_vtxo_id) WHERE status = 'active';
CREATE INDEX vtxo_reservations_expiry_idx
  ON vtxo_reservations (expires_at) WHERE status = 'active';
```

`preparing`/`submitting`/`cancelled`/`expired` extend today's four statuses
(the concurrent `commerce.ts` fix already adds `cancelled`/`expired` plus
reservation TTLs: 5 min prepare, 30 min awaiting-signature). `preparing` and
`submitting` are internal states the list API may filter or present as their
nearest public equivalent; that presentation choice is part of implementation,
not schema. Reservation rows are kept after release/consume as the audit trail
of who held what, when — today that history does not exist.

Expiry is lazy-plus-sweeper: any attempt to reserve first expires stale active
rows for that VTXO inside the same transaction
(`UPDATE … SET status='expired' WHERE input_vtxo_id=$1 AND status='active'
AND expires_at < now()`), then inserts. The partial unique index makes the
race outcome deterministic regardless of sweeper timing.

### 2.10 Refunds, simulation payouts, quotes, liquidity

```sql
CREATE TABLE refunds (
  id            text PRIMARY KEY,
  invoice_id    text NOT NULL REFERENCES invoices(id),
  amount_sats   bigint NOT NULL CHECK (amount_sats > 0),
  status        text NOT NULL,         -- 'refunded' today; room for 'failed' records
  reason        text NOT NULL DEFAULT '',
  executed      boolean NOT NULL DEFAULT false,
  simulation    boolean NOT NULL,
  method        text,                  -- 'tachi-transfer'
  transfer_hash text,
  explorer_url  text,
  recipient_vtxo_id text,
  fee_sats      bigint,
  created_at    timestamptz NOT NULL
);
-- One executed refund per invoice, ever. Simulation refunds likewise one per invoice today.
CREATE UNIQUE INDEX refunds_one_executed_per_invoice
  ON refunds (invoice_id) WHERE executed = true;
CREATE UNIQUE INDEX refunds_transfer_hash_unique
  ON refunds (transfer_hash) WHERE transfer_hash IS NOT NULL;

CREATE TABLE simulation_payouts (
  id            text PRIMARY KEY,
  amount_sats   bigint NOT NULL CHECK (amount_sats > 0),
  destination   text NOT NULL,         -- label, or BOLT11 for live payouts (see below)
  status        text NOT NULL,         -- 'queued' (sim) / 'completed' (live LN)
  simulation    boolean NOT NULL,
  payment_hash  text,                  -- live LN payouts only
  preimage      text,
  amount_msat   bigint,
  rail          text,
  network       text,
  created_at    timestamptz NOT NULL
);
CREATE UNIQUE INDEX simulation_payouts_payment_hash_unique
  ON simulation_payouts (payment_hash) WHERE payment_hash IS NOT NULL AND simulation = false;

CREATE TABLE route_quotes (
  invoice_id      text PRIMARY KEY REFERENCES invoices(id),
  quoted_at       timestamptz NOT NULL,
  quote_expires_at timestamptz NOT NULL
);
CREATE TABLE route_quote_routes (
  invoice_id   text NOT NULL REFERENCES route_quotes(invoice_id) ON DELETE CASCADE,
  route_id     text NOT NULL,
  source       text NOT NULL,
  capacity_sats bigint NOT NULL,
  fee_sats     bigint NOT NULL,
  estimated_settlement_seconds integer NOT NULL,
  expires_at   timestamptz NOT NULL,
  exit_risk    text NOT NULL,
  timelock_blocks integer,
  available    boolean NOT NULL,
  requires_cooperative_signing boolean NOT NULL,
  simulation   boolean NOT NULL,
  PRIMARY KEY (invoice_id, route_id)
);

CREATE TABLE liquidity_state (
  id integer PRIMARY KEY CHECK (id = 1),
  reserved_sats bigint NOT NULL DEFAULT 0 CHECK (reserved_sats >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
```

Live Lightning payouts (`POST /api/live/payouts`) land in
`simulation_payouts` with `simulation=false` only as a backfill-fidelity
measure; renaming the table to `outgoing_lightning_payments` with a
`simulation` flag is cleaner and is a naming decision for implementation.
Either way they leave the overloaded `payouts` map. Quotes are simulation
data with a real schema, so they get real columns; they are also the first
candidate to drop from migration scope if effort must shrink (Section 6),
since nothing money-bearing reads them after settlement.

### 2.11 `tachi_payments` (pay-to-vault + instant)

```sql
CREATE TABLE tachi_payments (
  id              text PRIMARY KEY,
  rail            text NOT NULL CHECK (rail IN ('tachi-pay-vault','tachi-pay-instant')),
  invoice_id      text NOT NULL REFERENCES invoices(id),
  merchant_id     text NOT NULL DEFAULT 'merchant-demo',
  amount_sats     bigint NOT NULL CHECK (amount_sats > 0),
  status          text NOT NULL,       -- watching|paying / paid / failed
  stage           text NOT NULL,
  network         text NOT NULL,
  vault_address   text,
  merchant_xonly_key text,             -- instant only
  customer_vault_address text,         -- instant only
  deposit_txid    text,                -- pay-to-vault only
  deposit         jsonb,               -- TachiPayVaultTxRecord
  unmatched_deposits jsonb,
  registration    jsonb,               -- {broadcastHash, explorerUrl, vtxoId, feeSats}
  transfer        jsonb,               -- {hash, explorerUrl, merchantVtxoId, changeVtxoId, epoch, feeSats}
  transfer_hash   text,                -- extracted: registration.broadcastHash / transfer.hash
  prior_vtxo_ids  jsonb,               -- pay-to-vault attribution snapshot
  error           text,
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL
);
CREATE UNIQUE INDEX tachi_payments_transfer_hash_unique
  ON tachi_payments (transfer_hash) WHERE transfer_hash IS NOT NULL AND transfer_hash <> '';
-- One non-terminal payment per invoice across both rails (today: inFlightTachiPayment).
CREATE UNIQUE INDEX tachi_payments_one_in_flight_per_invoice
  ON tachi_payments (invoice_id) WHERE status IN ('watching','paying');
CREATE INDEX tachi_payments_invoice_idx ON tachi_payments (invoice_id, created_at DESC);

CREATE TABLE consumed_deposits (
  deposit_txid text PRIMARY KEY,       -- lowercase
  payment_id   text REFERENCES tachi_payments(id),
  invoice_id   text REFERENCES invoices(id),
  amount_sats  bigint,
  consumed_at  timestamptz NOT NULL DEFAULT now()
);
```

`consumed_deposits` is the extraction that matters most in this section: it
takes the double-credit guard out of the merchant vault document so it can
commit in the same transaction as the credit (Section 3.2). The vault
document keeps its copy during shadow/burn-in; after flip the table is
authoritative and the document list is ignored (and eventually removed from
the writer, in the cleanup phase — not before).

### 2.12 Migration bookkeeping

```sql
CREATE TABLE schema_migrations (
  version     integer PRIMARY KEY,
  name        text NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now(),
  checksum    text NOT NULL
);

CREATE TABLE migration_quarantine (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_key  text NOT NULL,           -- satsloom_documents key
  collection  text NOT NULL,
  record_id   text,
  reason      text NOT NULL,
  body        jsonb NOT NULL,          -- the record as found; may contain secrets: treat as such
  created_at  timestamptz NOT NULL DEFAULT now()
);
```

Quarantine is where backfill puts records that cannot satisfy a constraint
(orphan Lightning request for a deleted invoice, duplicate payment hash,
settlement copies that disagree). Backfill never silently drops or merges
money records; it quarantines and reports, and the flip gate requires an
empty-or-explained quarantine (Section 4.3).

### 2.13 Vault records: decision — keep as documents

**Decision: merchant vault, customer vault, and fund-job files stay as JSON
documents in `satsloom_documents`, mirrored by durable-sync, for this
migration.** Rationale:

1. They are singletons (or one-file-per-job) with no relational invariants
   between rows. The invariants they participate in — consumed deposits,
   funding-VTXO single-spend — are extracted to tables above; what remains is
   a secret plus public metadata that is always read and written whole.
2. The secret-handling contract is subtle and already correct:
   `enc:v1:` opt-in encryption, legacy plaintext passthrough, and the
   sealed-ciphertext carry-forward that refuses to overwrite undecryptable
   material (`vault-secret.ts`, `tachi-merchant-vault.ts`). Moving the
   mnemonic into a table column buys nothing and risks breaking that contract
   in exactly the state (wrong/missing key) where recovery matters.
3. Keeping them as documents means durable-sync, hydrate-on-boot, and the
   seeded live vaults keep working unchanged through every cutover phase.
   The migration's blast radius stays on the collections that need
   transactions.
4. Database access already yields these documents today (the README says to
   treat the database as a secret). A table would not change the threat
   model; `SATSLOOM_VAULT_KEY` is the control, and enabling it is orthogonal
   to this migration — though Section 7 recommends deciding it before flip,
   while attention is on the database.

What this decision costs, stated plainly: vault-document writes are not
transactional with table writes. The two places that matter are handled by
ordering, not atomicity: consumed-deposit marking moves to the table (above),
and customer funding re-record after an instant payment becomes
"finalize transaction first, then update funding mapping, with the payment row
carrying enough data (transfer hash, change vout) to rebuild the mapping on
restore if the document write was lost." That rebuild-on-restore rule must be
implemented and tested; it is the price of keeping the document.

Fund jobs likewise stay documents: they hold mnemonics, their stage writes
are already best-effort, and their crash window (broadcast vs persist) is
inherent to the external faucet/deposit flow, not fixable by a transaction.
If fund jobs ever become a product surface rather than a demo flow, revisit.

### 2.14 What does not get a table

Rate-limit buckets, SSE clients, watcher registrations, macaroon map,
settlement job promises, price cache beyond `last_prices`: process state,
rebuilt or disposable. `satsloom_documents` itself stays, permanently, as the
vault/fund document store and the rollback artifact during burn-in.

---

## 3. Transaction boundaries

General rules first; they apply to every flow below.

- **External side effects are never inside a database transaction.** Lightning
  node calls, Tachi daemon broadcasts, webhook HTTP posts, and faucet claims
  happen between transactions, in a reserve → act → finalize pattern. A
  transaction records intent before the act (so a crash is reconcilable) and
  outcome after it. Nothing in this design claims exactly-once for an external
  system; it claims exactly-once *recording* and a deterministic reconciliation
  path for the unknown-outcome window.
- **Lock ordering** (to keep deadlock surface small): idempotency row →
  invoice row → payment/settlement row → spendable credit / reservation →
  outbox. Every multi-row transaction acquires in that order.
- **Invoice row lock as the aggregate lock.** Mutations to an invoice's
  lifecycle take `SELECT … FROM invoices WHERE id=$1 FOR UPDATE`. The
  `version` column is for read-modify-write paths that cannot hold a lock
  across an external call (compare-and-swap on update, retry on mismatch).
- **Pool**: the current durable-sync pool is `max: 1`
  (`apps/api/src/durable-sync.ts`), which would serialise every transaction
  behind webhook claims and watcher credits. Transactional mode needs its own
  pool (suggested `max: 5` on the Neon pooled URL, statement timeout set,
  `application_name` set). Note Neon pooling is PgBouncer transaction mode:
  session-level advisory locks and `LISTEN/NOTIFY` do not survive it; use
  transaction-scoped advisory locks (`pg_advisory_xact_lock`) or row claims,
  which this design does throughout.
- **Isolation**: `READ COMMITTED` plus explicit row locks and unique
  constraints. No flow below needs serializable; the two count-check flows
  (API key cap, liquidity) use a singleton-row lock instead.

### 3.1 Invoice creation (+ quote, webhook URL, idempotency completion)

One transaction: insert invoice, insert quote + routes, insert/complete the
idempotency record with the response body and `resource_id`. A crash either
creates all of it or none; a retry with the same key replays the stored
response. This replaces today's sequence of `aggregates.set` / `quotes.set` /
`webhookUrls.set` / `rememberIdempotentResponse`, each relying on the next
debounced whole-file write.

### 3.2 Credit: exactly-once per payment hash, atomically with state + outbox

The Lightning credit path (`onRailObservation` in `server.ts`) and both Tachi
settle paths (`markTachiInvoiceSettled`) become one shape:

```sql
BEGIN;
-- 1. Claim the credit. The unique constraint is the guard, not a prior SELECT.
INSERT INTO payment_credits (id, invoice_id, rail, external_id, payment_hash, ...)
VALUES (...)
ON CONFLICT (rail, external_id) DO NOTHING
RETURNING id;
--    No row returned  =>  already credited (by us, before a crash, or by a
--    duplicate observation). Roll back / commit empty and return "duplicate".
--    This is the exactly-once decision point.

-- 2. Lock and transition the invoice.
SELECT * FROM invoices WHERE id = $invoice FOR UPDATE;
UPDATE invoices
   SET status = 'confirmed', lifecycle = $next,
       amount_received_sats = $received, version = version + 1, updated_at = now()
 WHERE id = $invoice;

-- 3. Settlement row (Tachi rails) / spendable credit (instant rail).
INSERT INTO settlements (...) VALUES (...);
INSERT INTO spendable_credits (vtxo_id, funding_txid, funding_vout, ...)
VALUES (...) ON CONFLICT (vtxo_id) DO NOTHING;

-- 4. Pay-to-vault only: consume the deposit in the same transaction.
INSERT INTO consumed_deposits (deposit_txid, payment_id, invoice_id, amount_sats)
VALUES (...) ON CONFLICT (deposit_txid) DO NOTHING RETURNING deposit_txid;
--    No row => this deposit already credited something. Abort the credit:
--    raise, roll back everything above, log loudly. Never credit twice.

-- 5. Event + webhook outbox rows, same transaction.
INSERT INTO invoice_events (id, invoice_id, type, simulation, data, created_at)
VALUES ($event_id, ...);
INSERT INTO webhook_outbox (id, event_id, invoice_id, destination_url, ...)
VALUES (...) ON CONFLICT (event_id, destination_url) DO NOTHING;
--    one row per destination (invoice webhook_url, store webhook_url)

COMMIT;
-- Only after commit: SSE publish, webhook wake-up, macaroon binding.
```

Consequences worth stating:

- A crash before commit: no credit, no state change, no webhook. The watcher
  re-observes (Lightning) or the payment record is still non-terminal (Tachi)
  and the flow retries. This is why the credit insert, not the invoice
  update, is step 1: the constraint arbitrates.
- A crash after commit, before webhook delivery: the outbox row is durable
  and pending; delivery resumes on boot. The webhook can no longer be lost by
  losing a debounced file write, and can no longer be sent for a credit that
  rolled back.
- Duplicate observations (watcher + reconcile racing, as
  `lightning-requests.ts` deliberately allows) collapse at step 1. The
  current lifecycle check stays as a fast path, but correctness no longer
  depends on it.
- `publishInvoiceEvent` splits into "record event + enqueue" (in-transaction)
  and "notify" (post-commit). SSE remains best-effort and in-process.

The same shape covers refund finalization (refund row + invoice transition +
event/outbox + credit status `spent`), with the external transfer between the
reservation transaction and this one (3.5).

### 3.3 Idempotency: reserve, then complete

Replaces the in-memory `IdempotencyReservations` map
(`apps/api/src/idempotency.ts`) while preserving its semantics: concurrent
same-body callers join one outcome, different body conflicts immediately,
failed/validation outcomes are not replayed.

Protocol:

1. **Reserve** (short transaction): 
   `INSERT INTO idempotency_records (scope, key, request_hash, status,
   lease_expires_at, expires_at) VALUES (…, 'pending', now() + interval '60
   seconds', now() + interval '24 hours') ON CONFLICT (scope, key) DO
   NOTHING RETURNING …`.
   - Inserted → this caller is the originator; proceed to produce.
   - Conflict → read the existing row:
     - `request_hash` differs → `409` immediately (today's behaviour).
     - `status='completed'` and not expired → replay `response_body` with a
       fresh `requestId` (today's behaviour).
     - `status='pending'` and lease valid → joiner: poll the row (bounded,
       e.g. 100 ms → 1 s backoff, overall cap ~30 s) until completed/failed,
       then replay or, on failure, attempt to become the originator. Polling,
       not `LISTEN/NOTIFY`, because of PgBouncer transaction pooling (above).
     - `status='pending'` and lease expired → the originator died. Take over
       with a conditional update (`… WHERE status='pending' AND
       lease_expires_at < now()`); exactly one taker wins. Takeover is safe
       only because the produce step for all three current scopes creates its
       resource and completes the record in one transaction (3.1): if the
       dead originator had committed, the row would read `completed`; if it
       had not, nothing was created. Any future scope whose produce step has
       external side effects must not use lease takeover without its own
       reconciliation — call this out in the code when adding scopes.
     - `status='failed'` or expired → conditional update back to `pending`
       with a fresh lease, or delete-and-insert; one winner proceeds.
2. **Produce + complete** (one transaction where the scope allows): create the
   resource rows and `UPDATE idempotency_records SET status='completed',
   response_status, response_body, resource_id, completed_at=now() WHERE
   scope AND key AND status='pending'`. If the update matches no row, the
   lease was taken over — roll back the resource creation too. That check is
   the fencing token.
3. **Non-remembered outcomes** (`remember: false` today — validation
   failures): `UPDATE … SET status='failed'` (or delete) so a corrected retry
   proceeds, matching today's release-on-failure.

Requests without an idempotency key behave as today: produce directly, no
record.

### 3.4 Webhook claim-for-delivery

Delivery is at-least-once; the design goal is one *concurrent* attempt per
delivery and no lost deliveries, with receivers deduplicating on `eventId`
(already in the signed body).

```sql
-- Claim a batch of due deliveries. SKIP LOCKED means two workers (or a
-- worker racing the boot-time resume) never claim the same row.
UPDATE webhook_outbox
   SET claim_token = $token, claimed_until = now() + interval '2 minutes',
       updated_at = now()
 WHERE id IN (
   SELECT id FROM webhook_outbox
    WHERE status = 'pending'
      AND next_attempt_at <= now()
      AND (claimed_until IS NULL OR claimed_until < now())
    ORDER BY next_attempt_at
    FOR UPDATE SKIP LOCKED
    LIMIT $batch
 )
RETURNING *;
-- Deliver each outside any transaction (allowlist re-check + signing
-- unchanged from attemptWebhook in server.ts), then finalize conditionally:
UPDATE webhook_outbox
   SET status = 'delivered', attempts = attempts + 1, last_status = $status,
       delivered_at = now(), claim_token = NULL, claimed_until = NULL,
       updated_at = now()
 WHERE id = $id AND claim_token = $token;
-- Failure: attempts+1, next_attempt_at = now() + backoff(attempts)
-- (webhookBackoffMs, unchanged), or status='dead' at WEBHOOK_MAX_ATTEMPTS.
-- A finalize matching no row means the claim expired and another worker owns
-- the row now; the duplicate HTTP post that may have happened is the
-- at-least-once cost, bounded by the claim lease.
```

The in-process timer becomes a wake-up hint only: correctness comes from the
claim query, so a missed timer, a restart, or (later) a second instance
cannot double-claim. `next_attempt_at` polling interval replaces
`nextDueAt()` scheduling as the fallback.

### 3.5 Payout prepare / submit; refund; instant payment

All three spend a VTXO through an external broadcast. Same pattern:

**Prepare (merchant payout, merchant-held key)** — reserve before building,
so the async daemon reads in `prepareClientTransfer`
(`apps/api/src/payout-prepare.ts`) cannot race a second prepare onto the same
input (the race the concurrent `commerce.ts` fix addresses in-process):

```sql
BEGIN;
-- pick a candidate credit (smallest that fits, as pickCredit does today)
SELECT * FROM spendable_credits
 WHERE status = 'available' AND amount_sats >= $amount
 ORDER BY amount_sats ASC
 FOR UPDATE SKIP LOCKED LIMIT 1;
INSERT INTO merchant_payouts (id, status, amount_sats, destination, …)
VALUES ($payout, 'preparing', …);
INSERT INTO vtxo_reservations (id, input_vtxo_id, purpose, payout_id, token, expires_at)
VALUES (…, 'payout-prepare', $payout, $token, now() + interval '5 minutes');
UPDATE spendable_credits SET status='reserved', updated_at=now() WHERE vtxo_id=$vtxo;
COMMIT;
-- build the unsigned transfer (daemon reads; no transaction held)
BEGIN;
UPDATE merchant_payouts
   SET status='awaiting-signature', prepared=$bundle, fee_sats=$fee,
       input_vtxo_id=$vtxo, reservation_expires_at = now() + interval '30 minutes'
 WHERE id=$payout AND status='preparing';
UPDATE vtxo_reservations SET purpose='awaiting-signature',
       expires_at = now() + interval '30 minutes'
 WHERE payout_id=$payout AND token=$token AND status='active';
COMMIT;
-- on prepare failure: payout -> 'failed', reservation -> 'released',
-- credit -> 'available', in one transaction.
```

A unique-violation on the reservation insert (another flow reserved first)
means: pick the next candidate or return the existing `409` "no credit"
shape. Never prepare against an unreserved VTXO.

**Submit**: claim the payout (`UPDATE … SET status='submitting' WHERE id AND
status='awaiting-signature'`; no row → already sent/submitting, return current
state, matching today's idempotent `sent` response), broadcast outside the
transaction (`submitClientTransfer`, whose duplicate-as-accepted handling
stays), then finalize in one transaction: payout `sent` + transfer hash +
`prepared=NULL`, reservation `consumed`, input credit `spent` with
`spent_by=payout`, change credit inserted `available`, event/outbox if the
product wants a payout webhook (today there is none; do not invent one in
this migration). Crash while `submitting`: on restore, reconcile against the
daemon by nonce/transfer hash before any resubmit; the row's state makes that
window visible instead of silent. Reservation expiry must not fire while
`submitting` — the sweeper only expires `awaiting-signature`/`preparing`
holds, and submit extends the reservation lease first.

**Server-signed payout** (`transferPayout` in `merchant-payout.ts`): same
reserve → broadcast → finalize, purpose `server-transfer`, no
awaiting-signature phase. Today this path does not filter reserved credits at
all (`commerce-routes.ts` server path); after migration it must, because the
reservation table is the only guard.

**Refund** (`executeTachiInstantRefund`): reserve the invoice's credit
(purpose `refund`) in the transaction that checks "no executed refund exists"
(the partial unique index is the backstop), broadcast, finalize per 3.2's
shape. A refund racing a payout for the same VTXO now has a deterministic
loser instead of two read-time filters.

**Instant payment**: insert `tachi_payments` row (`paying`) + reservation on
the customer funding VTXO (purpose `instant-payment`) in one transaction
before broadcast — the transactional form of today's persist-before-broadcast
file write. Finalize per 3.2, then update the customer vault funding mapping
to the change outpoint (document write, ordered after commit, rebuildable
from the payment row per 2.13). Restore semantics unchanged: `paying` at boot
→ marked failed, reservation released, never auto-resumed.

**Pay-to-vault**: insert `tachi_payments` (`watching`) before watching; the
partial unique index replaces `inFlightTachiPayment`. Stage transitions are
single-row updates. Registration broadcast stays external; credit finalizes
per 3.2 including `consumed_deposits`.

### 3.6 Small transactions

- **API key create**: lock `store_settings` row (or advisory xact lock on a
  constant), count active keys, insert. Cap check and insert atomic.
- **Simulation payout**: lock `liquidity_state`, check
  `reserved_sats + amount <= capacity`, insert payout, increment reserved —
  replacing today's read-check-increment on a `Map` scalar.
- **Settings/links/keys revoke**: single-row updates; trivially atomic.
- **Lightning request registration**: insert `lightning_requests` row and
  commit **before** `watcher.watch()` — the transactional form of
  `registerLightningRequest`'s `persistNow()` ordering. If the insert
  conflicts on payment hash, the request already exists; re-link and watch
  the stored row.

### 3.7 What transactions do not fix

- Watcher/timer duplication across instances (needs leader election or claim
  semantics per watcher; outbox claiming in 3.4 is the template).
- SSE fan-out, rate limits, macaroon map: per-process.
- Vault adapter runtimes and the customer top-up single-run flag: per-process;
  a second instance would need the top-up/fund-job runners behind advisory
  locks.
- External exactly-once: a broadcast that committed while we crashed is
  reconciled, not prevented. The state machines above make every such window
  a named, queryable state (`submitting`, `paying`, `pending` idempotency)
  rather than a missing file write.

---

## 4. Cutover sequence

Constraints that shape every step:

- One Render free instance, **Auto-Deploy off**: every code step is a manual
  deploy; every env change is a manual restart/redeploy. There is no
  blue/green. The flip window is a brief quiesce, planned, not a rolling
  upgrade.
- The seeded live state in Neon `satsloom_documents` must stay valid at every
  step. Nothing in this plan updates or deletes a seeded document row until
  the explicit cleanup in step 7, after burn-in.
- Durable-sync's delete-stale behaviour (1.1) is armed whenever the instance
  runs with `DATABASE_URL` set. Any step that changes which files exist in
  the data directory must account for it (4.6).
- Seeding/suspend hazard, learned the hard way: never seed or edit Neon state
  under a live instance. A live instance will overwrite documents from its
  local directory and delete rows it does not have locally. All direct Neon
  work below happens with the instance suspended, or is purely additive
  (new tables) in a way the running code cannot see.

### 4.0 Gate

`SATSLOOM_TX_PERSISTENCE` with values `off` (default), `shadow`, `on`.
Unset/invalid → `off`. The gate selects the repository implementation at
boot; it is not toggled mid-process. Readiness (`/api/health` stays liveness;
the readiness probe in `durable-sync.ts` is the model) reports the mode and,
in `shadow`/`on`, the applied schema version. In `on` mode, boot **refuses
to serve mutations** if the schema version is behind the code's expectation —
fail loud, never write to a half-migrated schema. In `off` mode the new
tables are not read or written at all, so pre-flip deploys are inert.

### 4.1 Step 1 — Guardrails before schema (code only, gate off)

1. Scope durable-sync's delete-stale to an allowlist, or disable deletion
   behind a flag defaulting to current behaviour for vault/fund documents
   only. Minimum safe change: `DELETE_STALE_SQL` never deletes
   `dir:satsloom.json` or `dir:commerce.json`. This is a small, separately
   reviewable change that removes the worst footgun before anything else
   moves. (It is also worth landing on its own merits, migration or not.)
2. Fix the `commerce.ts` persist → `scheduleDurableSync()` gap if the
   concurrent reservation change has not already.
3. Take a Neon branch (or PITR checkpoint) of the seeded state and record:
   document keys, per-key body hash, row count. Hashes and counts in the
   runbook; bodies never in logs or chat — they contain vault material.
4. Manual deploy, verify health + deployed commit, verify document hashes
   unchanged after a restart cycle.

Rollback: redeploy previous commit. Nothing else has changed.

### 4.2 Step 2 — Additive schema (no code path reads it)

- Migrations are explicit, versioned SQL files applied by an operator-run
  command (`npm run db:migrate`, to be built), **not** on boot. Boot-time DDL
  is how `satsloom_documents` got created; for a schema this size, boot must
  only verify. The migrate command takes a transaction-scoped advisory lock,
  applies pending versions in order, records checksums in
  `schema_migrations`, and is idempotent (`CREATE TABLE IF NOT EXISTS` is not
  a substitute for versioning once columns start changing).
- Run it against a Neon branch first, then production. Additive only: new
  tables, new indexes. The running `off`-mode code cannot see them.
- `CREATE INDEX` on the seeded data volume is trivial; still, write migrations
  as if the tables were large (`CONCURRENTLY` where a future re-run on a big
  table would need it — noting it cannot run inside a transaction block, so
  those migrations are marked non-transactional).

Rollback: drop the new tables (they hold nothing authoritative), or simply
leave them; `off` mode ignores them. Seeded documents untouched either way.

### 4.3 Step 3 — Backfill + verification (gate still off)

Backfill is an operator-run, dry-run-first script reading
`satsloom_documents` (never the local files — Neon is the seeded truth) and
writing the new tables:

- **Idempotent**: upserts keyed on primary keys with
  `ON CONFLICT … DO UPDATE` only where the source document's `updated_at` is
  newer than the row's recorded backfill watermark; re-running converges.
  Each run records source key hashes it consumed.
- **Order**: settings/keys/links → invoices → quotes → settlements →
  payment credits → spendable credits (with spent reconciliation, 2.4) →
  refunds → simulation/live payouts → lightning requests → idempotency →
  invoice events → webhook outbox → merchant payouts (+ reservations for
  `awaiting-signature` rows, expiry = created + 30 min or already-expired if
  past) → tachi payments → consumed deposits (from the merchant vault
  document's list).
- **Synthesised parents**: an outbox entry whose event fell off the
  100-entry invoice timeline gets its `invoice_events` row synthesised from
  the outbox entry itself (event id, type, timestamp, payload) — that is
  reconstruction from a surviving record, not invention, and it is counted in
  the backfill report.
- **Quarantine, never drop**: constraint violations and orphans go to
  `migration_quarantine` with a reason (2.12). Expected candidates: webhook
  log rows without outbox entries, lightning requests for pruned invoices,
  settlement copies that disagree between `transactions` and the aggregate,
  duplicate `(eventId, destination)` outbox rows that the array-scan dedupe
  missed across a restart, `payouts` entries whose shape matches neither
  credit nor payout.
- **Verification** (the flip gate; all must pass or be explained in writing):
  1. Row counts per collection vs source document counts, with every delta
     accounted for by a named rule (cap pruning, dedupe, quarantine).
  2. Canonical-hash comparison: re-serialise each table back into the
     document shape (the reverse exporter built for rollback, 4.5) and hash
     against the source document, modulo an explicit allowlist of
     normalisations (key ordering, bigint string form, capped arrays).
  3. Money invariants as SQL: no invoice with two settled settlements; sum of
     `payment_credits` per invoice vs `amount_received_sats`; every
     `spendable_credits` row's status consistent with `spentVtxos` and
     awaiting-signature payouts; no active reservation on a spent credit.
  4. Quarantine empty, or each row dispositioned by the owner.
- Backfill runs while the instance is live in `off` mode only if it reads a
  consistent snapshot: either suspend the instance for the run (simplest,
  minutes), or read documents in one `REPEATABLE READ` transaction and accept
  that live writes during the run make verification a moving target — in
  which case verification is re-run after the final quiesced backfill at
  flip time anyway (4.5). Recommendation: first backfill live for rehearsal,
  final backfill quiesced.

Rollback: truncate the new tables. Documents remain authoritative and
untouched.

### 4.4 Step 4 — Shadow mode (documents authoritative, Postgres compared)

Deploy with `SATSLOOM_TX_PERSISTENCE=shadow`:

- Reads and writes behave exactly as `off` mode. After each successful
  document mutation, the same logical operation is applied to Postgres in a
  transaction, best-effort: failures are logged with the operation name and
  entity id, never fail the request, never retry inline.
- Implementation honesty: this requires the repository layer to express each
  mutation once as an operation both stores can apply. That is the main
  engineering cost of the shadow phase (Section 6) and the reason it is
  scoped to money-bearing operations (credit, settle, refund, payout,
  idempotency, webhook enqueue/claim outcome, invoice create) rather than
  every settings tweak.
- A compare job (operator-run, or a scheduled task) re-runs the 4.3
  verification against current documents and reports divergence counts.
  Shadow is done when divergence is zero across a representative window —
  at minimum: an invoice created and paid on each rail, a webhook delivered
  and one dead-lettered or retried, a payout prepared and submitted, an
  idempotent replay, and one full instance sleep/wake cycle.
- Shadow writes must not double-execute external effects: they replay the
  recorded outcome into tables only. Webhook delivery, broadcasts, and node
  calls happen once, on the document path.

Rollback: set gate `off`, redeploy/restart. Postgres rows are stale copies;
next shadow attempt re-backfills.

### 4.5 Step 5 — Flip (quiesced window)

Planned window, single operator, runbook in hand. Estimated minutes, not
hours, at current data volume.

1. Announce/choose a low-traffic window. Set a maintenance flag (or suspend
   the Render service) so mutations return `503`; reads may continue.
   In-flight webhook attempts and Tachi watchers: let the current attempt
   finish; pending outbox rows and watching payments are durable state and
   resume after flip — do not drain them to zero, that could take the
   pay-to-vault deadline (90 min).
2. Flush: `flushDurableSync` equivalent — confirm the last document writes
   are in Neon (compare document `updated_at` and hashes against local).
3. Final backfill from `satsloom_documents` + full verification (4.3). Any
   failure here aborts the flip with the system still in shadow/off.
4. Set `SATSLOOM_TX_PERSISTENCE=on`, manual deploy (or restart if the code
   is already deployed and only env changes). Boot verifies schema version,
   hydrates vault/fund documents as today, restores Lightning watches and
   webhook outbox from tables.
5. Smoke, in order: health/readiness (mode `on`, schema version), invoice
   list matches pre-flip count, create a sandbox invoice, idempotent replay
   of it, webhook test delivery, merchant payout list, vault status. Then a
   real low-value payment on one rail if the owner approves.
6. Lift maintenance.

**Burn-in dual-write (reverse mirror):** for an agreed period after flip
(suggested: until each rail has settled at least one real payment in `on`
mode, minimum a few days), every committed table mutation also regenerates
the document projection (`satsloom.json`/`commerce.json` shape) into
`satsloom_documents` on a debounce — the reverse exporter from 4.3, run as a
mirror. Vault/fund documents continue through durable-sync unchanged. This
keeps the seeded document shape current, which is what makes rollback cheap.

Rollback during burn-in: quiesce, run final reverse export, verify document
hashes, set gate `off` (or `shadow`), redeploy previous behaviour. Writes
made in `on` mode are present in the documents via the mirror; nothing is
lost. Rollback after burn-in ends: reverse export still works (the exporter
is kept), but it must be run quiesced and verified before gate-off, and any
table-only state with no document representation (reservation history,
quarantine, event payloads) is simply left behind in tables — acceptable,
since `off` mode ignores it, but it means a later re-flip needs a fresh
backfill decision rather than assuming tables are current.

### 4.6 Step 6 — Durable-sync scope-down; Step 7 — Cleanup

Only after burn-in sign-off:

1. Deploy code where durable-sync mirrors **only** vault and fund-job
   documents (allowlist: `tachi-merchant-vault.json`,
   `tachi-customer-vault.json`, `tachi-fund-jobs/**`), and delete-stale only
   ever applies within that allowlist. Verify across a sleep/wake cycle that
   vaults restore and migrated document rows are untouched.
2. Stop the reverse document mirror. Keep the exporter as an operator tool.
3. After a further retention period (owner decision, Section 7), delete the
   migrated document keys (`dir:satsloom.json`, `dir:commerce.json`,
   `dir:tachi-payments/**`, `dir:tachi-instant-payments/**`) by explicit
   operator SQL, with a fresh Neon branch taken first. This is the point of
   no return for cheap rollback; after it, rollback means restore-from-branch
   plus reverse export of post-flip writes.
4. Remove `off`/`shadow` code paths and the document repository in a later,
   separate change. Not in the flip deploy.

Interaction summary for durable-sync, stated once plainly: before step 6,
durable-sync must never be able to delete a migrated document (step 1
guardrail), the reverse mirror keeps those documents current during burn-in,
and the local data directory in `on` mode still contains vault/fund files so
hydrate/sync keep working. The dangerous sequence — code stops writing
`satsloom.json` locally while delete-stale is still armed — is designed out
by ordering: scope-down (step 6.1) deploys before mirror-stop (6.2), and
document deletion (6.3) is manual SQL, never a sync side effect.

### 4.7 Deploy checklist shape (every step)

Because Auto-Deploy is off, each step above is: merge → manual deploy →
verify deployed commit via health → verify mode/schema via readiness →
verify document hashes unchanged (pre-flip) or row counts (post-flip) →
record in runbook. Env changes (`DATABASE_URL`, gate, `SATSLOOM_VAULT_KEY`)
are dashboard actions by the owner; the runbook names the exact variable and
value class, never the secret value.

---

## 5. Testing plan

There is no local Postgres or Docker in the current environment, which is why
implementation is deferred; the plan assumes one of these is provided before
Phase 1 (Section 6) starts:

- **CI service container** (preferred): `postgres:16` service in GitHub
  Actions, `DATABASE_URL_TEST` pointing at it. Deterministic, no local setup.
- **Testcontainers** for local runs where Docker exists; same test code, the
  harness only differs in how the database is obtained.
- A Neon **branch** for one pre-flip rehearsal of migrations + backfill
  against a copy of the seeded shape. Never the production database, never
  with real vault material in fixtures.

The existing suite (247 tests) keeps running in `off` mode with no database —
`databaseUrl()` already returns null under `NODE_ENV=test`, and that guard
must extend to the transactional pool so a stray env var cannot redirect
tests. New integration tests are gated on `DATABASE_URL_TEST` and skipped
cleanly without it, so the default suite stays hermetic.

### 5.1 Schema and migration tests

- Migrations apply cleanly from empty, and from a database containing only
  `satsloom_documents` (the seeded shape); re-running is a no-op; checksum
  mismatch fails loudly.
- Every unique constraint in Section 2 has a test that violates it and
  asserts the specific constraint/index name in the error: payment hash,
  `(rail, external_id)`, `(scope, key)`, `(event_id, destination_url)`,
  invoice PK, one-settled-settlement, one-executed-refund,
  one-in-flight-tachi-payment, one-active-reservation (partial), transfer
  hashes, api key hash, `(funding_txid, funding_vout)`.
- Check constraints: negative/zero amounts, unknown status/lifecycle values,
  singleton tables rejecting a second row.

### 5.2 Transaction and rollback tests

- Credit transaction fault injection: force failure after the credit insert
  (e.g. outbox insert raises) → no credit row, invoice unchanged, no event.
  Retry succeeds and credits exactly once.
- Duplicate credit: same payment hash credited twice sequentially and
  concurrently → one credit row, one event, one outbox row per destination,
  second caller gets the duplicate outcome, invoice version incremented once.
- Consumed-deposit conflict aborts the whole credit (3.2 step 4).
- Idempotency: concurrent same key+body → one resource, both callers get the
  same body; same key different body → 409 while pending and after
  completion; originator killed mid-produce (simulated by expiring the lease)
  → joiner takes over, still one resource; validation failure releases the
  key for a corrected retry.
- Webhook claim: two workers claiming concurrently over N due rows → each row
  claimed once; claim expiry → row reclaimable; finalize with stale token →
  no-op; backoff and dead-letter at 8 attempts unchanged from
  `webhook-outbox.ts` behaviour.
- Payout reservation: two prepares racing for one credit → one reservation,
  loser gets next credit or 409; reservation expiry frees the VTXO; submit
  finalize spends input and creates change atomically; refund vs payout race
  on the same credit → one winner.
- Invoice create atomicity: failure injected after invoice insert → no
  invoice, no quote, idempotency row not completed.

### 5.3 Concurrency tests

Real parallel connections (separate pool clients), not `Promise.all` on one
client: parallel credits, parallel idempotent creates, parallel webhook
claims, parallel payout prepares, settle-vs-refund on one invoice. Assert
final state invariants by SQL, and assert no deadlocks under the lock
ordering in Section 3 (a deadlock surfaces as a test failure, not a retry
loop that hides it). Include a pool-exhaustion test: claims held by slow
webhook deliveries must not starve credit transactions — this validates the
pool sizing decision.

### 5.4 Backfill tests

- **Fixture**: a sanitized snapshot in the seeded shape — the same document
  keys the live seed has (`satsloom.json`, `commerce.json`, merchant/customer
  vault, fund jobs, payment files), with fake mnemonics, fake keys, and
  invented amounts. It must include the awkward cases on purpose: overloaded
  `payouts` entries of each kind, a spent VTXO that is also an aggregate
  credit, an awaiting-signature payout, webhook log without outbox entry,
  expired idempotency record, lightning request for a settled invoice,
  consumed deposit list, sandbox and live invoices, a payment link invoice.
- Backfill into empty tables → verification (4.3) passes; reverse export
  hashes match the fixture documents modulo the normalisation allowlist.
- Backfill twice → identical state (idempotent); backfill after mutating one
  document → only that collection changes.
- Quarantine cases: orphan lightning request, duplicate payment hash across
  two credits, disagreeing settlement copies → quarantined with reasons,
  backfill completes, verification reports them.
- Shadow compare: run document-mode operations against the fixture, apply
  shadow writes, compare → zero divergence; inject a divergence → compare
  reports the exact collection and id.

### 5.5 Behaviour-parity tests

The API surface must not change: invoice views (including checkout privacy —
no buyer email/order id/payment records), webhook log shape (origin only),
payout list, idempotent replay body, error shapes. Run the existing route
tests against `on` mode with the test database where feasible; where a test
is document-specific (storage/durable-sync unit tests), it stays `off`-mode
and is retired only in cleanup (4.6 step 4).

### 5.6 Rehearsal

Before flip: full sequence (migrate → backfill → verify → shadow smoke →
flip → smoke → rollback via reverse export) against a Neon branch seeded
from the sanitized fixture, on a throwaway Render service or locally with
the branch URL. The rollback half is rehearsed, not just the flip.

---

## 6. Scoped implementation plan

Estimates are focused dev-days for one developer who knows this codebase,
excluding review and calendar time waiting on burn-in. They assume a test
Postgres exists (Section 5) and the concurrent VTXO reservation fix has
landed. Total: roughly **12–20 dev-days** spread over several deploys; the
flip itself is one short window inside that.

### 6.1 Phases

**Phase 0 — Guardrails (0.5–1 day).** Durable-sync delete-stale scoping
(4.1), commerce sync gap if still open, Neon branch + document hash record,
gate env plumbing (`off` only, no behaviour). Independently valuable; ship
even if the rest waits.

**Phase 1 — Schema, migrations, backfill, verification (2–3 days).**
Migration files for Section 2, `db:migrate` command with advisory lock and
checksums, backfill script with dry-run/quarantine/report, reverse exporter,
verification queries, sanitized fixture + backfill tests (5.4). No runtime
code path changes. Exit criterion: rehearsal on a Neon branch passes
verification against the fixture and, read-only, against a branch of the
seeded state.

**Phase 2 — Repository layer + core money paths (4–6 days).** The big one.
Introduce a persistence interface the routes/watchers call, with the document
implementation wrapping today's `Map`s unchanged and the Postgres
implementation executing Section 3's transactions. Scope: invoices, credits,
settlements, lightning requests, idempotency, webhook outbox, invoice
events. `server.ts` is 2,622 lines with state mutated inline; the work is
extracting mutation points (`onRailObservation`, `markTachiInvoiceSettled`,
`publishInvoiceEvent`, `withIdempotency`, invoice creation) behind the
interface without changing API shapes. Integration + concurrency tests
(5.2/5.3) for these paths. Exit criterion: full suite green in `off` mode;
core-path tests green in `on` mode against test Postgres.

**Phase 3 — Commerce, payouts, reservations, refunds, Tachi payments
(3–5 days).** Settings/keys/links, merchant payouts + `vtxo_reservations`,
spendable credits as the single credit source (retiring the three-source
derivation in `commerce-routes.ts`/`server.ts`), refunds, `tachi_payments`,
`consumed_deposits`, simulation payouts/liquidity, quotes. Includes the
customer-funding rebuild-on-restore rule (2.13). Exit criterion: every
collection in Section 1 has a table home or an explicit document decision;
no route reads a `Map` for migrated state in `on` mode.

**Phase 4 — Shadow + compare (2–3 days, plus calendar).** Shadow apply for
money-bearing operations, compare job/report, divergence logging. Deploy to
production in `shadow`, run until the 4.4 exit criteria are met. Calendar
time here is real: it needs actual payments on each rail, or owner-approved
test payments.

**Phase 5 — Flip, burn-in, cleanup (1–2 days, plus calendar).** Flip window
(4.5), reverse mirror during burn-in, durable-sync scope-down, document-key
retirement, and — as a separate later change — removal of `off`/`shadow`
paths. Cleanup code removal is deliberately not estimated into the flip;
rushing it is how rollback options die.

### 6.2 Risks

| Risk | Impact | Mitigation in this design |
|---|---|---|
| Repository extraction from `server.ts` changes behaviour subtly | API shape drift, privacy regression in invoice views | Parity tests (5.5); document implementation wraps current code first, Postgres second; shadow compare catches state divergence |
| Backfill meets seeded data shapes not in the fixture | Flip blocked or, worse, silent mis-copy | Quarantine + verification gates (4.3); rehearsal on a branch of real seeded shape before flip; flip aborts cleanly pre-gate |
| Delete-stale deletes migrated documents | Rollback data loss | Phase 0 scoping before anything else; ordering in 4.6; manual deletion only |
| Shadow dual-write diverges under real traffic | False confidence or noisy logs | Shadow is best-effort by design; compare job is the source of truth; exit criteria require zero divergence over named scenarios |
| Neon pooling (PgBouncer) breaks session features | Locks/notifications silently not working | Transaction-scoped locks and row claims only (Section 3); pool sizing tested (5.3) |
| Free-instance sleep during flip window | Half-flipped state | Flip steps are idempotent and ordered so sleep between any two leaves a consistent mode; readiness reports mode+schema; runbook resumes from recorded step |
| Reservation expiry vs slow signer | VTXO reused while a signed transfer is in flight | Submit claims payout and extends lease before broadcast; sweeper never expires `submitting` (3.5) |
| Effort creep into multi-tenancy/mainnet custody | Migration never lands | Non-goals (6.3) agreed before Phase 2 |

### 6.3 Non-goals and what must not be half-migrated

Explicit non-goals:

- **Multi-instance / HA.** Tables make it possible later; watchers, SSE, rate
  limits, vault runtimes, and top-up/fund runners remain per-process.
- **Multi-merchant tenancy.** `merchant_id` columns are future-proofing, not
  a tenancy model. Auth and settings stay single-merchant.
- **Vault secret storage redesign.** Section 2.13 decision stands; enabling
  `SATSLOOM_VAULT_KEY` is recommended but separate.
- **Mainnet custody or new rails.** Nothing here changes what SatsLoom can
  sign or settle.
- **Exactly-once webhook delivery.** At-least-once with receiver dedupe on
  `eventId`, as today.
- **ORM adoption, API redesign, event sourcing.** Plain SQL through `pg`
  (already a dependency), same API shapes, state tables plus an event log —
  not an event-sourced rewrite.
- **Analytics/reporting schema.** Operational tables only.

Must not be half-migrated (each is one atomic unit of migration):

1. **Credit + invoice state + event + outbox.** Migrating credits without
   the outbox (or vice versa) recreates the exact crash window this design
   removes. They flip together or not at all.
2. **Spendable credits + reservations + spent marking.** One table is the
   source of truth for "can this VTXO be spent"; leaving `spentVtxos` in
   `commerce.json` while reservations live in Postgres splits the guard.
3. **Idempotency records + the resources they create.** Reserve/complete
   semantics (3.3) depend on completing in the resource's transaction.
4. **Consumed deposits + pay-to-vault credit.** The guard and the credit it
   guards commit together (3.2 step 4) or the double-credit window remains.
5. **Webhook outbox + claim semantics.** Moving rows to a table while keeping
   the in-process attempt set as the only claim guard gains nothing and
   risks double delivery on restart races.
6. **Durable-sync scope-down + document retirement ordering** (4.6). Never
   stop writing a document while delete-stale can still delete its row.

Safe to defer if scope must shrink: quotes (simulation data), simulation
payouts/liquidity, invoice event payload retention policy, API-key table
(low write rate, hash-only) — each can stay document-backed behind the gate
for one phase longer without splitting a money invariant, provided the
repository interface hides which store serves it.

---

## 7. Decision log and open questions

### 7.1 Decisions taken in this design (owner may override)

| # | Decision | Rationale |
|---|---|---|
| D1 | Vault/fund secret files stay as `satsloom_documents` documents | 2.13: no relational invariants left once consumed deposits/funding guards are extracted; secret-handling contract is subtle and correct |
| D2 | Same Neon database, additive tables, seeded documents untouched until post-burn-in cleanup | Keeps seeded state valid at every step; one backup/branch story |
| D3 | Gate `SATSLOOM_TX_PERSISTENCE=off\|shadow\|on`, default off, boot-time selection | Manual-deploy reality; inert pre-flip deploys; shadow as a first-class phase |
| D4 | Explicit operator-run migrations, boot only verifies | Boot-time DDL cannot be rehearsed or rolled back cleanly |
| D5 | IDs and API shapes unchanged; no re-keying | Backfill fidelity; clients and checkout links keep working |
| D6 | `order_id` not unique | No such invariant today; inventing one risks backfill failure on legitimate data |
| D7 | Webhook delivery remains at-least-once | Exactly-once delivery is not achievable; `eventId` dedupe already in the signed body |
| D8 | Plain SQL via existing `pg` dependency, no ORM | Schema is the design; an ORM would obscure the constraint/claim SQL that carries correctness |

### 7.2 Open questions for the owner

1. **Vault encryption before flip?** Enabling `SATSLOOM_VAULT_KEY` while
   attention is on the database is cheap and removes plaintext mnemonics from
   Neon. Cost: key custody — losing it loses the demo/customer vaults.
   Recommendation: enable, back the key up like a mnemonic, before Phase 4.
2. **Multi-instance ambition:** is a second instance (or moving off Render
   free) a real goal within, say, six months? It does not change this schema,
   but it changes whether Phase 2 should also claim-ify watchers/timers now
   or leave them per-process.
3. **Retention/pruning:** today caps silently drop history (webhook 500,
   merchant payouts 500, timeline 100, idempotency 24 h, lightning prune
   7 days). With tables, keep everything and prune by policy: suggested
   defaults — idempotency 24 h (unchanged), webhook delivered/dead 90 days,
   lightning requests hard-delete 30 days after `pruned_at`, invoice events
   and payment credits and payout history kept indefinitely (they are the
   money record). Confirm or adjust.
4. **Preimage storage:** keep `payment_credits.preimage` (backfill fidelity,
   x402 verification already hashes the presented preimage) or drop the
   column after backfill and store only the hash? Dropping is cleaner
   security posture; keeping is simpler. Either way it stays out of API
   responses.
5. **Burn-in length and document retirement:** how long must the reverse
   mirror run, and who signs off deleting `dir:satsloom.json` /
   `dir:commerce.json` from Neon (4.6 step 3)? Suggested: until each rail
   has settled a real payment in `on` mode plus one sleep/wake cycle,
   minimum one week; deletion only on explicit owner say-so with a fresh
   Neon branch.
6. **Shadow scope:** money-bearing operations only (recommended, 4.4) or
   every mutation including settings/links? The latter costs more Phase 4
   effort for little signal.
7. **Test Postgres provision:** CI service container (recommended) and/or
   local Docker for development? Phase 1 cannot start without one; this
   environment currently has neither.
8. **`order_id` uniqueness** as a future product rule (D6), and whether
   duplicate order references in seeded data should be reported during
   backfill verification even though they are allowed.
9. **Payout status presentation:** are internal `preparing`/`submitting`
   states shown in the merchant console, filtered, or mapped to
   `awaiting-signature`/`sent`-pending wording? Schema supports any;
   console copy is the owner's call.
10. **Fund jobs long-term:** demo flow staying as documents (D1), or is it
    becoming a product surface that deserves tables and a stage-claim model?

---

## Appendix: source map

Current-state claims in Section 1 trace to: `apps/api/src/storage.ts`
(store document, caps, corrupt-load behaviour), `apps/api/src/durable-sync.ts`
(mirror, hydrate, delete-stale, pool), `apps/api/src/data-dir.ts` (data
directory), `apps/api/src/commerce.ts` + `commerce-routes.ts` (commerce
document, credit derivation, payout routes), `apps/api/src/server.ts`
(credit/settle paths, idempotency wiring, webhook processing, restore
sequence), `apps/api/src/idempotency.ts`, `apps/api/src/webhook-outbox.ts`,
`apps/api/src/lightning-requests.ts`, `apps/api/src/merchant-payout.ts`,
`apps/api/src/payout-prepare.ts`, `apps/api/src/tachi-pay-vault.ts`,
`apps/api/src/tachi-pay-instant.ts`, `apps/api/src/tachi-fund.ts`,
`apps/api/src/tachi-merchant-vault.ts`, `apps/api/src/tachi-customer-vault.ts`,
`apps/api/src/tachi-refund.ts`, `apps/api/src/vault-secret.ts`,
`packages/domain/src/index.ts` (aggregate, lifecycle),
`packages/shared/src/index.ts` (invoice, settlement, quote),
`packages/rails/src/index.ts` (payment request/observation), and
`render.yaml` (free instance, data paths). Line-level behaviour should be
re-verified against the tree when implementation starts; this doc describes
`bc2f951` plus the noted in-flight `commerce.ts` reservation change.
