# Signet Support for SatsLoom

## Goal
Make SatsLoom's Tachi/TAURUS integration run on **Bitcoin signet** instead of being
hardwired to regtest, so the project can be demonstrated publicly and transparently
rather than on a private regtest chain.

## What is already proven (do not re-litigate)
- Lightning/signet rail: 1,000 sats moved live, preimage-sha256 verified.
- SDK supports signet natively:
  - `VaultNetworkName = "mainnet" | "testnet" | "signet" | "regtest"`
  - `DEFAULT_WALLET_NETWORK = SIGNET` in `taurus-wallet-aggregator`
  - `SIGNET` config: bech32 `tb`, coinType 1, RPC `https://rpc-signet.tachibtc.com`,
    esplora `https://btc-signet.xverse.app`
- Live signet daemon verified by direct probe:
  - `GET https://rpc-signet.tachibtc.com/health` -> `{"status":"ok","validators":1}`
  - `GET https://rpc-signet.tachibtc.com/tachi_status` -> network `tachi-signet-1`,
    block height 1,357,867, version 0.39.0
  - `GET https://rpc-signet.tachibtc.com/tachi_validators` -> 7 validators, `count: 7`
- Live signet explorer: `https://signet.tachibtcscan.com` returns 200.

## The gap
`packages/tachi-adapter/src/index.ts` hardcodes regtest in three places:
1. `TachiAdapterConfig.network: "regtest"` (type)
2. `loadTachiConfig()` returns `network: "regtest"` unconditionally
3. Defaults: `https://rpc-regtest.tachibtc.com`, `https://regtest.tachibtcscan.com`

`scripts/spike-tachi.ts` requires `TACHI_TEST_MNEMONIC` and calls
`prepareRegtestFunding`/`mineRegtestBlocks`, which need a local bitcoind wallet.
`.env.example` documents only regtest.

## Changes

### 1. Adapter: make the network a first-class setting
- `network: VaultNetworkName` (i.e. `"signet" | "regtest"`, plus the SDK's other
  names) instead of the literal `"regtest"`.
- `loadTachiConfig()`:
  - `TACHI_NETWORK` env, validated against the SDK's supported set; default `"signet"`.
  - Default daemon/explorer URLs resolved **per network**, not one global default.
  - Reject an explicit `TACHI_NETWORK` that is not a supported vault network with a
    clear error rather than silently falling back.
- Rename the regtest-specific helpers so they read as what they are:
  `prepareRegtestFunding` -> `prepareLocalFunding` (regtest-only, guarded),
  `mineRegtestBlocks` -> `mineLocalBlocks` (regtest-only, guarded).
  Both throw a clear error when `network !== "regtest"` instead of hitting a public
  endpoint that 403s wallet methods.
- Keep the adapter's public method surface backwards compatible where cheap; the
  interface changes are additive.

### 2. Signet funding path (the real work)
On signet there is no local bitcoind wallet. Per the skill's always-on rules:
- Fund a **P2WPKH** wallet from `faucet.tachibtc.com` first, then deposit *from*
  that wallet into the vault's **P2TR** address. Never send faucet funds straight
  to the vault address (they strand with no way to register them).
- The public daemon permits `scantxoutset` / `sendrawtransaction` / `getrawtransaction`
  / `estimatesmartfee` but 403s `getbalance`, `listunspent`, `fundrawtransaction`,
  `getnewaddress`. So the aggregator's `sync()` cannot run against the public RPC —
  the wallet must be funded externally and the deposit spent from a locally built tx.
- Registration is two steps: `depositToVault` (L1) then `registerVault` (TxVaultOpen).
  A transition referencing an unregistered vault fails with "vtxo not found".
- One deposit per vault; derive every test vault from a fresh random key.

### 3. Spike script
- Drop the `TACHI_TEST_MNEMONIC`-regtest-only framing; accept any network, default
  signet.
- On signet, skip the local-mining steps and use the faucet path.
- Report the network in the machine-readable output so the run is self-describing.

### 4. Docs / config
- `.env.example`: document `TACHI_NETWORK`, signet daemon + explorer + faucet, and
  which steps need a local bitcoind vs the faucet.
- `SUBMISSION.md`: update the status table — signet is a supported, demonstrated
  configuration, not a promise.

### 5. Proof
- Extend `scripts/live-signet-proof.mts`-style discipline to Tachi: a
  `scripts/signet-tachi-proof.mts` that derives a vault from the **live** quorum,
  funds it from the faucet, registers it, and confirms the write on the ledger via
  `getTachiTx` (`state === "committed"`, `code === 0`) — never claiming success from
  the app's own response.
- Verify writes on the ledger, not the app's read path.

## Verification gates
- `npx tsc --noEmit` clean
- full `vitest` suite green (baseline: 90 passed; +13 adapter tests = 103)
- live signet proof script prints a real vault id / vtxo id / committed tx hash

## Findings from the live run (verified, not assumed)

| Fact | Evidence |
|---|---|
| Signet daemon is live | `GET /tachi_status` → network `tachi-signet-1`, height 1,357,867, v0.39.0 |
| 7 validators advertised | `GET /tachi_validators` → `count: 7` |
| Vault derivation works | `createVault` → `tb1p…`, 1008-block CSV, `verifyVaultP2tr` passed |
| `nodePubkeys` + `validators` are mutually exclusive | SDK throws `INVALID_VAULT_ARGS`; the `validators` path is used because it is chain-bound |
| Public faucet funds signet with no auth | `POST faucet.rgbmap.org/v1/faucet` → txid + 50,000 sats |
| Tachi's own faucet needs GitHub/X sign-in | `POST faucet.tachibtc.com/api/signet/faucet` → `{"error":"sign in to claim"}` — not scriptable |
| Wallet RPC surface on the public daemon | `getbalance`/`listunspent`/`getnewaddress` → "method not permitted"; `scantxoutset`/`sendrawtransaction`/`getrawtransaction`/`estimatesmartfee` permitted |
| `scantxoutset` is globally locked on the public daemon | concurrent users get `rpc error -8: Scan already in progress`; the SDK retries -8 with backoff, so this is transient |
| Tachi signet explorer is a ledger indexer, not a block explorer | `api-signet-explorer.tachibtc.com/api/v1/tachi/…` serves epochs/vaults/vtxos; it has **no** Bitcoin tx-confirmation state, so deposit confirmation polls mempool.space's signet API instead |
| `signet.tachibtcscan.com` is a static SPA | `/api/tx/…` returns the HTML shell, not JSON |

