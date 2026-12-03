# UK Section 104 capital-gains export — design

**Date:** 2026-06-16
**Status:** approved (brainstorm), pending implementation plan
**Scope:** UK SA108 gains report backed by a Section 104 pooling cost-basis matcher. CH Steuerwert is explicitly **out of scope** — it is a different pipeline (year-end wealth valuation over `snapshot.ts`, not a gains report) and gets its own spec.

## Goal

Turn the `uk-sa108` jurisdiction from a 501 stub into a live capital-gains export. Unlike US (Form 8949) and DE (Anlage SO) — which both run the existing FIFO lot matcher — the UK uses HMRC's **Section 104 pooling** rules, a fundamentally different cost-basis model. This requires a new matcher engine alongside FIFO, not just a new CSV format.

## Background — why UK ≠ "another CSV format"

The two disabled stubs declare different `matcher` values on purpose:

- `uk-sa108` → `matcher: 'section104'`
- `ch-valuation` → `matcher: 'none'`

The route (`routes/reports.ts`) currently rejects anything but `enabled && matcher === 'fifo'` with 501. The `GainsFormatter` contract (`formats/koinly.ts`) already anticipates `matcher: 'fifo' | 'section104' | 'none'` and `scope: 'per-wallet' | 'per-person'` — the extension point exists; it has never been exercised.

HMRC computes crypto capital gains using three matching rules applied **in strict order** to every disposal:

1. **Same-day rule** — match the disposal against acquisitions of the same asset on the same calendar day (UTC). Applies to acquisitions both before *and* after the disposal moment within that day (HMRC matches by calendar day, not by time-of-day).
2. **30-day rule ("bed & breakfasting")** — match the remaining disposal quantity against acquisitions in the window `(disposalDate, disposalDate + 30 days]`, oldest-first (anti-avoidance).
3. **Section 104 pool** — match whatever remains against the pooled average: a single running `{ units, costUsd }` per asset; basis = `pool.costUsd × (matchedUnits / pool.units)`.

Full HMRC correctness requires all three (decided in brainstorm).

## Decisions (from brainstorm)

| Decision | Choice | Rationale |
|---|---|---|
| Which jurisdiction first | **UK Section 104** (CH deferred) | UK is the substantive engine work; CH is a separate snapshot-based pipeline. |
| Rule depth | **All three rules** (same-day + 30-day + pool) | Legally correct output; partial rules misprice rapid re-buys. |
| Engine placement | **Separate module** `section104.ts` | Pool model and FIFO lot model are different; clean boundaries, FIFO untouched. |
| Matching algorithm | **Single-pass with forward-lookahead** (Approach A) | Mirrors how HMRC describes the rules; exploits that `gains.ts` already loads full history sorted in memory, so 30-day look-ahead is a free array scan. |
| SA108 output shape | **Per-disposal rows** | Consistent with us-8949 / de-anlage-so; no SA108 summary fields. |
| Currency | **USD + disclosure** | Consistent with shipped DE precedent (`// convert to EUR before filing`); avoids pulling a USD→GBP FX pipeline into this spec. Columns labelled `(USD)`, not `(GBP)`. |
| Scope | **per-person** | One UK taxpayer = one pool per asset across all internal wallets. |

## Architecture

Section 104 plugs into the existing gains pipeline as an alternative matcher. The `RealizedLine[]` contract stays shared; only lot-to-disposal matching changes.

### Files

| File | Change |
|---|---|
| `services/tax-export/section104.ts` | **New.** Section 104 engine. Exports `computeSection104Disposals(groups, opts) → { disposals: RealizedLine[]; caveats: Caveat[] }` — same signature shape as `computeDisposals` in `cost-basis.ts`. |
| `services/tax-export/gains.ts` | **Edit.** `computeGainsUncached` dispatches on `matcher`: `'fifo' → computeDisposals`, `'section104' → computeSection104Disposals`. Cache key gains a `matcher` segment (currently `userId\|scope\|untrackedOut\|untrackedIn`) so UK and any per-person FIFO jurisdiction don't collide in the cache. `runGains` and `computeGainsCached` take `matcher` as a parameter (threaded from the formatter). |
| `services/tax-export/events.ts` | **Edit.** Add optional `matchRule?: 'same-day' \| '30-day' \| 'section-104'` to `RealizedLine`. FIFO engine leaves it undefined; US/DE formatters don't read it. |
| `services/tax-export/jurisdictions/uk-sa108.ts` | **Replace stub → live.** `enabled: true`, `build()` renders per-disposal rows. |
| `routes/reports.ts` | **Edit.** Gains dispatch (~line 236): allow `matcher === 'fifo' \|\| matcher === 'section104'`. CH (`'none'`) still 501. Thread `formatter.matcher` into `runGains`. |
| `backend/tests/section104.test.ts` | **New.** Engine + integration golden tests. |

