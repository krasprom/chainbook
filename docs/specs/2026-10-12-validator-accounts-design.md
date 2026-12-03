# Validator accounts (vote + identity) — design

> Date: 2026-10-12
> Status: approved in chat, awaiting written-spec review
> Audience: validator operators who need income/expense bookkeeping (taxes, reporting)

## Purpose

Let a user add a Solana validator — its **vote account** and **identity (node)
account** — and get an accounting ledger of the validator's economics: inflation
commission, block (leader fee) rewards, Jito MEV commission, vote fees, plus the
real money movements (withdrawals from the vote account, top-ups / withdrawals of
the identity).

The hard constraint: these addresses appear in ~1 vote transaction per slot
(~430k per epoch). Vote transactions must be excluded **at collection time** —
we never page through them in the normal sync, and never store them.

## Decisions (locked)

| Question | Decision |
|---|---|
| Granularity | **One aggregated row per epoch per income/expense kind.** Accounting has no notion of "epoch"; the row is just a dated amount, the epoch number is a reference label. |
| Add UX | **One "Validator" object over two addresses.** User pastes either address; we resolve the pair and create both. Filters/dashboard treat it as one wallet. |
| Storage | `validators` table + **two `wallets` rows** (`kind = validator_vote / validator_identity`) linked by `validator_id`. Every per-address mechanism (on-chain anchor, wallet-drift, `sync_status`) keeps working unchanged. |
| Sync | **Separate epoch-cursor sync** (`validator-sync`), not a branch inside the signature-paginated `syncWallet`. The normal Helius root/ATA sync never runs for validator wallets. |
| Identity transfers | **Residual-driven drill-down**: reconcile the identity balance per epoch; scan only where the balance does not add up. |
| Packaging | **Self-contained module** (`backend/src/modules/validators/`), switchable per user by entitlement and globally by env, with no change to core query paths. |
| Subscription lapse | **Freeze**: existing validator data stays visible (ledger, dashboard, exports); sync and adding new validators stop; re-enabling resumes from the epoch cursor. |
| History depth | **Full history, hybrid**: chain data (RPC) wherever it exists; Trillium per-epoch stats (CC BY 4.0) for block rewards / vote cost of epochs whose leader schedule RPC no longer serves. |

## Background — what is and isn't a transaction

Verified against Helius mainnet RPC on 2026-10-12 (epoch 1055) unless noted.

| Item | Account | Is a tx? | Source | History depth |
|---|---|---|---|---|
| Inflation commission | vote | no (epoch reward) | `getInflationReward([vote], {epoch})`, 1 credit | back to ~epoch 150 (2021); `null` before |
| Block (leader fee) rewards | identity | no (block reward, `rewardType: "Fee"`) | `getBlock(slot, {rewards:true, transactionDetails:"none"})` per leader slot; each reward carries the identity's `postBalance` | leader schedule (`getLeaderSchedule` / `getSlotLeaders`) only for current + previous epoch — older returns `null` / "leader schedule … unavailable" |
| Jito MEV commission | vote | **yes** — tip-distribution `claim` tx, usually submitted by a third-party bot | per-epoch `TipDistributionAccount` PDA (vote, epoch) | whole Jito era |
| Vote fees | identity (fee payer of vote txs) | yes, ~430k/epoch | aggregate only; never stored per tx | — |
| Withdrawals from vote / identity transfers | vote / identity | yes, rare | see drill-down below | — |
| Per-epoch aggregates for all validators | — | — | Trillium `GET https://api.trillium.so/validator_rewards/{epoch}` (~685 validators, 8–14 MB/epoch); per-validator endpoint returns only the last 10 epochs | from epoch 552 (404 for ≤ 551) |

No Helius history API can exclude vote transactions: `getTransactionsForAddress`
(GTFA) filters are `status / tokenAccounts / slot / blockTime / signature /
tokenTransfer` only; Enhanced `/v0/addresses/{a}/transactions` has no vote
filter; `getSignaturesForAddress` has no filters. `vote: false` exists only for
LaserStream / websocket subscriptions (future txs).

