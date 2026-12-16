# Security notes

## Dependency audit triage (15 Dec 2026)

A review reported `npm audit` findings (8 high, 1 moderate, 1 low),
concentrated in the sats-connect dependency chain and Vite. Triage done:

**Fixed by updating within semver ranges** (`npm update`, tests/builds green
after): Vite 8.3.2 → 8.4.4 (the flagged Vite), Fastify 5.12.5 → 5.12.9,
pg 8.16.3 → 8.23.1, React 19.2.8 → 19.3.1, Vitest 5.0.3 → 5.1.2, plus the
transitive tree under them. The web app's `latest` dependency ranges
(react, react-dom, vite, @vitejs/plugin-react) are now pinned to caret
ranges so a fresh install cannot silently jump a major.

**axios resolved by override (15 Dec 2026, later same day):** no newer
stable sats-connect relaxes the pin — 4.2.1 is still latest stable, and
even the prerelease core pins axios exactly (1.20.0, itself flagged). The
root `package.json` now carries `"overrides": { "axios": "1.22.0" }`,
forcing the patched release everywhere in the tree (`npm ls axios` shows
`axios@1.22.0 overridden` under `@sats-connect/core`; the built bundle
contains 1.22.0 and no 1.12.0). Typecheck, the unit suite, web build, and
the Playwright browser suite all pass with the override in place.
Manual Xverse test result (16 Dec 2026): the real app adds and labels
the Tachi signet network, then fails with a 404. Xverse expects the
custom BTC URL to serve an Esplora-style REST API; the Tachi daemon at
rpc-signet.tachibtc.com serves /tachi_* routes and a Bitcoin Core
JSON-RPC proxy, and no Tachi endpoint serves Esplora paths, so there is
no correct rpcUrl to pass today. Xverse checkout payment is therefore
not proven and currently cannot complete; Pay instantly and manual
vault-address payment are the working routes. Closing this needs an
Esplora-compatible Tachi endpoint (theirs or a SatsLoom shim) plus a
fresh real-app test. **Removal condition:** drop the override once sats-connect ships a
release whose own axios is patched.

**Remaining, deliberately not forced:**