### Data flow (unchanged up to the matcher)

```
runGains(userId, scope, matcher, report, toggles)
  → computeGainsCached            # per-user lock; cache key userId|scope|matcher|toggles
      → load full internal-wallet history (unchanged)
      → nettedGroups(filterForInventory(ledger), { perWallet: false })   # UK = per-person
      → matcher === 'section104'
          ? computeSection104Disposals(groups, { internalAddresses, ...toggles })
          : computeDisposals(...)                                          # FIFO, unchanged
  → filterDisposals + filterCaveatsByPeriod   # cheap post-hoc, unchanged
```

FIFO (`cost-basis.ts`, US, DE) is **not modified** — only a branch is added. `nettedGroups` and `filterForInventory` are reused as-is; UK runs `per-person` (pooled scope), so self-transfers net to zero before the engine, exactly like DE.

## Engine: `section104.ts`

### Per-pass state

```
Pool = { units: bigint, costUsd: number }   // running Section 104 pool per mint
pools: Map<mint, Pool>
consumedAcq: Map<groupIndex, bigint>          // units of an acquisition already taken by same-day/30-day
```

The 30-day look-ahead needs no separate buffer: `gains.ts` loads the whole history sorted in memory, so acquisitions in `(disposalDate, disposalDate + 30d]` are found by scanning forward in the groups array. `consumedAcq` prevents an acquisition from being matched twice (once by 30-day, once later in the pool).

### Per disposal D of asset M (quantity `q`, proceeds proportional)

1. **Same-day** — sum all acquisitions of M on the same UTC calendar date (before and after D), match `min(q, sameDayUnits)`. Basis = the proportional actual cost of those acquisitions. `acquiredAt` = D's date. Mark consumed in `consumedAcq`.
2. **30-day** — match remaining `q` against acquisitions of M in `(D, D+30d]`, oldest-first. Mark consumed. `acquiredAt` = D's date (same-period).
3. **Section 104 pool** — match remaining `q` against the pool: `basis = pool.costUsd × (matchedUnits / pool.units)`; then `pool.units -= matchedUnits; pool.costUsd -= basis`. `acquiredAt` = D's date (UK has no held-period term).

### Per acquisition A of asset M

When the pass reaches A in chronological order, add it to the pool **net of already-consumed units**: `pool.units += rawUnits − consumed(A); pool.costUsd += proportionalCost`.

### Output

One disposal may emit **several `RealizedLine`** (a same-day slice, a 30-day slice, a pool slice), each carrying its own `matchRule`. This is normal — the FIFO engine also emits multiple lines per multi-mint split.

### Numeric precision

Units in `bigint` (raw, `unitsRaw` as everywhere in the engine); USD in `number` (as in `RealizedLine.basisUsd`). Proportions computed in `number` from bigint ratios — same approach as the FIFO engine; consistency over re-deriving a new scheme.

## Caveats & edge cases

Section 104 reuses the existing caveat system (`events.ts`) — same `Caveat` objects, same downstream (probe endpoint, period filter in `gains.ts`):

- **`zero_basis`** — disposal of an asset whose pool is empty / cost undefined (early history capped by `SYNC_MAX_PAGES`). Basis $0; caveat carries symbol → resolvable.
- **`missing_proceeds`** — disposal without `price_usd`; included with $0 proceeds + caveat.
- **`lot_underflow`** — disposal exceeds pool + same-day/30-day matches; matched = available, remainder → $0 basis + caveat.

**Toggles** `untrackedOut`/`untrackedIn` reuse the existing `CostBasisOpts` contract with the same semantics. In the pool model, `untrackedIn: 'fmv'` adds the phantom acquisition to the pool at historical price; `'zero'` adds it at zero cost. UI toggles behave identically across jurisdictions.

**Self-transfers** — `internalAddresses` is passed as today; per-person scope nets internal↔internal transfers to zero via `nettedGroups` before the engine sees them. The pool never treats them as disposals.

**Central golden test** — a disposal crossing all three rules at once (e.g. sell 100 units = 30 same-day + 20 in 30-day window + 50 from pool) must produce 3 `RealizedLine`s with distinct `matchRule` and proceeds/basis that sum correctly.

### Out of scope (YAGNI)

- UK CGT annual exempt amount (£3,000 — a SA108 summary deduction; we emit per-disposal rows).
- Loss carry-forward.
- Separate pooling for distinct "classes" of one asset.
- USD→GBP FX conversion (disclosure tells the user to convert at the HMRC rate).