## Honesty constraint
Signet coins have no value. Any UI/API that reports the Tachi rail as "live" must
label it as signet test coins, the same way the Lightning rail already does.

## Live end-to-end proof (2026-10-23, signet)

One spike run, every stage verified against the network rather than the app's own
read path:

| Stage | Result |
|---|---|
| daemon | reachable on `tachi-signet-1`, 7 validators |
| vault | `tb1p06cpczz8g49yg8nfssf55k4p2095gxl5rvg9rp0svv8z8zckp4lq50edft`, 1008-block CSV |
| faucet | tx `a79aca36…` confirmed at block 327,537, 50,000 sats |
| deposit | tx `054faa2a…` confirmed at block 327,538, 48,719 sats into the vault P2TR |
| ledger VTXO | `d9722386743afb5d950301674679fcfae9dbc1fd9672dd14ace558ff40c81f3b`, `amount: 48719`, `spent: false` |
| user PSBT signing | true (cooperative leaf) |
| unilateral exit | true, finalized, 1008 CSV blocks |

The 48,719 rather than 100,000 is not a shortfall: the faucet pays a fixed
50,000 sats, and the deposit is clamped to what the wallet can actually spend
after the fee and a spendable change output. See the fee/dust reserve in
`depositToVault`.

What is still **not** demonstrated: `kdhtCooperativeSigning` and `vtxoTransfer`
both report `unavailable`. The cooperative leaf needs 5-of-7 validator
signatures, which requires the quorum to cosign — a transfer was signed by the
user and verified, but not co-signed and broadcast by the validator set. That is
reported as unavailable rather than claimed.

## Product fund flow (2026-11-13, signet) — vault funding via the API

The adapter is now wired into the product as an opt-in fund flow
(`POST /api/tachi/vault/fund`, env-gated by `SATSLOOM_TACHI_FUND_ENABLED=true`,
admin token required outside tests). One job = one fresh disposable vault:
create it from the live quorum, fund its P2WPKH wallet from the public signet
faucet, wait for a real block, deposit into the vault P2TR, register the ledger
VTXO. Every transaction links to the Tachi Explorer
(`https://signet.tachibtcscan.com/tx/<hash>`) in the telemetry view, and a
completed run fires the in-app toast with the registration link. Per-tx explorer
links also render wherever a settlement carries an `explorerUrl` (receipt cards,
Operations view). Scope is vault funding / deposit / register only — a
Tachi-settled merchant payment is not offered and no code claims it, because it
needs 5-of-7 quorum cosignatures and the SDK exposes only `cosignRefund`.

### Fund-flow run 2026-11-13 (through the new product flow, not the spike)

| Stage | Result |
|---|---|
| route | `POST /api/tachi/vault/fund` → 202, job `16e01aae-98a1-418c-9a2e-412fcb35df96` |
| vault | `tb1p62vd82sxr76jfx4676ltnxwqrd9l867c8e8juvfy4dwkyyn0wt0sk69l7r`, derived from the live 7-validator quorum |
| funding wallet | `tb1q9fua3vz0hlg7jyfvqth434f39qsaranklrfvzs` |
| faucet | **Failed from this VM** — `POST faucet.rgbmap.org/v1/faucet` hung; the adapter's 30 s timeout aborted the claim (`This operation was aborted`). No faucet txid exists. Same failure mode as 2026-11-09/10; the user claimed it successfully from a browser on 2026-11-11. |
| deposit / register | **Not run** — the job stopped at `awaiting-manual-funding`, per the run instructions. No deposit txid, no VTXO id, nothing broadcast. |

To complete this run: fund `tb1q9fua3vz0hlg7jyfvqth434f39qsaranklrfvzs` from a
signet faucet (e.g. from a browser), then
`POST /api/tachi/vault/fund/16e01aae-98a1-418c-9a2e-412fcb35df96/continue`. The
job resumes from the deposit step; no new vault is needed. The mnemonic for
this vault was generated server-side, never logged or returned, and lives only
in the API process memory that created it — if that process restarts before the
run completes, the vault is unrecoverable and the run must start over with a
fresh vault.

### The run above was lost to a restart (2026-11-13 ~14:53 WAT) — and the fix

That is exactly what happened: a runtime/VM restart killed the API server on
`:3001` and wiped `/tmp`, and with it job `16e01aae-…` and its mnemonic. The
user's 500,000 signet sats are confirmed on-chain at
`tb1q9fua3vz0hlg7jyfvqth434f39qsaranklrfvzs` (one funding transaction,
unspent) but the key is lost, so they are stranded — signet-only test coin
with no real value, and no recovery is possible. Nothing had been broadcast
for that run (no deposit, no registration, no VTXO), so there is no unknown
transaction state. The old vault and funding addresses must never be reused.

The fix (same day): every fund job is now persisted to a mode-600 file under
`apps/api/.data/tachi-fund-jobs/<jobId>.json` (gitignored, never committed)
the moment it is created, and re-written after every stage transition. The
file holds the mnemonic, so on server start the API restores unfinished jobs
and resumes them from their recorded stage instead of losing them. The
mnemonic never appears in logs, API responses, or the public job record —
only in that locked file. Trade-off, stated plainly: this is recoverability
over memory-only secrecy, the same trade-off as the DrawBound operator vault
(mnemonic in a mode-600 file). Anyone with read access to this machine can
read the file, so the design is only acceptable for disposable signet-only
vaults, never for mainnet funds. Known limitation: a crash in the
milliseconds between a transaction being broadcast and its txid being
persisted could cause a repeated deposit on resume; the persist is
synchronous and happens immediately after each txid is recorded, so that
window is as small as this design allows. A fresh run through the patched
flow follows below.

### Fund-flow run 2026-11-13 (through the patched flow — restart-resilient)