- **@noble/curves pinned to ~2.4.0** in packages/bolt11: 2.5.0 dropped the
  extensionless `./secp256k1` export that a bundled CommonJS dependency
  requires, which broke API startup (caught by the fresh-clone dev smoke
  test, not by unit tests). The API bundle now inlines @noble/* instead of
  externalising it, since it is not resolvable from `dist/` at runtime.
- **Major-version upgrades held back** until they can be verified:
  TypeScript 7, dotenv 18, @noble/hashes 2, @tachibtc/tachi-sdk-ts 0.3,
  @tachibtc/taurus-vault-core 0.4. The Tachi SDKs in particular move the
  settlement path; upgrade them as their own change with a live signet
  payment proof, not as drive-by maintenance.

CI runs `npm audit` on every push and pull request as a report-only step
(see `.github/workflows/ci.yml`) so new findings are visible immediately;
it becomes a hard gate once the tree audits clean.

## Merchant wallet connect removed (15 Dec 2026)

Merchant Xverse connect was removed: it registered a wallet key as the
receiving key with no payout/refund signing path (receive-only), inviting
seed pasting at the payout words field. Merchants now receive to a Tachi
vault key or the demo vault. Xverse remains the customer checkout wallet
(Pay with Xverse / Open in Xverse app). The merchant-vault connect API
endpoint stays for vault-key registration; no web surface registers a
wallet key.

## Vault mnemonics at rest

The demo/customer/fund vault records hold signet mnemonics in JSON files
mirrored into Postgres. Setting `SATSLOOM_VAULT_KEY` in the API host's
environment (never in the database) encrypts the mnemonic field with
AES-256-GCM before it is written; legacy plaintext records keep loading
and upgrade on their next write. See the README deployment section for
enablement steps. Merchant-held keys are never stored server-side at all —
only the x-only public key.

## Checkout hand-off, CSV export, and buyer email (15 Dec 2026)

The Xverse mobile hand-off never puts the checkout token in a
third-party URL: the phone browser exchanges it (Authorization header,
this origin) for a single-use 5-minute code, and only that code rides
the `connect.xverse.app` link. Redemption issues a fresh 24h session
token that cannot mint further hand-offs. The POS till polls its
invoice with the checkout token in the header, never the URL.

`GET /api/invoices/export.csv` is operator/store-key gated
(`invoices:read`), escapes per RFC 4180, and prefixes formula-leading
cells so a crafted memo cannot execute in a spreadsheet. It never
carries a checkout token or hash. Buyer email is stored for merchant
records and that export only — no mail provider is configured and no
receipt is emailed; the checkout page is the receipt, and the UI says
so at both ends.

## Merchant accounts (16 Dec 2026)

Email + password accounts, one store per merchant. Passwords are
scrypt-hashed with per-user salt and constant-time compare; session
tokens are 32-byte random, stored only as sha256, 30-day expiry,
revoked on sign-out and password change. Auth endpoints are rate
limited (10 per 15 minutes per resolved client chain + email, plus
per-IP-only ceilings; see `apps/api/src/client-ip.ts` for how the
Vercel-rewrite → Render chain is resolved and the residual risk) and
errors are enumeration-safe. Registered stores may spend only a
capped lifetime demo allowance from the operator-funded pay-instant
pool (2,500 sats per invoice and per store, 5,000 across all
registered stores); the operator may grant a trusted store a larger
per-invoice/lifetime allowance (operator token only, audited, never
promising more than the pool holds usable, and a store can never
raise its own cap); the legacy operator store is uncapped. Every merchant resource is store-scoped; cross-store
access answers 404. The operator token is admin of the pre-accounts
legacy demo store only and cannot read merchant stores. Invoice
creation requires a session or store key in production; customer
checkout stays account-free with its per-invoice checkout token.

The web app holds the session bearer in localStorage so a merchant
stays signed in on their phone. That is XSS-exposed, like the
browser-held merchant key copies already noted; an httpOnly cookie
would need a new API cookie + CSRF contract (the backend contract is
bearer-only) and is the right upgrade before mainnet. The operator
token stays tab-scoped in sessionStorage. No email verification or
password reset exists yet — the register screen says so.

## Webhook endpoints (16 Dec 2026)

Merchant webhook endpoints are self-serve (console CRUD, per-endpoint
signing secret shown once at creation/rotation, test deliveries, delivery
log with dead letters and retry) over the existing durable outbox. The
threat model is SSRF plus secret handling:

- **Who can point traffic:** endpoint management is console-only
  (session/operator/demo). Store API keys — including `webhooks:manage`,
  which keeps delivery-log reads and redelivery — are denied, so a leaked
  key cannot redirect future events, mint signing secrets, or probe
  targets with test deliveries. Endpoints are store-scoped; cross-store
  ids answer 404. Max 20 endpoints per store.
- **Where traffic may go:** public HTTPS domain names only at creation
  (no IP literals, localhost, `.local`/`.internal`, credentials, query,
  fragment), re-validated on every attempt. At delivery time the
  hostname is resolved (A+AAAA) and every answer must be a public
  address — private, loopback, link-local incl. 169.254.169.254, CGNAT,
  documentation, benchmarking, multicast and reserved ranges refused,
  IPv4 and IPv6 including IPv4-mapped/NAT64 forms — and the socket is
  pinned to a validated address with the hostname as TLS servername, so
  DNS rebinding between check and connect does not steer the POST.
  Redirects are never followed; each attempt has a 5s hard deadline and
  a 64 KiB response-read cap. The single exception is the explicit
  local-dev opt-in `SATSLOOM_WEBHOOK_ALLOW_HTTP_LOCALHOST=true` (plain
  HTTP to localhost only); it must stay off in production.
- **Secrets at rest:** a signing secret must be recoverable to sign, so
  it is AES-256-GCM-encrypted in the commerce document (mirrored to
  Postgres) whenever key material exists in the host environment —
  `SATSLOOM_WEBHOOK_ENCRYPTION_KEY`, else `SATSLOOM_VAULT_KEY`, else
  `SATSLOOM_ADMIN_TOKEN`, else `SATSLOOM_PROOF_SECRET` — domain-separated
  from vault-mnemonic encryption. With none set (local demo) it is stored
  with an explicit `plain:` prefix in the mode-0600 file, like vault
  mnemonics without `SATSLOOM_VAULT_KEY`. Rotating the environment value
  an endpoint was encrypted under fails its deliveries visibly until the
  endpoint secret is rotated in the console; ciphertext is never
  overwritten by a failed decrypt.
- **Legacy path:** the env-gated store/per-invoice `webhookUrl`
  (allow-listed origin + global secret) is unchanged for existing
  stores. A URL that is both legacy and an enabled endpoint is delivered
  once, endpoint-signed, so migration does not double-deliver.
