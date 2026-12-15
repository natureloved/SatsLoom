# Merchant accounts: migration and rollback

Email + password accounts, one store per merchant, session sign-in,
store-scoped data, and the operator token demoted to admin of the legacy
store. No multi-store, roles, or 2FA in this stage.

## What changes on deploy

Nothing is migrated by a script. Every existing record keeps working
where it sits; the new code reads a missing `storeId` as the **legacy
store** (`id: "legacy"`), which is the pre-accounts demo store owned by
the operator (`SATSLOOM_ADMIN_TOKEN`), not by any account.

| Data | Before | After |
|---|---|---|
| Invoices (`satsloom.json` aggregates) | no owner | `storeId` stamped at creation; absent = legacy |
| Store settings (`commerce.json`) | one `settings` object | `settingsByStore[storeId]`; top-level `settings` kept as the legacy mirror |
| API keys, payment links, merchant payouts, spendable credits, VTXO reservations | one list | `storeId` on each record; absent = legacy |
| Merchant vault (`tachi-merchant-vault.json`) | one record at top level | legacy record stays at top level in the exact old shape; account stores under `stores[storeId]` |
| Webhook logs / outbox | one list | `storeId` from the invoice; absent = legacy |
| Refunds, simulation payouts, live payout records | one map | `storeId` stamped at creation; absent = legacy |
| Accounts, stores, sessions | — | new `accounts.json` in the data directory |

`accounts.json` lives beside `commerce.json` in the data directory, so
the existing Neon durable-sync mirrors it with everything else (all JSON
documents under the data directory round-trip through Postgres). On boot
with `DATABASE_URL` set, the server hydrates the directory and then
reloads accounts + commerce state from the restored files. Passwords are
scrypt hashes (per-account salt); session tokens are random 32-byte
values stored only as sha256, 30-day expiry, revoked on logout and on
password change (other sessions). `SATSLOOM_ACCOUNTS_FILE` overrides the
path; a file outside the data directory is not durable-synced, same as
the commerce override.

The seeded demo data — invoices, the demo merchant vault and its
custody, keys, links, settings — is the legacy store's. The operator
token reads and manages exactly that store and nothing else; a
registered merchant never sees it, and the operator never sees a
merchant's store. Demo mode (`SATSLOOM_DEMO_MODE=true`, or any
non-production run) keeps its old meaning: unauthenticated calls act on
the legacy store, so local development and the existing test suite work
unchanged. Production refuses unauthenticated merchant calls, including
invoice creation, POS charging (`POST /api/invoices`), and checkout
sessions. Customer checkout, pay-instant, pay-to-vault, the Xverse
hand-off, and payment-link pages stay account-free.

## Honest limits

- **The pay-instant pool is still global demo infrastructure.** The
  customer vault that funds instant payments is one shared vault; a
  payment for any store's invoice spends from it and lands on that
  store's receiving key. Top-up is operator-only, and the pool balance
  shows only to the operator/demo overview. Per-store customer vaults
  are a later stage.
- **One instance.** Accounts, sessions, and rate limits live in the same
  single-process JSON store as everything else. Two API instances would
  diverge; that was already true before accounts.
- **No email verification or password reset.** Registering proves
  nothing about owning the email. A forgotten password is an operator
  problem until a reset flow exists.
- Rate limiting is per IP + email, in memory: 10 auth attempts per
  15 minutes. Behind a proxy, `request.ip` is only as honest as
  `trustProxy` (set on Vercel).

## Rollback

Rolling back to the pre-accounts build:

- `accounts.json` is ignored. Registered merchants lose sign-in; their
  data stays on disk, stamped with their `storeId`, invisible to the old
  build's single-store reads only where the old build filters — it does
  not filter, so **the old build would list every store's invoices,
  keys, links, and payouts as one store**. Rollback is only clean
  before the first merchant registers, or with the understanding that
  the legacy console temporarily sees everything (keys still work,
  still hashed; nothing is deleted).
- The legacy vault record is at the top level of
  `tachi-merchant-vault.json` in the old shape, so the old build
  restores the demo vault exactly as before. Account stores' vault
  records sit under `stores` and are ignored, not deleted.
- `commerce.json` top-level `settings` is the legacy store's, so legacy
  settings survive rollback. Per-store settings under `settingsByStore`
  are ignored.
- Re-deploying the accounts build after a rollback picks everything up
  again: accounts, sessions (unexpired ones), store stamps, and vault
  records are all still on disk / in Neon.

Before deploying either direction, take the usual Neon snapshot / data
directory copy; the JSON documents are the whole state.