| Stage | Result |
|---|---|
| route | `POST /api/tachi/vault/fund` → 202, job `8cf6303e-1acf-47df-9652-25f8a0b05c01` |
| vault | `tb1pqq8uzstell7qkxx2tgjpfqd0yhlm0suvcv78f2d2d0pfgr6n8wzsdq0wg9`, fresh disposable vault (patched flow) |
| funding wallet | `tb1qp4uqqjte740vkyensr7mkffsrdjh2wyy5fvc6m` |
| faucet | **Failed from this VM again** — the claim hung and the adapter's 30 s timeout aborted it (`This operation was aborted`). Job parked in `awaiting-manual-funding`; nothing broadcast. |
| restart proof | The API server was killed and restarted mid-run: the job was restored from its mode-600 file with the same vault and funding addresses, still awaiting manual funding. The previous run's failure mode is fixed. |
| deposit / register | **Not run yet** — awaiting manual funding. |

To complete this run: fund `tb1qp4uqqjte740vkyensr7mkffsrdjh2wyy5fvc6m` from a
signet faucet (e.g. from a browser), then
`POST /api/tachi/vault/fund/8cf6303e-1acf-47df-9652-25f8a0b05c01/continue`. The
mnemonic for this vault is persisted in the server's mode-600 job file, so a
restart no longer strands it.

### Fund-flow run 2026-11-14 — COMPLETE (through the patched flow)

The run above completed on Sat 2026-11-14, 18:36:58 UTC (19:36:58 WAT).