Sample (validator `6xWLi1…`, ~1.18 M SOL stake, epoch 1050, Trillium):
block rewards after burn 28.16 SOL, vote cost 2.15 SOL, MEV to validator
12.28 SOL, validator inflation 10.33 SOL; 1172 leader slots.

## Data model

### `validators` (new)

`id uuid pk`, `user_id → users (cascade)`, `vote_address text`,
`identity_address text`, `label text`, `color text`, `created_at`.
Unique `(user_id, vote_address)`.

### `wallets` (altered)

- `kind text not null default 'wallet'` — `'wallet' | 'validator_vote' | 'validator_identity'`.
- `validator_id uuid null → validators (cascade)`.
- Check: `kind = 'wallet'` ⇔ `validator_id is null`.
- Both validator rows inherit the validator's `label` / `color`. Existing wallets are untouched (default `kind = 'wallet'`).

### `validator_epochs` (new) — per-validator processing state

PK `(validator_id, epoch)`; `inflation_lamports`, `mev_lamports`,
`block_reward_lamports`, `vote_cost_lamports`, `residual_lamports` (bigint,
nullable), `source text` (`'rpc' | 'trillium' | 'mixed'`), `status text`,
`processed_at`. Statuses:

- `done` — complete.
- `partial` — terminal: epoch predates Trillium coverage, only inflation + MEV exist and never will more.
- `retry` — Trillium temporarily unavailable; inflation + MEV written, re-fetched on the next sync.
- `error` — RPC failure; nothing written for the epoch.

Purpose: idempotent re-processing, upgrading a Trillium-sourced epoch to RPC
data, and showing provenance in the UI.

### `validator_epoch_stats` (new) — shared Trillium cache

PK `(vote_address, epoch)`; `identity_address`, `block_reward_lamports`,
`vote_cost_lamports`, `mev_to_validator_lamports`, `inflation_lamports`,
`fetched_at`. Shared across all users (public chain data, like `price_history`).
Filled lazily: when an epoch is missing, download that epoch's file once and
upsert **every** validator's row (~685 rows). Full history ≈ 340k rows.
A one-shot ops script pre-warms it on prod so the first validator added does not
wait for ~500 downloads. SOL→lamports conversion: `round(sol × 1e9)`.

### Synthetic rows in `transfers`

One row per non-zero epoch amount:

| `type` | Wallet | Direction |
|---|---|---|
| `VALIDATOR_INFLATION` | vote | in |
| `MEV_COMMISSION` | vote | in (only when no real claim tx was found — see MEV) |
| `BLOCK_REWARD` | identity | in |
| `VOTE_FEES` | identity | out |
| `VALIDATOR_UNRECONCILED` | identity | in or out (residual that could not be explained) |

- `signature = 'epoch:<N>:<type>:<walletAddress>'` (see amendment 14).
- `block_time` = first block time of epoch N+1 (when rewards are credited); for inflation, the block time of `effectiveSlot`.
- `mint` = SOL (normalized SOL mint), `decimals = 9`, `from_address`/`to_address` counterparty = `''` (renders `—`; UI replaces with an "Epoch N" chip).
- `price_usd` via existing `prefetchPrices` at `block_time`.
- `source = 'validator_epoch'`.

Real transactions (vote withdrawals, identity transfers, MEV claims) are stored
as ordinary rows (`source = 'helius'`) through the existing normalize + insert
path.

### Tax export

`VALIDATOR_INFLATION`, `BLOCK_REWARD`, `MEV_COMMISSION` → `INCOME_TYPES`
(`staking_reward` tag). `VOTE_FEES` → `FEE_TYPES`. `VALIDATOR_UNRECONCILED` →
skipped with a `validator_unreconciled` caveat (amendment 15).

## Epoch sync (`modules/validators/validator-sync.ts`)

### Trigger

Same `sync-queue` (p-queue, concurrency 1 per user) and same Sync button.
`syncWallet` looks up a handler for `wallet.kind` in the core wallet-kind
registry (see Modularity); the validator module registers `validatorSync(userId,
validatorId)` for both `validator_*` kinds, which handles both rows at once.

A **process-level timer, started only by the module,** enqueues `validatorSync` for every validator once per
epoch (check every ~6 h; enqueue when a new epoch has closed since the last
`done` epoch). Validators whose owner is not entitled are skipped (frozen). Reason: RPC-exact block rewards are only available for the
previous epoch; a missed epoch degrades to Trillium.

