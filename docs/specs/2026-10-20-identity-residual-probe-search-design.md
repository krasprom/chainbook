# Identity residual probe search — design

Date: 2026-10-20. Status: draft for approval. Amends
`2026-10-12-validator-accounts-design.md` (amendment 18; supersedes the "cheap
search is unreliable" remark in *Step 3b*).

## Intent

A validator's identity account pays vote fees every slot and collects block
rewards on its leader slots. The module reconciles its balance per epoch:

```
ΔB = blockRewards − voteFees + transfers + unreconciled
```

For every epoch except the last closed one the leader schedule is gone from
RPC, so block rewards and vote fees come from SVT/Trillium stats and the
module cannot see *where inside the epoch* the balance moved. Whatever the
stats do not explain lands in one `VALIDATOR_UNRECONCILED` row.

On the reference validator (dev DB, 2026-10-19, after amendment 17) that is
**302 epochs and 909 SOL** of real transfers the ledger shows without a
signature or counterparty:

| residual        | epochs | SOL |
| --------------- | -----: | --: |
| 0.01 – 0.5 SOL  |     44 |   8 |
| 0.5 – 1 SOL     |     57 |  40 |
| 1 – 2 SOL       |    100 | 136 |
| 2 – 5 SOL       |     50 | 151 |
| 5 – 20 SOL      |     45 | 400 |
| > 20 SOL        |      6 | 174 |

The only tool today is **Find transactions**: a full GTFA scan of the epoch
(~432k vote txs, 43 200 credits), one epoch at a time, explicit confirmation.
All 302 epochs that way would cost ~13M credits.

This design adds an automatic, cheap search that locates the transfers behind
a large residual with ~200–600 credits per epoch and leaves the full scan as
the fallback for what it cannot find.

## Decision (Leonid, 2026-10-20)

Binary search over the identity balance using GTFA anchors (option 1 of the
three discussed). Not chosen: Dune `solana.rewards` as a historical
leader-slot source (external dependency, full-table scans), and an SVT
endpoint exposing leader slots (new work on the SVT side).

## Goals

- Turn the bulk of `VALIDATOR_UNRECONCILED` SOL on stats-sourced epochs into
  real transfer rows with signatures, automatically, during the normal
  validator sync.
- Bounded, predictable Helius spend per epoch; never worse than a few percent
  of a full scan.
- No new external services. Only RPC methods the module already uses.

## Non-goals

- Catching every transfer. Transfers smaller than the epoch's block rewards
  (≈1–2 SOL on the reference validator) and same-window transfers of opposite
  sign that cancel stay in `VALIDATOR_UNRECONCILED`. Find transactions (full
  scan) stays as is for those.
- The last closed epoch (`source = 'rpc'`). It already has exact leader-slot
  anchors (`leaderAnchors` + `findJumpIntervals`) and does not need this.
- The vote account. Its residuals are already covered by withdraw-authority
  discovery and cross-reference.
- Re-processing epochs that were settled before this ships (see *Rollout*).

## Anti-goals

- Burning credits on an epoch that cannot be resolved: a hard per-epoch cap,
  and the search never runs twice on the same residual in one sync.
- Folding a found-but-unexplained delta into vote fees. Whatever the leaf
  scans ingest changes the residual only through the rows they wrote.
- Any change to the tolerance/fold rules of amendment 17.

## How it works

### Where it runs

Inside `identityEpoch` (`identity-reconcile.ts`), stats branch only
(`voteCost != null`), after the current residual is computed and **before**
`settleVoteCost`:

```
residual = ΔB − blockRewards + voteCost − realNet
if |residual| > tolerance(statsSourced):     # same tolerance settleVoteCost applies
    probeSearch(...)                          # may ingest rows
    realNet = windowNet(...)                  # re-read
    residual = recompute
settleVoteCost(...)                           # unchanged
```

`tolerance` is the value `settleVoteCost` already derives: `max(5 % of the
stats fee, 0.01 SOL)`. Extract it into a shared helper so the two cannot
drift.

The RPC branch (`isLastClosed`) is untouched.

### Anchors

An anchor is a (slot, balance) pair: the identity's balance at the end of
`slot`. `rpc.getFirstTxAtOrAfter(identity, s)` returns the first tx at or
after `s` with the identity's `preBalance`; that gives the anchor
`(tx.slot − 1, preBalance)`. 10 credits.

The epoch's two existing boundary calls already supply the outer anchors:
`(first.slot − 1, first.preBalance)` and `(last.slot − 1, last.preBalance)`.

### Corridor

Between two anchors `a < b`, apart from transfers the balance may only

- drop by vote fees: at most `5 000 lamports × (b.slot − a.slot)`, and
- rise by block rewards: at most the epoch's total block rewards
  (`stats.blockRewardLamports`), since their distribution inside the epoch is
  unknown.

Transfers the ledger already holds for the window (cross-reference,
withdraw-authority discovery, an earlier search or Find transactions) are
subtracted first: `known = windowNet(identity, a.slot + 1, b.slot)` — the
same helper the residual uses, non-synthetic SOL rows by slot. The window is
**clean** when

```
−(5000 × slots) − SLACK  ≤  (b.balance − a.balance) − known  ≤  blockRewards + SLACK
```

with `SLACK = ANCHOR_SLACK_LAMPORTS` (0.0001 SOL, already defined). Anything
outside is a **jump**: an *unknown* transfer in (above) or out (below) lies
inside. Subtracting `known` is what makes the search converge: a reopened
epoch does not pay again to re-locate rows it already has, and the budget
goes to the transfer that caused the residual.

### Search

```
search(window [a, b]):
    if window is clean: return
    if b.slot − a.slot ≤ LEAF_SLOTS:
        if budget < LEAF_COST: stop
        scan(a.slot + 1, b.slot); return                 # the only place a scan happens
    if budget < PROBE_COST: stop
    mid = midpoint(a.slot, b.slot)
    m = anchor at or after mid                           # one probe, 10 credits
    if m is null or m.slot ≥ b.slot:
        # No tx touching the identity in [mid, b.slot]: GTFA lists every tx that
        # mentions the address, recipient included, so the balance there moved by
        # block rewards only. Anchor the midpoint on b's balance; [m, b] is clean.
        m = (mid − 1, b.balance)
    search([a, m]); search([m, b])
```

- **Only leaves are scanned.** A window wider than `LEAF_SLOTS` is never
  handed to `rescanWindow`, whatever the budget state. The root of an epoch
  is 432 pages; the design exists to avoid exactly that.
- `scan(from, to)` is the existing `rescanWindow`: GTFA page(s) over the slot
  range, vote txs dropped, every non-vote tx ingested into both bundle wallets
  (`ingestForBundle`), which also reopens any other epoch a row lands in.
- `LEAF_SLOTS = 256`: a leaf holds ≤ ~256 vote txs plus the transfers, one
  GTFA page (100 credits). `SCAN_MAX_PAGES` still guards a pathological burst.
- Depth from a full epoch to a leaf is ⌈log₂(432 000 / 256)⌉ = 11 probes,
  so one transfer costs ≈ 110 + 100 credits; `k` transfers ≈ `k × 210`.
- Both halves are searched when both are jumps (several transfers per epoch).
- `stop` ends the whole search for this epoch, not just the branch.

### Budget

`PROBE_BUDGET_CREDITS = 2 000` per epoch per `identityEpoch` invocation.
The search debits `PROBE_COST = 10` per anchor probe and `LEAF_COST = 100`
per leaf scan (one page assumed; a leaf that needs more pages is rare and is
bounded by `SCAN_MAX_PAGES`) and checks the balance *before* each spend. The
Enhanced-API batches `rescanWindow` issues to ingest found signatures scale
with transfers found and are not debited. When the budget runs out the search
stops; rows already ingested stay and the remaining residual settles as
today. Every call still passes through `assertHeliusBudget` (global daily
cap).

Credits are not persisted across syncs.

### What changes for the user

- Stats-sourced epochs with a large residual get real rows (with signature,
  counterparty, Helius type) instead of, or in addition to, a smaller
  `VALIDATOR_UNRECONCILED` row. Rows are ordinary transfers: notes,
  categories, tax export all apply.
- Find transactions is unchanged: same button, same 43 200-credit estimate,
  same confirmation. It is now the fallback for the blind zone.
- No new UI, no new client-log event, no new API.

### Sensitivity (documented limitation)

A window hides a transfer `X` when the corridor absorbs it:

- transfer **in**: `X ≤ blockRewards(epoch) + SLACK`
- transfer **out**: `X ≤ blockRewardsInWindow + (5000 × slots − actualVoteFeesInWindow) + SLACK`

Top-level that is ≈ the epoch's block rewards either way (1.75 SOL average
on the reference validator). On the dev data 180 of the 302 epochs carry a
residual above their block rewards and hold the bulk of the SOL; the rest may
or may not resolve. Opposite-sign transfers inside one window can cancel and
stay hidden. Nothing found is ever wrong: leaf scans ingest real signatures.