| Stage | Result |
|---|---|
| funding | User claimed the Tachi faucet (faucet.tachibtc.com/signet) after the 24 h limit reset (~14:38 WAT): tx `997d960faa3662fc0a2edcd25db6d6e9ab2d9422733831b0139a8d35fa76100f`, **500,000 sats to the funding wallet** (`tb1qp4uqqjte740vkyensr7mkffsrdjh2wyy5fvc6m`, vout 0). Seen in the mempool 18:01 UTC; confirmed on-chain afterwards (the runner's daemon-RPC confirmed-balance check passed, and the deposit below spent it). |
| deposit | `31d80d236054775990af91eb3335d0479bca99cbde51df1f045ff98cbba447a0`, **100,000 sats**, funding wallet → vault P2TR. [Tachi Explorer](https://signet.tachibtcscan.com/tx/31d80d236054775990af91eb3335d0479bca99cbde51df1f045ff98cbba447a0) · [mempool.space](https://mempool.space/signet/tx/31d80d236054775990af91eb3335d0479bca99cbde51df1f045ff98cbba447a0). Note: the Tachi explorer indexes Tachi transactions, not L1 Bitcoin transactions, so the deposit renders there as an empty page — the mempool.space link is the verifiable one for the L1 deposit. The change (~400,000 sats minus fee) remains in the funding wallet. |
| registration (`TxVaultOpen`) | Broadcast hash `B5F38F2599D8AA63A4BFFCFE897EFE0C4362500D5B284F4EF199CC8C1975A55E` (uppercase as returned by the daemon), **VTXO `e65c7da55ceaaaae41164897a617b07e07e39b89dbf892aeeecb5d17521aeeeb`**, fee 1 sat. [Tachi Explorer](https://signet.tachibtcscan.com/tx/B5F38F2599D8AA63A4BFFCFE897EFE0C4362500D5B284F4EF199CC8C1975A55E) — verified live: Status Confirmed, type deposit, state `committed`, code 0, **epoch 1741787**, block `FBF19CFC465ADACC5F876A7922DE81E22CFD5E5C2E1F428FD0EE085E57F235C7`, time 1794681411 (2026-11-14 18:36:51 UTC), vout 100,000 sats. |
| job | `8cf6303e-1acf-47df-9652-25f8a0b05c01`, status `complete`, stage `complete`, error null. |

**What went wrong on the way (all recovered, nothing lost):**
- A runtime restart at ~18:21 UTC killed the API server mid-run; it was restarted and the job restored from its mode-600 file with identical addresses — the restart-resilience fix held again.
- The deposit then failed **twice** (18:26:41 and 18:31:17 UTC) with the same error, recorded verbatim: `could not verify the vault is unfunded before depositing (one-deposit-per-vault guard): RPC scantxoutset failed: bitcoin rpc error -8: Scan already in progress, use action "abort" or "status"`. The failure is in the SDK's one-deposit guard (`depositTaurusVault` in `@tachibtc/taurus-vault-core`): it runs its own `scantxoutset`, which the shared public daemon's global lock rejects while any other caller's scan is in flight. The adapter already retried `wallet.sync()` the same way, but the SDK call had no retry. Nothing was broadcast on either failure (deposit stayed null), so both retries were safe.
- The fix (in this same commit): `packages/tachi-adapter/src/index.ts` now wraps the `depositTaurusVault` call in the adapter's existing `withScanLockRetry` (20 attempts, 2 s → 30 s backoff). The retry only fires on the scan-lock message; the guard precedes any broadcast, so a retried call cannot double-deposit. Tests stayed 121/121, typecheck clean, API bundle rebuilt. After the fix, the third attempt deposited and registered on the first try (18:36:58 UTC).
- L1 block heights for the funding and deposit transactions were **not captured**: Blockstream rate-limited this VM's shared IP (700 req/hr) and mempool.space was unreachable from it during the verification window. Confirmation of both is established by the daemon instead — the runner's confirmed-balance check passed before the deposit, and registration succeeded, which requires the deposit confirmed. The Tachi-side registration (epoch, block hash, time above) is verified on the explorer.

**Status of the two integration requirements:** Req 1 (SDK integration, live signet transactions) is now met end-to-end through the product flow — vault created, funded, deposited, registered, all via the Tachi SDK, with a committed VTXO on signet. Req 2 (in-app notification with a clickable explorer link) is met in code (per-tx explorer links + toast, landed 2026-11-13) and the links above are the live proof. The merchant-transfer cosign wall is unchanged: no Tachi-settled merchant payment is possible or claimed.

## Pay-to-vault merchant settlement (2026-11-14, signet)

The cosign wall above is what pay-to-vault routes around: a customer pays an invoice by depositing L1 BTC (signet) straight into the merchant's persistent Tachi vault — a plain Bitcoin transaction the customer's wallet signs alone, so no 5-of-7 quorum cosign is involved at any step. The API watches the vault address, registers the deposit as a VTXO (TxVaultOpen), and marks the invoice paid. The honest claim is "payment settles into the merchant's Tachi vault", never a Tachi transfer to a third party.

- Merchant vault: one persistent vault for `merchant-demo`, created once from the live quorum (`POST /api/tachi/merchant-vault`, env-gated + admin token), persisted to a mode-600 file (`apps/api/.data/tachi-merchant-vault.json`) and restored on server start — the same recoverability trade-off as the fund jobs.
- Payment intent: `POST /api/tachi/invoices/:id/pay-vault` (env-gated + admin token) starts a background watcher; `GET …/pay-vault/:paymentId` polls it; a failed payment can be retried (`POST …/retry`). The invoice's expiry is extended to the 90-minute watch deadline when the intent is created, so a slow signet block cannot expire it out from under a payment already on its way.
- Matching is by claim (should-fix tranche 2): a watcher snapshots deposits already in the vault at first scan and only claims a pre-existing deposit when it exactly covers what is owed; deposits first seen afterwards are claimed synchronously to one invoice, so two same-amount invoices cannot take the same deposit. A partial deposit is claimed/registered with the remainder exposed and topped up later; an overpayment settles with `excessSats` recorded; a covering deposit after invoice expiry settles flagged `late` (expiry is no longer extended). Unclaimed deposits are recorded as unmatched, never silently lost.
- Registration attribution: `registerDeposit` returns an already-registered VTXO (empty broadcast hash) when one exists for the amount. The runner snapshots the unspent VTXO ids for the amount *before* registering, so an empty-hash result for a VTXO that was already there fails loudly (it belongs to an earlier payment) while an empty-hash result for a new VTXO is accepted (crash recovery). **Same-amount limitation:** two deposits of the same amount cannot both be *registered* through one merchant vault while the first VTXO is unspent — registration is keyed by amount and the VTXO record carries no deposit txid. The second deposit is claimed to the correct invoice and flagged `registration-blocked` (retry after the first VTXO is spent settles it) rather than credited to the wrong VTXO or dropped. Distinct amounts settle fine, one after another.
- Explorer links are routed by layer: the L1 deposit links to mempool.space (the Tachi explorer does not index L1 Bitcoin transactions — its link renders an empty page for them); the registration links to `signet.tachibtcscan.com/tx/<hash>`. The web checkout (`PayVaultCheckout.tsx`, in the PAY IT FOR REAL section) shows the vault address + amount, polls the payment, and fires the same toast with the registration link.
- The customer payment itself reuses the SDK's `depositToVault` with the source wallet and the destination vault as separate arguments — the SDK never checks that the funding wallet owns the vault, so paying from one vault's wallet into another vault's P2TR is a supported call shape (`depositFromVaultToVault` in the adapter, with `allowRedeposit` because a receiving vault takes many deposits).

### Pay-to-vault demo run 2026-11-14 — COMPLETE (through the product flow)

Sat 2026-11-14, 20:15:22 UTC (21:15:22 WAT). Invoice paid from the fund run's funding-wallet change — no new faucet claim (the operator's 0.005 BTC 24 h allowance was used ~18:58 WAT).

| Stage | Result |
|---|---|
| merchant vault | `tb1pvntu00a2n4450mttxygd2n82hrwjxpnej4s3uwgealmpl30hfsqqxrxtxf`, created once from the live 7-validator quorum |
| invoice | `73f67cf3-87b5-4e6d-81a2-88db2cfbc837`, **10,000 sats**, memo "SatsLoom pay-to-vault demo" |
| payment | `0464df92-54fa-4973-80a4-892124538172`, status `paid`, stage `paid`, error null |
| deposit (customer payment) | `342206613f1dbfdcffaf46f13edd507d98c696d53890d120207ae09349b324b5`, **10,000 sats**, funding wallet `tb1qp4uqqjte740vkyensr7mkffsrdjh2wyy5fvc6m` (confirmed 399,718 sats before the payment) → merchant vault P2TR. [mempool.space](https://mempool.space/signet/tx/342206613f1dbfdcffaf46f13edd507d98c696d53890d120207ae09349b324b5). Broadcast ~19:57 UTC; confirmed after ~18 minutes (signet was slow). |
| registration (`TxVaultOpen`) | Broadcast hash `BAE751123DDB3CCF6541B7B1737571013898F0BD734AF2D4977D16EE72DAF159` (uppercase as returned by the daemon), **VTXO `8195ec8cd4835653c1783d629231f2e7b5122e5f5de4017c1b2d94c33b4a2f01`**, fee 1 sat. [Tachi Explorer](https://signet.tachibtcscan.com/tx/BAE751123DDB3CCF6541B7B1737571013898F0BD734AF2D4977D16EE72DAF159) — verified live: Status Confirmed, type deposit, state `committed`, code 0, **epoch 1742929**, block `8D430BF7AB10A284B9D2BF9EF29D0F4DCC9C2A9FFD9B6A37F3C0CB672DCD2C22`, time 1794687300 (2026-11-14 20:15:00 UTC), vout 10,000 sats, Unspent (VTXO). The VTXO was also confirmed unspent in the merchant vault via the adapter, and the invoice reads `confirmed` / `PAYMENT_CONFIRMED` with settlement `routeId: tachi-pay-vault`, `status: settled`, `simulation: false`. |
| funding wallet after | ~389,718 sats (399,718 − 10,000 deposit − fee). |

**What went wrong on the way:** nothing was lost, but the deposit took ~18 minutes to confirm (signet was slow; Blockstream showed `confirmed: false` at ~20:04 UTC and then rate-limited this VM's shared IP, so the L1 confirmation block height was not captured — confirmation is established by the daemon instead, which only sees confirmed UTXOs). No restarts, no retries, no scan-lock failures this run: the cross-vault deposit landed on the first try.

**Updated status of the two integration requirements:** Req 1 is now met for merchant payments too, via pay-to-vault — a real invoice settled end-to-end through the product flow (deposit + registration, both live on signet, both verified above). Req 2 is met in code and in the live run (per-tx explorer links + toast). The remaining honest limit: this settles *into* the merchant's vault. A Tachi transfer to a third party still needs the 5-of-7 quorum cosign, and the cosign question to the team is still open — say so plainly in the confirmation DM.

## Instant merchant settlement (2026-11-28, signet)

The Tachi team's feedback on the SatsLoom demo (28 Nov 2026) asked for the payment flow to demonstrate instant settlement: invoice creation and payment through Tachi, instant confirmation into the merchant's vault, and an in-app confirmation with a Tachi Explorer link — with no mempool.space step, because a merchant payment must not wait for Bitcoin block confirmations. The pay-to-vault route above cannot do that: its payment leg IS a Bitcoin transaction, and the watcher waits ~10 minutes for a block. The instant flow replaces the payment leg with an owner-signed Tachi transfer.

**What the 2026-11-28 signet experiment proved (do not re-litigate):** an owner-signed `TxTransfer` paying the merchant vault's P2TR commits on the Tachi ledger in seconds, with no L1 transaction and no quorum cosign. Transfer `A51F1E426E1938D9883821FD6478518C2E525ADFB4D2E26D080ACDCBE5B9FB87`, type transfer, committed, code 0, **epoch 1976781**: 5,000 sats into the merchant vault `tb1pvntu…`, merchant VTXO `db85b1ba918084561fd7449607fe76c41012f12b5cca53cbc807c7c985d2a691` (5,000 sats, locked=false). [Tachi Explorer](https://signet.tachibtcscan.com/tx/A51F1E426E1938D9883821FD6478518C2E525ADFB4D2E26D080ACDCBE5B9FB87). The transfer spent a deposit-minted VTXO owned by the customer vault's user key (`c621b012…`, 9,990 sats); its change VTXO (`c96b9564…`, 3,990 sats) is owned by the customer vault's internal key.

**Correction (2026-11-30, Tachi team): the experiment proved the payment leg, not the settlement loop.** The VTXOs it minted — merchant `db85b1ba…` and change `c96b9564…` — are owned by the vault addresses' Taproot output keys, keys nobody holds, so they are stranded and unrecoverable: the merchant could never spend their payment, and the customer could never re-spend the change. The same applies to every transfer the old code made (see the stranded list below). The fix pays x-only keys instead, and the loop-closing proof is in the section after the 2026-11-28 demo run.

**The model, corrected 2026-11-30 (Tachi team):** a transfer's outputs must pay x-only keys, never vault P2TR addresses. The payment output goes to the merchant's x-only public key and the change output goes back to the sender vault's own x-only key, so both new VTXOs are owned by keys their holders can spend: the merchant re-spends their payment with their own signature, and the sender re-spends the change. Ledger transfers need no quorum at all — the quorum cosign (`cosignRefund`) is only for moving vault BTC back on-chain, and the unilateral exit spends the vault's on-chain funding output after its CSV delay, not ledger VTXOs. The old model — pay the vault P2TR, onward spend needs quorum or CSV exit — was wrong: a VTXO paid to a vault address is owned by the address's Taproot output key, which nobody holds, and it cannot be spent through the merchant key, quorum or CSV exit. One top-up now funds payments until its balance runs out, because the change is spendable.

**How the product flow works:**

- Customer vault: one persistent vault for the demo (`tb1pyaz8v5fha6ke2t00kvzahm9qjuacfquhzntgl2cxkm7scx628k3s7cydz0` — the experiment vault, imported from its mnemonic, never re-created), persisted to a mode-600 file (`apps/api/.data/tachi-customer-vault.json`) and restored on server start — the same recoverability trade-off as the merchant vault. `GET /api/tachi/customer-vault` shows its address, its live spendable balance (user-key-owned VTXOs — which now includes a past payment's change, since change pays the sender's x-only key), and the top-up state.
- Top-up: `POST /api/tachi/customer-vault/top-up` (env-gated + admin token) deposits 50,000 sats from the completed fund run's funding wallet (`tb1qp4uqqj…`, job `8cf6303e…`) into the customer vault P2TR via `depositFromVaultToVault` (vault and funding wallet from different mnemonics — a supported call shape), waits for one signet confirmation, finds the deposit's vout from the daemon scan, and registers it through the same `registerDeposit` path the fund flow uses. The funding outpoint (txid/vout) and the minted VTXO id are recorded before the top-up reports complete — a transfer's PSBT input needs that exact outpoint. A top-up that finds the recorded VTXO still unspent deposits nothing; a top-up whose record was lost to a crash recovers the mapping only when exactly one unspent VTXO and one unspent deposit of the top-up amount exist, and fails loudly otherwise. The L1 confirmation is the slow leg (~10–15 minutes on signet); the top-up runs in the background.
- Payment: `POST /api/tachi/invoices/:id/pay-instant` (env-gated + admin token) executes the transfer synchronously — the adapter's `transferToMerchantVault` selects the one recorded deposit-minted VTXO (or the previous payment's change VTXO), builds the PSBT (outputs: the merchant's x-only key for the amount, the customer vault's own x-only key for the change — via `payments.p2tr({ pubkey: xOnly })`, never a vault P2TR address, which the transfer refuses), builds the transfer, signs it, decode-verifies it on the daemon before broadcast (nonce / fee / inputs / outputs), broadcasts, and waits for the commit. The fee comes from the daemon's own estimate, capped at 1,000 sats — never hard-coded. The merchant and change VTXO ids are read back from the ledger afterwards (snapshot before, diff after), never guessed. The payment record is persisted to a mode-600 file BEFORE broadcast, so a restart cannot lose a payment that is already on-ledger. `GET …/pay-instant/:paymentId` polls it. A payment interrupted mid-transfer is marked failed on restore, never resumed — re-running it would double-spend.
- The web checkout (`PayInstantCheckout.tsx`, the PRIMARY flow in the PAY IT FOR REAL section) shows the customer vault's spendable balance, pays with "Pay instantly with Tachi", and shows the transfer hash, merchant VTXO, epoch, and fee — all linking to the Tachi Explorer. No mempool.space link anywhere in this flow. The old `PayVaultCheckout` stays as the secondary "pay by Bitcoin deposit (slower — waits for a block)" option.

### Instant demo run 2026-11-28 — COMPLETE (through the product flow)

Sat 2026-11-28, 19:53:53–19:53:58 UTC (20:53:53–20:53:58 WAT). The whole payment leg took ~5 seconds from POST to PAID — no block wait anywhere on it.

| Stage | Result |
|---|---|
| customer vault | `tb1pyaz8v5fha6ke2t00kvzahm9qjuacfquhzntgl2cxkm7scx628k3s7cydz0` (the experiment vault, imported from its mnemonic; record `apps/api/.data/tachi-customer-vault.json`, mode 600) |
| merchant vault | `tb1pvntu00a2n4450mttxygd2n82hrwjxpnej4s3uwgealmpl30hfsqqxrxtxf`, unchanged |
| top-up (one-time setup) | `POST /api/tachi/customer-vault/top-up` at 19:37:22 WAT: 50,000-sat deposit `f9d9c7d62e001f43584c1a16ef01984a70eb587ce4df2cd3d6b77c02e3cdfc3e` from the fund run's funding wallet `tb1qp4uqqj…`, confirmed in signet block 332892 (~19:49 UTC, ~11 minutes), registered as VTXO `9dcde3857f09e1d8e22bab1a679397ff5fd3b984cab3d13c74545e2d58dc8e61`; top-up complete 19:53:00 UTC. The daemon scan lagged the block by ~4 minutes — the wait was the scan, not the chain. |
| invoice | `37d4ada9-0614-449b-b0e6-a94ec47a0c78`, **5,000 sats**, memo "SatsLoom instant settlement demo" |
| payment | `d6894969-1067-4a5d-a9ff-ea7780bc6a51`, status `paid`, stage `paid`, error null |
| transfer (`TxTransfer`) | Hash `18BF4D6794E29F0BCB3383824DF79F960972D3F56F738AC81B4F5B2BB861DEAB` (uppercase as returned by the daemon), **merchant VTXO `3a93bf825acc0df69a3e0a167a49c5e0e78c9294802ce2f546e03fcaed5a8e91`** (5,000 sats), change VTXO `08d043c366745e800206b5b7e01c9b5f8782463fdad5a214615c748549e62902` (44,999 sats), **fee 1 sat** (from the daemon's fee estimate, not hard-coded). [Tachi Explorer](https://signet.tachibtcscan.com/tx/18BF4D6794E29F0BCB3383824DF79F960972D3F56F738AC81B4F5B2BB861DEAB) — verified live: type transfer, state `committed`, code 0, **epoch 1977131**, input VTXO `9dcde385…` (50,000 sats, from the top-up deposit `f9d9c7d6…` vout 0), outputs 5,000 sats to the merchant vault key and 44,999 sats change to the customer vault key. The invoice reads `confirmed` / `PAYMENT_CONFIRMED` with settlement `routeId: tachi-pay-instant`, `status: settled`, `simulation: false`. |
| customer vault after | funding mapping cleared (the 50,000-sat VTXO is spent); the 44,999-sat change VTXO `08d043c3…` is owned by the customer vault address's output key and is stranded — the next payment needed a fresh top-up. (Under the 2026-11-30 fix the change would be owned by the customer vault's own x-only key and re-recorded as the next payment's input.) |

**What went wrong on the way:** nothing was lost, but the top-up's L1 confirmation took ~11 minutes (signet was slow) and the daemon scan lagged the confirming block by ~4 minutes. The payment itself committed in ~5 seconds. No restarts, no retries, no scan-lock failures on the payment leg.

## X-only-key fix (2026-11-30) — the settlement loop closes

The Tachi team answered the onward-spend questions on 30 Nov 2026, and the answer corrected the model this document held: ledger transfers need **no quorum**. The bug was ours — every transfer above paid a vault P2TR address, and a VTXO paid to a vault address is owned by the address's Taproot output key, a key nobody holds. The fix, in `packages/tachi-adapter/src/index.ts` (`transferToMerchantVault` / `transferToXOnlyKey`): the payment output pays the merchant's x-only public key and the change output pays the sender vault's own x-only key, via `payments.p2tr({ pubkey: xOnly })` — the `pubkey` option is the output key used verbatim, while `internalPubkey` would be tweaked and produce an output key nobody's raw key matches. A transfer output paid to a vault P2TR address is refused outright. The merchant's payment VTXO is therefore owned by the merchant's key (re-spendable with their own signature), and the change VTXO is owned by the sender's key (the next payment's input).

**Stranded VTXOs (verified live from the daemon, 30 Nov 2026 — never spend, never reuse as inputs; all signet-only, 126,968 sats total):**

| VTXO | Sats | From |
|---|---|---|
| `db85b1ba918084561fd7449607fe76c41012f12b5cca53cbc807c7c985d2a691` | 5,000 | merchant payment, 28 Nov experiment |
| `3a93bf825acc0df69a3e0a167a49c5e0e78c9294802ce2f546e03fcaed5a8e91` | 5,000 | merchant payment, 28 Nov app run |
| `79077e02f87be550a99a738f88ec51b400bf128a4ce049502ab57b0b532e692a` | 5,000 | merchant payment, 28 Nov video run |
| `c96b9564710aa58167625d8e8b74acb787b58a6502d03be7e8df0ace65593656` | 3,990 | customer-vault change, 28 Nov experiment |
| `08d043c366745e800206b5b7e01c9b5f8782463fdad5a214615c748549e62902` | 44,999 | customer-vault change, 28 Nov app run |
| `ac3ee1338ef588fad639b53dfcbc79bc0d116c5272f6897b282dd5311e06613f` | 44,999 | customer-vault change, 28 Nov video run |
| `d9a745437064aef9b710707cd57ae6b9f9d30e7676f38ffd3ae186172e91e075` | 1,000 | DrawBound first draw output, 13 Nov |
| `fae093ace6ceb4f75f7041814b6fae1c5a7e642ee949a0c79f144a20d06fe04a` | 7,990 | DrawBound first draw change, 13 Nov |
| `c3dea8f207f74b00b3e26611de1be89bc948599c60e1b09bed5730751cf8d03e` | 1,000 | DrawBound second draw output, 20 Nov |
| `ef27747ff01db9d1db346f952502185ea80976894026761620cfb9fb410148fb` | 7,990 | DrawBound second draw change, 20 Nov |

Not stranded (user-key-owned, spendable): pay-to-vault deposit VTXOs `8195ec8cd4835653c1783d629231f2e7b5122e5f5de4017c1b2d94c33b4a2f01` (10,000) and `e59390d706467836ee1008be5bafd7dd6c79eeb72596dc591079a5d551be1934` (11,000). The team also confirmed: validator set via `GET /tachi_validatorsPower`; `POST /tachi_signTransaction` (`cosignRefund`) is vault refunds only, with no public cosign endpoint for ledger transfers because they don't need one; unilateral exit spends the vault's on-chain funding output after its CSV delay (144/432/1008/2016 blocks by balance tier), not ledger VTXOs. Their own SDK example (`examples/vtxo.ts:373`) makes the same address-payment mistake.

### Loop-closing proof run 2026-11-30 — COMPLETE

Sun 2026-11-30, 14:29–14:48 UTC (15:29–15:48 WAT), through the product flow plus one scripted merchant spend. The settlement loop now closes: the merchant received a VTXO owned by their own key and re-spent it with their own signature — no quorum, no CSV exit.

| Stage | Result |
|---|---|
| top-up (one-time setup) | `POST /api/tachi/customer-vault/top-up` at 14:29:28 UTC: 50,000-sat deposit `05f3b648c8a0c9f67d4644bda12f6bc443dd435a002bbe6d7e07dac4aa7c30c8` from the fund run's funding wallet, confirmed in signet block 333133 (~14:41:58 UTC, ~12 minutes). The API's own confirmation wait saw it this run (mempool.space answered), so no rescue was needed. Registration (deposit / `TxVaultOpen`) `28f60db88e659749f0a7889423889b0bc20d31ae06ca2b37d7b4b5f7357106c0`, committed, code 0, **epoch 2006989**, fee 1 sat, minting VTXO `9992da761744a2de89eb38f20c3c70f9709718521638fa682fb3c819e8d6c49a` (50,000 sats) — the VTXO id was verified by direct computation, sha256(registration hash \|\| vout 0). Top-up complete 14:45:04 UTC. |
| invoice | `672ec09c-b5b1-4b5e-870f-f16c467c27f3`, **5,000 sats**, memo "SatsLoom x-only-key fix proof" |
| payment | `ced1f294-c0cb-4a3a-8223-7de1954ce3db`, status `paid`, stage `paid`, error null, 14:47:05–14:47:12 UTC (**~7 seconds**, no block wait) |
| transfer (`TxTransfer`) | Hash `7AB5872ED9608E13D1C2992DC39532F8E7E0778B8DEA92AF6A25F903B96920B8`, **merchant VTXO `a5a684cbae85b74ad9b4dab4ad50a6bde5f47c84f920702e9f0ab6f79b87cea6`** (5,000 sats), change VTXO `3879babd1db1cec21db5e6059a64f7afcc4f17036d155dc6fe21d8870306664a` (44,999 sats), **fee 1 sat**. [Tachi Explorer](https://signet.tachibtcscan.com/tx/7AB5872ED9608E13D1C2992DC39532F8E7E0778B8DEA92AF6A25F903B96920B8) — verified live (page rendered): type transfer, state `committed`, code 0, **epoch 2007014**, input VTXO `9992da76…` (50,000 sats, from the top-up deposit `05f3b648…` vout 0), vout 0 owner `d581fae4f23d571e02285ddcd3f6b8bbc340afbc195d9b3cecc7f3ba6aa9ff13` (the merchant's x-only key) 5,000 sats, vout 1 owner `19584dc6f1a0c713110611948e1d2165663c6cd810ff5159136dbdb8b584e6f4` (the customer vault's x-only key) 44,999 sats. The invoice reads `confirmed` / `PAYMENT_CONFIRMED` with settlement `routeId: tachi-pay-instant`, `status: settled`, `simulation: false`. The daemon's own `getVtxo` reads agree: merchant VTXO owner = merchant key, spent=false, height 2007015; change VTXO owner = customer key, spent=false. |
| merchant spend (loop closes) | Merchant-key-signed transfer `7D823ACE61C3E18CDC8E1ADD2A8D94D0890E732D074882BFC437F713A4CA2170`, committed, **epoch 2007028**, fee 1 sat, via `transferToXOnlyKey` with the merchant vault as sender (input = payment transfer hash + vout 0), paying 4,999 sats back to the customer vault's x-only key. New VTXO `f770587677cd5b24b5fa220e074cd0a4682c07de0eca3a7fa29cb616a5c0951d` (4,999 sats, owner = customer key, height 2007029); the merchant VTXO `a5a684cb…` now reads spent=true on the daemon. [Tachi Explorer](https://signet.tachibtcscan.com/tx/7D823ACE61C3E18CDC8E1ADD2A8D94D0890E732D074882BFC437F713A4CA2170) — the adapter's commit wait is the confirmation here (it only returns after the daemon reports the commit); the explorer fetch from this VM returned only the app shell that minute, so the page itself was not render-verified for this second transfer, but the daemon state (input spent, output minted to the customer key) is the same evidence the explorer displays. Proof script: `apps/api/scripts/merchant-spend-proof.mts` (untracked scratch, not part of the product change). |
| customer vault after | spendable **49,998 sats**: change VTXO `3879babd…` (44,999) + returned VTXO `f7705876…` (4,999) — both owned by the customer key. The funding mapping was re-recorded to the change VTXO after the payment, and the merchant's return landed as a second spendable VTXO. One top-up now funds payments until its balance runs out. |

**What went wrong on the way:** nothing was lost. The top-up's L1 confirmation took ~12 minutes (signet was slow) and the daemon scan lagged the confirming block by ~4 minutes; the API's mempool.space poll worked this run, so the top-up completed on its own with no rescue. The payment and the merchant spend each committed in seconds.

## Live mode + Fly.io deployment (2026-12-01)

The public site could not issue an invoice: `https://satsloom.vercel.app/api/*` returned Vercel 404, because `vercel.json` routed `/api/*` to an `api` service Vercel never executes. The fix is two parts — a live-mode split in the API, and a real deployment for it.

### The live-mode split

`requireDemoMode` used to gate *every* invoice/checkout route, so turning demo mode off would 503 the whole invoice surface. It is now `requireSimulation`, gating only the simulation-only routes (simulate-payment, simulated settle/refund/payouts, route selection, x402 demo receipts) — those answer 503 in production, even to the admin token. Real routes work when live-configured:

- `POST /api/invoices` and `POST /api/checkout/session` create real invoices, labelled `simulation: false` (`invoiceView` too). They are the only writes that do not need the admin token in production: they move no money, they are rate-limited, and the public site issues invoices from the browser, where no token exists.
- The Tachi routes (fund, merchant vault, pay-vault, pay-instant, top-up) keep working in production and stay admin-gated — they spend or watch funds.
- `GET /api/health` reports `paymentExecution: "tachi-signet"` when the fund flow is enabled (the Lightning rail is a fixture — no LND node is configured — so live settlement is the Tachi flows only), plus a `tachi` block with the enabled flag, network, and routes. It never claims a Lightning rail that is not configured.
- Verified by `apps/api/src/live-mode.test.ts` (production env via dynamic import): real invoice + checkout session return `simulation: false`; all seven simulation routes return the same 503; health reports `tachi-signet`; Tachi routes stay admin-gated (401 without a token).

### Customer wallet connect

PayVaultCheckout now offers **Connect Xverse** (sats-connect v4: `request("getAccounts")` / `request("sendTransfer")`, signet network) and **Connect UniSat** (`window.unisat`), so a visitor pays the exact deposit from their own signet wallet in one click; the existing watcher confirms it. If neither wallet is installed the section shows install links, and the manual address + amount stays as the fallback. Rules enforced in `apps/web/src/lib/wallet.ts` (13 tests, mocked providers): keys never leave the wallet; the site never asks for, accepts, or handles a mnemonic/seed/private key; only tb1… (signet) payment addresses are accepted, so a mainnet wallet fails loudly instead of sending real funds. The instant path still pays from the server-side demo customer vault — a visitor cannot connect their own Tachi vault to it, because that would need their vault mnemonic.

### Deployment: API on Fly.io, web on Vercel

`fly.toml` (app `satsloom-api`, region `jnb`, fallback `lhr`): Docker image from `Dockerfile.api`, 1 GB volume `satsloom-data` at `/app/data`, HTTP health check on `/api/health`, `auto_stop_machines = false`, `min_machines_running = 1`. Env in the file: `NODE_ENV=production`, `PORT=3001`, `SATSLOOM_DEMO_MODE=false`, `SATSLOOM_TACHI_FUND_ENABLED=true`, `SATSLOOM_DATA_FILE=/app/data/satsloom.json`, `WEB_ORIGIN=https://satsloom.vercel.app`. Secrets via `fly secrets set` only: `SATSLOOM_ADMIN_TOKEN`, `SATSLOOM_PROOF_SECRET`.

**Persistence — the volume covers everything.** All server-persisted state defaults under one directory (`apps/api/src/data-dir.ts`: `SATSLOOM_DATA_DIR`, else the directory of `SATSLOOM_DATA_FILE`, else `./.data`), so pointing the store at `/app/data/satsloom.json` puts the merchant/customer vaults, fund jobs, and payment records on the volume too — no per-path variables needed (the individual `SATSLOOM_TACHI_*` overrides still work). Before this change the five Tachi paths defaulted to a working-directory `.data/` that a container restart would wipe; the audit that found it is recorded in the deployment notes above.

**`.dockerignore` fix:** `apps/api/.data/` is now excluded. Before, `COPY apps/api/` baked the local mode-600 vault/job files — mnemonics included — into the image. Treat any image built from this tree before the fix as containing those mnemonics.

### Runbook (deploy)

Prerequisites: a Fly.io account and `fly auth login`. The app name `satsloom-api` (hostname `https://satsloom-api.fly.dev`) is assumed free — if `fly launch` reports it taken, pick a new name and update `fly.toml`, the Vercel rewrite below, and this section.

```sh
fly launch --no-deploy            # first time only; accepts fly.toml
fly volumes create satsloom-data --size 1 --region jnb
fly secrets set SATSLOOM_ADMIN_TOKEN=<redacted> SATSLOOM_PROOF_SECRET=<redacted>
fly deploy
curl -s https://satsloom-api.fly.dev/api/health   # paymentExecution: "tachi-signet"
```

**One-off data migration** — the local `apps/api/.data/` (merchant vault, customer vault, fund job `8cf6303e-…`, payment records; 156K) must land on the volume, or the deployment starts fresh (new vaults, new fund job; top-ups fail until a new fund job completes). Copy it over `fly ssh` in base64 chunks (the files contain mnemonics — never print them, never commit them):

```sh
# on this VM: tar + base64 the local .data, split into chunks, and write
# them through `fly ssh console` into /app/data/ (merchant/customer vault
# files, tachi-fund-jobs/, tachi-payments/, tachi-instant-payments/).
# Verify with sha256 on the machine, then restart the app:
fly apps restart satsloom-api
```

**Vercel rewrite (HELD — apply only after the Fly hostname is confirmed):** in `vercel.json`, replace the `/api/*` service destination with `{"source": "/api/(.*)", "destination": "https://satsloom-api.fly.dev/api/$1"}` and remove the `services.api` block (keep `services.web`). The web code calls same-origin `/api/...`, so no web change is needed. Verify after deploy: `curl -s https://satsloom.vercel.app/api/health` must return the API envelope, not Vercel 404; create an invoice from the public site and confirm `simulation: false`.

**Still open:** starting a pay-vault watcher (`POST /api/tachi/invoices/:id/pay-vault`) needs the admin token, so a random visitor cannot start a payment on their own — the operator pastes the token in the checkout today. The intent spends nothing (it only watches and registers), so making it public like invoice creation is a small follow-up — it changes the security posture, so it needs an explicit go-ahead.