### Loop

Cursor = highest `epoch` with a terminal status (`done` or `partial`) such that
every earlier epoch is also terminal. Process closed epochs `cursor+1 … E−1`
(E = current epoch), oldest first; `retry` / `error` epochs are re-processed on
every sync until terminal.

1. **Start epoch** (first sync only): first epoch where `getInflationReward`
   returns a record for the vote account — binary search over `[150, E−1]`
   (~10 calls).
2. **Inflation**: `getInflationReward([vote], {epoch})` — RPC is the primary
   source for the whole history.
3. **Block rewards + vote cost**
   - Epoch `E−1`: `getLeaderSchedule` → `getBlock` per leader slot → sum `Fee`
     rewards for the identity and collect `(slot, postBalance)` anchors
     (~1.0–1.3k credits). Vote cost from the residual (below). `source='rpc'`.
   - Older epochs: from `validator_epoch_stats`. `source='trillium'`.
   - Epochs older than Trillium coverage: terminal `status='partial'` (inflation + MEV only).
4. **MEV**: derive `TipDistributionAccount` = PDA(`["TIP_DISTRIBUTION_ACCOUNT",
   vote, epoch_u64_le]`) and the validator's `ClaimStatus` = PDA(`["CLAIM_STATUS",
   vote, tda]`) under program `4R3gSG8BpU4t19KYj8CfnbtRpnT8gtk4dvTHxVRwc2r7` →
   `getSignaturesForAddress(claimStatus)` (exactly the validator's claim; the
   TDA itself carries every delegator's claim) → `POST /v0/transactions` →
   real claim row via normalize. If no claim found and Trillium reports
   `mev_to_validator > 0`, write a synthetic `MEV_COMMISSION` row. Never both.
5. **Identity drill-down** (next section).
6. **Write** in one DB transaction: upsert `validator_epochs`; delete this
   epoch's synthetic rows for both wallets; insert new synthetic rows; insert
   real rows `ON CONFLICT DO NOTHING`. Re-running an epoch is idempotent.

### Cost

Full backfill from 2021: ~900 credits (inflation) + a few thousand (MEV PDAs)
+ ~20 credits/epoch for identity balance anchors on Trillium-era epochs.
Each new epoch: ~1.5k credits. Negligible against the 100M/month plan.

## Identity drill-down (residual reconciliation)

**Step 0 — cross-reference (free).** Transfers between the identity and the
operator's own wallets usually already exist in another tracked wallet's
ledger with counterparty = identity (or vote). Collect those signatures from
our DB, parse them via `POST /v0/transactions` from the identity's perspective,
store as real rows.

**Step 1 — epoch boundary balances.** GTFA `transactionDetails: "full"`,
`limit: 1`, `sortOrder: "asc"`, `filters.slot.gte = epochStart` → first tx of
the identity in the epoch → its `preBalances` entry = balance at epoch start.
Two calls per epoch (start of N, start of N+1), 20 credits.

**Step 2 — residual.**
`residual = Δbalance − block_rewards + vote_cost − Σ found transfers`.
`|residual| ≤ 0.01 SOL` → reconciled.

**Step 3a — RPC epoch (E−1).** Leader-slot anchors (~1250/epoch) give exact
balances inside the epoch. Between consecutive anchors the balance may only
drop by vote fees: ≤ `slots × 5000` lamports (~0.002 SOL per interval). An
interval with a jump beyond that bound is scanned in full (~350 txs, ~40
credits); vote txs (sole instruction = Vote program) are discarded, real
transfers are normalized and stored. Sensitivity ≈ 0.002 SOL.
Vote cost = balance decrease across anchors minus found transfers.

**Step 3b — Trillium epochs.** No in-epoch anchors and block rewards land
unevenly, so cheap search is unreliable below a few SOL. Any uncovered residual
becomes one `VALIDATOR_UNRECONCILED` row for the epoch, so balance
reconstruction stays exact; the row is flagged in the UI with a **Find
transactions** action that runs a full-mode scan of that single epoch
(~43k credits, shown up-front, explicit confirmation). Found transfers replace
the unreconciled row.

**Sanity bound on vote cost**: if a computed/Trillium vote cost exceeds
`slots_in_epoch × 5000` lamports, the excess goes to the residual, not to
`VOTE_FEES`.

## Import guard & API

- `wallet-import-guard.checkWalletEligibility` no longer rejects validators.
  For a vote/identity address it returns `{ ok: false, reason: 'validator',
  validator: { vote, identity, name? } }`. The route answers
  `422 wallet_is_validator` with that pair **when the user is entitled**, and
  `422 validator_requires_plan` otherwise (module off or no entitlement) —
  the core keeps blocking validators as a plain wallet either way.
- `POST /api/wallets` accepts `asValidator: true` → creates `validators` + two
  `wallets` rows (+ `sync_status` for each) in one transaction and enqueues
  `validatorSync`.
- The high-frequency (density) rule is skipped for validator addresses.
- If the vote or identity address already exists for this user as a plain
  wallet, `asValidator` creation fails with `409 wallet_exists` naming that
  wallet; the user deletes it first (v1 does no in-place conversion).
- `DELETE` of either validator wallet deletes the validator (cascade both rows).
- `GET /api/validators/:id/epochs` — per-epoch status/provenance for the UI.
- `POST /api/validators/:id/epochs/:epoch/scan` — the "Find transactions" full scan (budget-guarded).
- `/api/validators/*` is mounted by the module; entitlement-gated except `GET`
  of already-collected data (frozen validators stay readable).
- `POST /api/wallets` with `asValidator` is handled by a module hook; without
  the module it returns `422 validator_requires_plan`.

## UI

- **Add wallet**: on `wallet_is_validator` show a confirm: "This is validator
  ‹name›: vote …, identity …. Add as a validator?" → resubmit with `asValidator`.
- **WalletsTab**: one row "‹Validator›" with a `VALIDATOR` badge, both
  addresses labeled vote / identity, epoch progress ("epochs 560–1054, 12
  partial").
- **Wallet selects** (`WalletMultiSelect`, filters, dashboard): the validator is
  one entry mapping to both `wallet_id`s. Holdings / chart sum both on-chain
  anchors.
- **Ledger**: new types in `frontend/src/lib/transfer-types.ts` +
  `transfer-type-descriptions.ts`; "Epoch N" chip in the counterparty cell for
  synthetic rows; `VALIDATOR_UNRECONCILED` warning tint + "Find transactions" in
  `TransferActionsMenu`.
- **Attribution**: Trillium-sourced rows get a tooltip "Data: Trillium (CC BY
  4.0)" and the validator section footer carries the attribution. This is a
  deliberate exception to the Activity Log vendor-neutral rule: the license
  requires attribution. The client-facing Activity Log itself stays neutral
  ("external validator statistics source").

## Modularity & entitlements

### Module boundary

All validator code lives in `backend/src/modules/validators/` (routes,
`validator-sync`, Trillium + Jito + epoch-RPC adapters, epoch timer) and is
wired by a single `registerValidatorModule(app, coreHooks)` call from
`app.ts` / process startup. **Core never imports the module.** Core exposes
three narrow extension points:

1. **Wallet-kind sync registry** — `registerWalletKindHandler(kind, handler)`.
   `syncWallet` dispatches non-`wallet` kinds through it. No handler (module
   off) → the wallet is skipped with `sync_status.status = 'synced'` and
   `error_message = 'module disabled'`; nothing throws, other wallets sync
   normally.
2. **Import-guard hook** — `registerValidatorImportHook(fn)` for
   `asValidator` creation and the entitled/not-entitled 422 split.
3. **Startup hook** — the module starts its own epoch timer.

Frontend: module UI (validator confirm dialog, WalletsTab validator row,
epochs view, "Find transactions") lives in `frontend/src/modules/validators/`,
loaded via dynamic `import()` and rendered only when
`auth.user.features` includes `'validators'`. Wallet selects treat a validator
as one entry using `wallets.validator_id` — a plain data field, so grouping
works even when the module is off (frozen data stays coherent).

### Entitlements (new, generic)

- Table `user_entitlements`: `user_id → users (cascade)`, `feature text`,
  `source text` (`'admin' | 'billing'`), `granted_at`, `expires_at null`.
  PK `(user_id, feature)`. Generic on purpose — future paid modules reuse it.
- `hasEntitlement(userId, feature)` in core (`services/entitlements.ts`):
  row exists and (`expires_at` is null or in the future).
- Granted today by an **admin toggle** in the existing `/admin` users view
  (`routes/admin.ts`); future billing writes the same table with
  `source = 'billing'`.
- `/api/auth/me` returns `features: string[]` (active entitlements ∩
  globally enabled modules).
- Global kill switch `VALIDATORS_ENABLED` (default `true`, code reads
  `!== 'false'`, same pattern as `KAMINO_ENABLED`). `false` → module not
  registered at all; `features` never contains `'validators'`.

### Lapse = freeze

When the entitlement is missing/expired or the module is off:

- Existing validator wallets and all their `transfers` rows stay visible in
  the ledger, dashboard, snapshots and tax exports — **no core query changes**.
- Sync (manual, timer, Force resync) is a no-op for them; "Add validator" and
  "Find transactions" are unavailable (`422 validator_requires_plan`).
- Deleting a frozen validator still works (core cascade).
- Re-entitlement resumes from the epoch cursor; missed epochs older than
  `E−1` are filled from Trillium (`source='trillium'`).

### Data that core already owns

Migrations for module tables always run (harmless when unused). New transfer
types' labels (`transfer-types.ts`) and tax mapping (`INCOME_TYPES` /
`FEE_TYPES`) are static data in core — unused unless the module produced rows.
**Backup** (`services/backup.ts`) exports/imports `validators`,
`validator_epochs` and the `kind` / `validator_id` wallet fields; importing
validator data without entitlement restores it frozen.

## Errors

- **Trillium unavailable** (network / 5xx) → epoch `retry` (inflation + MEV
  written), re-fetched on the next sync. **Epoch 404 below coverage start** →
  terminal `partial`.
- **RPC error** → epoch `error`, cursor does not advance past it; existing
  Helius retry/backoff applies.
- **Helius budget** → `assertHeliusBudget` before every validator sync; the
  full-scan endpoint estimates credits and requires confirmation.
- **Missing price** → existing price backfill path.
- **Activity Log** → new events `validator_epoch_partial`,
  `validator_epoch_unreconciled`, `validator_sync_done`.

## Testing

- **Module isolation**: the full existing backend + frontend suites run with
  `VALIDATORS_ENABLED=false` and must pass unchanged; a validator wallet
  present in the DB with the module off syncs as a no-op without error.
- **Entitlements**: `hasEntitlement` expiry; `/me` `features`; 422 split
  (`wallet_is_validator` vs `validator_requires_plan`); frozen validator stays
  readable and deletable; re-entitlement resumes from cursor; backup
  round-trip of a validator.
- **Unit**: residual formula; anchor-interval jump detection; epoch → block
  time; synthetic row builder; Trillium record parser (fixture with 3 records);
  start-epoch binary search; vote-cost sanity bound.
- **Integration (pglite, mocked RPC + Trillium)**: idempotent epoch re-run;
  Trillium → RPC upgrade of an epoch; MEV never double-counted (real claim vs
  synthetic); validator delete cascades; validator wallets never enter the
  normal root/ATA sync.
- **Live** (opt-in, existing `live.test.ts` pattern): a real validator —
  inflation for a known epoch, Trillium parse, PDA derivation.

## Plan-time amendments (2026-10-12)

Found while reading the code for the implementation plan; they refine, not
change, the decisions above.

1. **Wallet-kind handler has `sync` and `reset`.** `POST /api/wallets/:id/resync`
   and `/full-resync` wipe transfers and re-enqueue; for a validator wallet the
   handler's `reset` also clears `validator_epochs` (else the epoch cursor would
   skip everything). Module off → reset answers `422 validator_requires_plan`.
2. **wallet-drift only for `kind = 'wallet'`.** Validator wallets have no
   collected vote/identity creation history, so drift would cry wolf.
3. **Modules are passed into `createApp({ modules })`.** `index.ts` passes the
   validator module; tests call `createApp()` and get the module-off core by
   default (this is the isolation guarantee). Core never imports the module.
4. **Frontend refreshes `GET /api/auth/me` on app load** (today the user only
   comes from the login response cached in localStorage), so `features`
   reflects admin toggles without re-login.
5. **PDA derivation uses `@solana/addresses` (2.3.0)** added as a direct backend
   dependency (`getProgramDerivedAddress`). Per docs/context.md, regenerate
   `backend/package-lock.json` with `--package-lock-only`.
6. **Leader slots for epoch E−1** come from `getSlotLeaders(start, 5000)` over
   the epoch range (~87 calls), verified to serve the previous epoch;
   `getLeaderSchedule` only serves the current one.
7. **Synthetic rows are diff-upserted, not delete+insert.** Same
   `(wallet_id, signature)` → update amount/direction/price in place, so a
   user's category or note on an epoch row survives an epoch re-run (e.g.
   Trillium → RPC upgrade). Rows no longer desired are deleted.
8. **Vote account is reconciled too, for free.** `getInflationReward(epoch k−1)`
   returns `postBalance` = vote balance right after the reward at the start of
   epoch k. Over epoch k: `ΔB = reward(k) + claims landed in k − withdrawals in k`.
   Withdrawals found by cross-reference (step 0) are stored as real rows; an
   unexplained remainder > 0.01 SOL becomes a `VALIDATOR_UNRECONCILED` row on
   the vote wallet (same "Find transactions" action).
9. **Synthetic signatures in the UI** (`epoch:*`): no Solscan tx link, no
   Explain button.
10. **Identity before Trillium coverage (epoch < 552)**: nothing is written for
    the identity (no block-reward data to reconcile against); the dashboard's
    on-chain anchor keeps the balance line correct.
11. **MEV has no synthetic fallback.** A claim not found via the `ClaimStatus`
    PDA means no lamports arrived, so booking Trillium's `mev_to_validator` as
    income would break the balance. The found claim tx is ingested as a real
    row with `type = 'MEV_COMMISSION'` (forced type); Trillium's value is kept
    only in `validator_epochs.mev_lamports` for display. A received claim we
    failed to identify still surfaces through vote reconciliation (#8).
    `MEV_COMMISSION` is therefore never a synthetic row.
12. **Backup carries `validators` + wallet `kind`/`validator_id` only, not
    `validator_epochs`.** Backups are settings-only (transfers are rebuilt by
    sync after restore), so restoring epochs would leave the cursor claiming
    "done" with no rows. Restore remaps validator ids like wallet ids.
13. **Every synthetic row carries `slot`** (vote inflation: `effectiveSlot`;
    identity block rewards / vote fees / unreconciled: last slot of the epoch;
    vote unreconciled: first slot of the next epoch). Reconciliation of a
    window is then uniform: `residual = ΔB − Σ net(rows of that wallet with
    slot in window)`. Windows: identity `[start(k), start(k+1))`; vote
    `(start(k), start(k+1)]` (so reward(k), credited at `start(k+1)`, falls in
    window k).
14. **Synthetic signature carries the wallet address:** `epoch:<N>:<TYPE>:<address>`.
    The tax export nets rows by signature across all wallets (self-transfers
    cancel), so `epoch:<N>:<TYPE>` alone would merge two validators' rows and
    cancel opposite-sign unreconciled rows of vote and identity.
15. **`VALIDATOR_UNRECONCILED` never becomes a tax event.** The export skips it
    and emits a `validator_unreconciled` caveat (an untagged SOL out-leg would
    otherwise be treated as a disposal).
16. **`VOTE_FEES` is a disposal at FMV, not gas** (decided 2026-10-19). It moves
    from `FEE_TYPES` to `EXPENSE_TYPES`: still tagged `fee` (Koinly `cost`), but
    netted as an economic out-leg so FIFO / Section 104 relieve the SOL lots and
    realise `FMV − basis`. Under the gas rule the fee attached to no disposal and
    vanished, overstating identity SOL lots by ~2 SOL per epoch.
17. **Stats-sourced vote fees absorb residuals within ±5%** (decided 2026-10-19).
    When the fee comes from SVT/Trillium, `settleVoteCost` folds an identity
    residual up to 5% of the fee (floor: the 0.01 SOL absolute tolerance) into
    `VOTE_FEES`; the RPC epoch keeps the absolute tolerance only. Reference
    validator: 165 such epochs, net +2.5 SOL over 412 SOL of fees.
18. **Probe search on stats epochs** (decided 2026-10-20). See
    `2026-10-20-identity-residual-probe-search-design.md`. A stats-sourced
    epoch whose identity residual exceeds the fold tolerance runs a binary
    search over GTFA balance anchors and scans only leaf windows (≤ 256 slots,
    2 000-credit cap per epoch). Supersedes the "cheap search is unreliable
    below a few SOL" remark in Step 3b: it is unreliable below the epoch's
    block rewards and runs automatically above that; Find transactions stays
    the fallback.
19. **Alpenglow admission ticket** (decided 2026-10-24). From epoch 1064 there
    are no vote transactions: identity vote fees fall to ~0 and the vote account
    pays a flat Validator Admission Ticket (0.8 SOL) at every epoch boundary.
    Window k books a synthetic `VALIDATOR_ADMISSION_TICKET` out-row on the vote
    wallet for epoch k+1 (`k + 1 >= ALPENGLOW_EPOCH`), dated at `effectiveSlot`
    like inflation, and the vote residual is taken net of it. The amount is the
    constant `ADMISSION_TICKET_LAMPORTS`, not read from chain. Tax: same as
    `VOTE_FEES` (amendment 16) — an operating expense, disposal at FMV. Not a
    tax despite the "VAT" nickname; never label it as one. Identity side: a
    missing stats vote cost on an epoch ≥ 1064 is zero (no previous-epoch
    repeat), and a tolerance-size positive residual that zero fees cannot
    absorb folds into `BLOCK_REWARD` (`settleVoteCost.blockRewardFold`).
20. **Vote and identity are two wallet entries in the UI** (decided 2026-10-28).
    The one-address import stays (the hook resolves the pair), but the
    frontend no longer folds the pair into one "VALIDATOR" entry: Settings,
    the ledger wallet filter and the dashboard wallet picker list each wallet
    on its own with a `vote` / `ident` role chip, and each has its own label
    and colour; the filter and the picker keep a virtual `vote + ident` entry
    (`validator:<id>`) ahead of each pair for the whole validator. Sync and
    delete remain bundle-wide on the backend.

## Verified on mainnet (2026-10-12)

- Jito program `4R3gSG8BpU4t19KYj8CfnbtRpnT8gtk4dvTHxVRwc2r7` (executable).
  `TipDistributionAccount` seeds `["TIP_DISTRIBUTION_ACCOUNT", vote, epoch_u64_le]`
  resolve to a 168-byte account owned by it. The TDA has many signatures
  (all delegator claims); `ClaimStatus` seeds `["CLAIM_STATUS", vote, tda]`
  have exactly 1 — the validator's claim. Vote-account delta of that claim
  (epoch 1050: 12.278436540 SOL) equals Trillium `mev_to_validator` (12.27808).
- GTFA `transactionDetails: "full"` returns `{ data, paginationToken }`;
  `data[i].meta.preBalances` is index-aligned with
  `transaction.message.accountKeys`. The first identity tx of an epoch is a
  vote (identity = fee payer, index 0, fee 5000, single Vote-program ix).
- `getLeaderSchedule(null, { identity })` works for the current epoch; past
  epochs return `null`; `getSlotLeaders` serves current + previous epoch only.
- `getInflationReward` for epoch 1054 (8.460246 SOL) equals Trillium
  `validator_inflation_reward` (8.46025).
- Trillium `validator_rewards/{epoch}` first available epoch = **552**
  (551 → 404). Per-validator `validator_rewards/{identity|vote}` = last 10 epochs.
- Credit cost of `getLeaderSchedule` not published; budgeted as 1 credit.

## Out of scope (v1)

- Separate authorized-voter key paying vote fees instead of the identity.
- SIMD-0123 block-revenue collector account (gate not active as of 2026-09).
- Alpenglow (votes off-ledger; not activated) — the design does not assume
  vote txs exist or vanish.
- Realtime via LaserStream/webhooks.
- Stake accounts delegated to the validator.