## Rollout

- Lives on branch `v2` with the rest of the module. No migration.
- Epochs already `done` keep their rows; the search runs only when an epoch
  is (re)processed. To apply it to the dev reference validator, mark its
  large-residual epochs for retry and sync once:

  ```sql
  update validator_epochs
     set status = 'retry'
   where source in ('svt', 'trillium')
     and status = 'done'
     and abs(identity_residual_lamports) > greatest(10000000, abs(coalesce(vote_cost_lamports, 0)) * 5 / 100);
  ```

  Goes into `docs/deployment.md` "Ops one-shots". Nothing on prod has v2
  data yet, so no code path for retroactive re-settlement.
- `docs/business-logic.md` § Validator accounts gets a paragraph on the
  search and its blind zone; the old spec gets amendment 18 pointing here.

## Testing

- Pure unit tests for the corridor check and the recursive search with
  injected `anchorAt` / `knownNet` / `scan` functions and a synthetic balance
  series: single transfer in, single out, two transfers in different halves,
  transfer below the corridor (undetected, zero probes beyond the root), a
  transfer already in the ledger (clean, zero probes), no tx in the second
  half (synthetic anchor, first half searched, no wide scan), budget
  exhaustion stops before a probe and before a leaf scan, a window wider than
  `LEAF_SLOTS` is never scanned.
