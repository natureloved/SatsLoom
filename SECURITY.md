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

**Remaining, deliberately not forced:**

- **axios 1.12.0**, pinned exactly by `@sats-connect/core` (inside
  sats-connect 4.2.1, the latest release). The current axios is 1.22.x.
  Forcing it with an npm `overrides` entry is possible, but wallet connect
  (Xverse via sats-connect) cannot be exercised in CI or in the dev
  environment, so the override is not applied blind. Revisit when
  sats-connect ships a release with a newer axios, or after a manual
  Xverse connect test with the override in place. Exposure is limited:
  axios runs in the visitor's browser as part of the wallet-connect flow,
  not on the API server, and SatsLoom is signet-only.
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

## Vault mnemonics at rest

The demo/customer/fund vault records hold signet mnemonics in JSON files
mirrored into Postgres. Setting `SATSLOOM_VAULT_KEY` in the API host's
environment (never in the database) encrypts the mnemonic field with
AES-256-GCM before it is written; legacy plaintext records keep loading
and upgrade on their next write. See the README deployment section for
enablement steps. Merchant-held keys are never stored server-side at all —
only the x-only public key.