The disclosure text notes these exclusions.

### Known limitation — cross-disposal same-day vs 30-day precedence

The engine is a single chronological pass: each disposal applies same-day → 30-day → pool against the shared acquisition pool as it is reached. In the rare case where an acquisition `A` falls in an *earlier* disposal `D1`'s 30-day window **and** on the same UTC calendar day as a *later* disposal `D2`, the pass lets `D1`'s 30-day rule consume `A` before `D2`'s same-day rule sees it. Strict HMRC precedence is the reverse — the same-day rule outranks the 30-day rule, so `A` should match `D2` same-day and `D1` should fall through to the pool/underflow.

This does **not** change the **aggregate** basis or proceeds (`A`'s cost is consumed exactly once either way) — only the per-disposal attribution (which `matchRule` each line carries) and therefore the tax-*period* assignment of that cost. It changes a filed figure only when `D1` and `D2` straddle a UK tax-year boundary (Apr 6), which a sub-30-day rebuy window can do at most once a year. Accepted for v1 as a conscious trade-off; a future pass-ordering fix (resolve same-day matches across all disposals before 30-day matches) would close it. A golden test (`tax-export-section104.test.ts`) pins the current behaviour so the deviation is intentional, not silent.

## SA108 output format (`uk-sa108.ts`)

Per-disposal CSV, modelled on `us-8949.ts` / `de-anlage-so.ts` (same `units()` / `isoDate()` / `usd()` helpers, same sort-then-render pattern).

**Columns:**
```
['Asset', 'Disposal Date', 'Quantity', 'Proceeds (USD)', 'Allowable Cost (USD)',
 'Gain/Loss (USD)', 'Matching Rule', 'TxHash']
```

- **Asset** = `symbol`. **Quantity** is its own column (SA108 treats quantity as a distinct field), unlike the `Description = units + symbol` of us-8949.
- **Matching Rule** = `same-day` / `30-day` / `section-104`, sourced from `RealizedLine.matchRule`. Not required by HMRC but critical for auditability/trust.
- **Sort** by `disposedAt`, then `txHash` (as de-anlage-so). No long/short term — UK CGT is a flat rate.
- **Currency** — columns labelled `(USD)`; per-jurisdiction disclosure: "Figures in USD; convert to GBP at the HMRC monthly/spot rate for filing." Honest labelling rather than `(GBP)` over USD numbers.
- Formula-injection protection is inherited from the shared CSV serializer (`csv.ts`).

`jurisdiction: { id: 'uk', label: 'United Kingdom — SA108', enabled: true }`.

## Testing

New `backend/tests/section104.test.ts`. Golden tests on a synthetic ledger, following the existing `cost-basis` / `netting` test strategy.

**Engine unit tests** (synthetic groups in, assert `RealizedLine[]`):

1. **Pure pool** — 3 buys at different prices, 1 sell → averaged basis, `matchRule: 'section-104'`.
2. **Same-day** — buy and sell the same asset on one UTC day → matched at the day's actual price, not the pool. Includes "sell in the morning, buy in the evening same day" (forward-scan within the day).
3. **30-day bed & breakfast** — sell, then buy 10 days later → matched against the future buy, marked consumed, never enters the pool.
4. **Triple split** (central) — sell 100 = 30 same-day + 20 in 30-day window + 50 pool → 3 lines, proceeds/basis sum correctly, each with its own `matchRule`.
5. **30-day FIFO within window** — two buys in the +30d window → matched oldest-first.
6. **Pool underflow** — sell > (pool + matches) → `lot_underflow` caveat, $0 basis on remainder.
7. **missing_proceeds / zero_basis** — sell without price / buy without history → respective caveats.
8. **Self-transfer netting** — transfer between two internal addresses → not a disposal.
9. **Toggles** — `untrackedIn: 'zero'` vs `'fmv'` yield different pool basis.

**Integration tests** (reports-route level):

10. UK formatter now `enabled` → route returns CSV, not 501.
11. CH stays 501 (gate not broken).
12. SA108 CSV — correct columns, USD values, `Matching Rule` populated, formula-injection protection inherited.

**Verification:** `npm run typecheck && npm test --workspace=backend`. All existing 436 backend tests stay green (FIFO path untouched).

## Frontend

The Reports `CapitalGainsCard` already builds its jurisdiction dropdown from `GET /api/reports/jurisdictions` and renders per-jurisdiction disclosure text. Flipping `uk-sa108` to `enabled: true` surfaces it automatically — **no frontend code change** beyond what the registry manifest drives. The "coming soon" badge disappears for UK because the manifest reports `enabled: true`.