- `identityEpoch` test: stats epoch with a large residual runs the search,
  ingests the found tx, residual shrinks, `settleVoteCost` sees the new
  value; RPC epoch never calls the search.
- Credit accounting test: a run with `k` transfers issues ≤ `k × (11 + 1)`
  RPC calls.
- Existing `validator-reconcile` / `validator-sync` suites must stay green
  unchanged.

## Left to the builder

- Exact module/file placement (a new `probe-search.ts` next to
  `identity-reconcile.ts` is the natural spot) and the shape of the injected
  deps for testing.
- Whether the midpoint probe rounds up or down; whether to probe once more
  when the anchor lands exactly on the midpoint of a tiny window.
- Ordering of the two recursive halves (ascending slot is fine).
- The exact `console` logging for probe counts (operator-side only).

## Calls I made (not discussed with Leonid)

- Automatic during sync rather than behind the Find transactions button:
  at ~200–600 credits per epoch the confirmation ritual is not worth it.
- `LEAF_SLOTS = 256`, `PROBE_BUDGET_CREDITS = 2 000`.
- Upper corridor bound = the whole epoch's block rewards (conservative) rather
  than a pro-rata estimate; a false "clean" is worse than an extra probe.
- The corridor subtracts rows the ledger already holds for the window
  (builder check, 2026-10-20): otherwise every reopened epoch would pay to
  re-find known transfers and could spend the budget before reaching the
  unknown one.
- Budget exhaustion and "no tx in the second half" never fall back to a wide
  scan (builder check, 2026-10-20): the first stops the search, the second
  synthesizes the midpoint anchor from the right-hand balance.
- No retroactive re-settlement code; one-shot SQL for dev.
