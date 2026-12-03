# Identity Residual Probe Search Implementation Plan

**Goal:** On stats-sourced validator epochs with a large identity residual, locate the unknown transfers by binary search over GTFA balance anchors and ingest them, for ~200–600 Helius credits per epoch instead of a 43 200-credit full scan.

**Architecture:** A pure, dependency-injected `probeSearch` (new `probe-search.ts`) recurses over `[anchor, anchor]` windows, subtracts rows the ledger already holds, splits jumps at a midpoint anchor and hands only leaf windows (≤ 256 slots) to the existing `rescanWindow`. `identityEpoch` calls it in its stats branch when the residual exceeds the tolerance `settleVoteCost` already uses (extracted into a shared helper), then re-reads the window net so `settleVoteCost` sees the new residual. No schema, API or UI change.

**Tech Stack:** TypeScript strict, vitest, Drizzle (existing `windowNet`), Helius `getTransactionsForAddress` via the existing `ValidatorRpc`.

**Spec:** `docs/specs/2026-10-20-identity-residual-probe-search-design.md` (amends `2026-10-12-validator-accounts-design.md`, amendment 18).

## Global Constraints

- Branch `v2`; commit straight to it, no push (docs/context.md workflow). Never touch `master`.
- Core never imports `modules/**`; everything here stays inside `backend/src/modules/validators/`.
- `LEAF_SLOTS = 256`, `PROBE_BUDGET_CREDITS = 2_000`, probe = 10 credits, leaf scan = 100 credits, `SLACK = ANCHOR_SLACK_LAMPORTS` (100 000), vote-fee bound `VOTE_FEE_LAMPORTS_PER_SLOT = 5_000n` (all from `constants.ts`).
- Corridor for window `[a, b]`: `−(5000 × (b.slot − a.slot)) − SLACK ≤ (b.balance − a.balance) − known ≤ blockRewards + SLACK`.
- Only leaf windows are ever scanned. Budget exhaustion stops the whole search; it never widens a scan.
- RPC branch (`isLastClosed`) of `identityEpoch` unchanged. Tolerance/fold rules of amendment 17 unchanged.
- Tests must not reach the network: `getFirstTxAtOrAfter` / `scanAddressTxs` / `getTransactionsBatch` are mocked as in `tests/validator-reconcile.test.ts`.
- Comments: one-liners, WHY only. Commit messages in English, ending with the Co-Authored-By line from the session reminder.

## Review Focus

1. The end anchor lies in the next epoch (validator silent across the boundary): the search window overhangs `next − 1`; rows the ledger already holds there must count as known, and the residual window `[start, next − 1]` stays as today — test in Task 2.
2. A known row explains part of the residual and an unknown transfer the rest: probes must descend only into the unknown one's branch — test in Task 1.
3. The midpoint probe returns no tx before the window end (validator offline in the second half): synthesize `(mid − 1, b.balance)`, recurse left, never scan the wide window — test in Task 1.
4. Budget runs out one credit short of a probe or of a leaf scan: stop before spending, report `exhausted`, leave rows already ingested — test in Task 1.
5. A transfer smaller than the epoch's block rewards: no probes beyond the first split, no scan, residual stays and settles as before — test in Task 2 (the existing "unexplained −2 SOL" case with 28 SOL of rewards).

---

### Task 1: Pure probe search

**Files:**
- Modify: `backend/src/modules/validators/constants.ts` (append)
- Create: `backend/src/modules/validators/probe-search.ts`
- Test: `backend/tests/validator-probe-search.test.ts`

**Interfaces:**
- Consumes: `ANCHOR_SLACK_LAMPORTS`, `VOTE_FEE_LAMPORTS_PER_SLOT`, `absBig` (`epoch-math.ts`).
- Produces (used by Task 2):

```ts
// constants.ts
export const PROBE_LEAF_SLOTS = 256;
export const PROBE_BUDGET_CREDITS = 2_000;
export const PROBE_COST_CREDITS = 10;      // one getFirstTxAtOrAfter
export const LEAF_SCAN_COST_CREDITS = 100; // one GTFA page

// probe-search.ts
export interface ProbeAnchor { slot: number; balance: bigint }   // balance at the END of `slot`
export interface ProbeSearchDeps {
  /** First tx touching the identity at or after `slot`, as the anchor (tx.slot − 1, preBalance); null = none. */
  anchorAt(slot: number): Promise<ProbeAnchor | null>;
  /** Net lamports of non-synthetic SOL rows the ledger already holds with slot in [fromSlot, toSlot]. */
  knownNet(fromSlot: number, toSlot: number): Promise<bigint>;
  /** Scan + ingest the slot range (Task 2 wires rescanWindow). */
  scan(fromSlot: number, toSlot: number): Promise<void>;
}
export interface ProbeSearchInput {
  start: ProbeAnchor;
  end: ProbeAnchor;
  blockRewards: bigint;
  budgetCredits?: number;   // default PROBE_BUDGET_CREDITS
  leafSlots?: number;       // default PROBE_LEAF_SLOTS (tests shrink it)
}
export interface ProbeSearchResult { probes: number; leaves: number; creditsSpent: number; exhausted: boolean }
export function isCleanWindow(a: ProbeAnchor, b: ProbeAnchor, known: bigint, blockRewards: bigint, slack?: bigint): boolean;
/** The root is a jump by definition (the caller saw the residual); the corridor applies to children only. */
export function probeSearch(input: ProbeSearchInput, deps: ProbeSearchDeps): Promise<ProbeSearchResult>;
```

Algorithm fixed by the spec (`search(window)` pseudocode): on a non-clean window that is a leaf (`b.slot − a.slot ≤ leafSlots`) spend `LEAF_SCAN_COST_CREDITS` and `scan(a.slot + 1, b.slot)`; otherwise spend `PROBE_COST_CREDITS`, `mid = a.slot + floor((b.slot − a.slot) / 2)`, `m = anchorAt(mid)`; if `m` is null or `m.slot ≥ b.slot`, use `m = { slot: mid − 1, balance: b.balance }`; recurse into `[a, m]` then `[m, b]`. A spend that would exceed the budget sets `exhausted` and ends the whole search. The window handed to `knownNet` and `scan` is `[a.slot + 1, b.slot]`.

- [ ] **Step 1: Write the failing tests**

Test harness in the test file: `series(points: Array<[slot, bigint]>)` returns a step function `balanceAt(slot)` (balance at end of `slot` = value of the last point with `slot ≤`); `fakeDeps({ balanceAt, known?, silentFrom? })` builds `ProbeSearchDeps` where `anchorAt(s)` returns `{ slot: s, balance: balanceAt(s) }` (or `null` when `s ≥ silentFrom`), `knownNet` sums the `known: Array<[slot, bigint]>` rows in range, and `scan` records `[from, to]` into `scanned`. Window: `start = { slot: 1000, balance: 10 SOL }`, `end = { slot: 1000 + 4096, balance: … }`, `leafSlots: 8`, `blockRewards: 1 SOL`.

```ts
describe('isCleanWindow', () => {
  it('accepts vote-fee drain and up to the epoch block rewards', ...)   // delta −5000×slots and delta +1 SOL → true
  it('flags a transfer out beyond the drain and a transfer in beyond the rewards', ...) // −2 SOL → false, +1.5 SOL → false
  it('subtracts known rows before judging', ...)   // delta −2 SOL, known −2 SOL → true
});

describe('probeSearch', () => {
  it('locates one transfer out in a leaf of ≤ leafSlots and scans only that leaf', ...)
    // drop of 3 SOL at slot 2500 → scanned.length === 1, from ≤ 2500 ≤ to, to − from < 8, probes ≤ 9
  it('locates two transfers in different halves', ...)  // scanned.length === 2, probes ≤ 18
  it('descends only into the branch of the unknown transfer when a known row explains the other', ...)
    // known row −3 SOL at slot 1500 and unknown −2 SOL at 4000 → one scan around 4000, no scan near 1500
  it('synthesizes the midpoint anchor when the second half has no tx and never scans a wide window', ...)
    // silentFrom = 3048, drop at 1200 → every scanned window ≤ 8 slots, result.exhausted === false
  it('stops before a probe it cannot afford', ...)   // budgetCredits: 25 → probes === 2, scanned.length === 0, exhausted === true
  it('stops before a leaf scan it cannot afford', ...) // budgetCredits: 90 + 10×depth − 1 → scanned.length === 0, exhausted === true
  it('never hands a window wider than leafSlots to scan', ...) // drop at 2500, assert every scanned width ≤ 8
  it('reports creditsSpent = 10×probes + 100×leaves', ...)
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test --workspace=backend -- tests/validator-probe-search.test.ts`
Expected: FAIL — cannot resolve `../src/modules/validators/probe-search.js`.

- [ ] **Step 3: Append the four constants to `constants.ts` and implement `isCleanWindow` + `probeSearch` in `probe-search.ts`**

Budget state and the `exhausted` flag live in a closure over the recursive helper; check `creditsSpent + cost > budget` before every spend.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test --workspace=backend -- tests/validator-probe-search.test.ts`
Expected: PASS, all cases.

- [ ] **Step 5: Typecheck and commit**

Run: `npm run typecheck --workspace=backend`
Expected: no errors.

```bash
git add backend/src/modules/validators/constants.ts backend/src/modules/validators/probe-search.ts backend/tests/validator-probe-search.test.ts
git commit -m "feat(validators): binary probe search over identity balance anchors"
```

---

### Task 2: Wire the search into the stats branch of `identityEpoch`

**Files:**
- Modify: `backend/src/modules/validators/reconcile.ts` (tolerance helper, `settleVoteCost` uses it)
- Modify: `backend/src/modules/validators/identity-reconcile.ts:135-150` (stats branch + residual recompute)
- Test: `backend/tests/validator-reconcile.test.ts`

**Interfaces:**
- Consumes: `probeSearch`, `ProbeAnchor` from Task 1; `rescanWindow`, `windowNet`, `deps.rpc.getFirstTxAtOrAfter`.
- Produces:

```ts
// reconcile.ts
/** max(5 % of a stats-sourced fee, RECONCILE_TOLERANCE_LAMPORTS); the absolute floor alone for the RPC epoch. */
export function residualTolerance(i: { voteCost: bigint; statsSourced?: boolean }): bigint;
```

`settleVoteCost` computes its `tolerance` through `residualTolerance` (behaviour identical; existing tests prove it).

In `identityEpoch`, stats branch (the `else` of `if (ctx.isLastClosed)`), after `blockRewards` / `voteCost` are set:

```ts
const known = await windowNet(b.identity.id, start, next - 1);
const residual = last.preBalance - balanceStart - blockRewards + voteCost - known;
if (absBig(residual) > residualTolerance({ voteCost, statsSourced: true })) {
  const r = await probeSearch(
    { start: { slot: first.slot - 1, balance: first.preBalance }, end: { slot: last.slot - 1, balance: last.preBalance }, blockRewards },
    {
      anchorAt: async (s) => { const t = await deps.rpc.getFirstTxAtOrAfter(identity, s); return t ? { slot: t.slot - 1, balance: t.preBalance } : null; },
      knownNet: (f, t) => windowNet(b.identity.id, f, t),
      scan: async (f, t) => { inserted += (await rescanWindow(userId, b, b.identity, f, t, deps)).inserted; },
    },
  );
  console.info(`[validators] probe search epoch ${epoch} ${identity}: ${r.probes} probes, ${r.leaves} leaves, ${r.creditsSpent} credits${r.exhausted ? ', budget exhausted' : ''}`);
}
```

`voteCost` is non-null here only when `stats.voteCostLamports` is set; when it is null the existing "unknown vote cost" path runs and the search is skipped (nothing to compare against). The existing `realNet = await windowNet(...)` below the branch stays and now re-reads after ingestion; the rest of the function is unchanged.

- [ ] **Step 1: Write the failing tests in `validator-reconcile.test.ts`**

Add to `describe('identityEpoch — Trillium epoch')`. Use `stats` with `blockRewardLamports: 1_000_000_000n`, `voteCostLamports: 2_000_000_000n` for the new cases (28 SOL of rewards would hide a 5 SOL transfer by design). Balance mock: `getFirstTxAtOrAfter: async (_a, slot) => ({ slot: slot + 1, preBalance: slot >= X ? 4n * SOL : 10n * SOL })` with `X = S + 100_000`; `scanAddressTxs` yields `{ signature: 'xferSig', slot: X, isVote: false, delta: -5n * SOL }` when `X` is inside `[fromSlot, toSlot]` and records the window; `getTransactionsBatch` returns `[withdrawTx(X)]` with a 5 SOL native transfer.

```ts
it('large residual on a stats epoch: probe search finds the transfer and the epoch reconciles', async () => {
  // start 10 SOL, +1 reward, −2 fees, −5 unknown transfer at X → end 4 SOL
  const r = await identityEpoch(userId, b, E, { isLastClosed: false, stats: smallStats }, deps);
  expect(r.unreconciled).toBe(0n);
  expect(r.voteFees).toBe(2_000_000_000n);
  expect(r.inserted).toBeGreaterThan(0);
  expect(scanned).toHaveLength(1);
  expect(scanned[0]![1] - scanned[0]![0]).toBeLessThan(256);
  expect(scanned[0]![0]).toBeLessThanOrEqual(X); expect(scanned[0]![1]).toBeGreaterThanOrEqual(X);
  expect(probeCalls).toBeLessThanOrEqual(2 + 12);   // two boundary calls + ≤ 11 probes
  const rows = r.rows(price).filter(Boolean).map((x) => x!.type);
  expect(rows).not.toContain('VALIDATOR_UNRECONCILED');
  // the real row is in the ledger on the identity wallet
});

it('a known row in the overhang past the epoch end counts as known: no scan', async () => {
  // last tx at NEXT + 5000 (silent across the boundary); insert a −5 SOL identity row at slot NEXT + 10 before the call
  // residual on [S, NEXT−1] is −5 SOL → search runs; corridor sees known −5 SOL in the right-hand child → clean
  expect(scanned).toHaveLength(0);
});

it('a transfer below the epoch block rewards stays unreconciled without a scan', async () => {
  // existing −2 SOL case with 28 SOL rewards: assert scanned.length === 0 and unreconciled === −2 SOL (extend the existing test)
});
```

In `describe('identityEpoch — RPC last-closed epoch')`, extend the existing jump-interval test: count `getFirstTxAtOrAfter` calls and `expect(calls).toBe(2)` (the search never runs on the RPC branch).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test --workspace=backend -- tests/validator-reconcile.test.ts`
Expected: the three new cases FAIL (first: `unreconciled` is `-5000000000n`, scanned empty); the extended ones PASS already.

- [ ] **Step 3: Add `residualTolerance` to `reconcile.ts`, route `settleVoteCost` through it, wire the search into `identity-reconcile.ts` as in Interfaces**

- [ ] **Step 4: Run the validator suites**

Run: `npm test --workspace=backend -- tests/validator-reconcile.test.ts tests/validator-sync.test.ts tests/validator-pure.test.ts tests/validator-module-routes.test.ts`
Expected: PASS. If a `validator-sync.test.ts` case fails only on an exact count of `getFirstTxAtOrAfter` calls, relax that count to `>=`; a changed amount or row set is a bug.

- [ ] **Step 5: Full backend typecheck + tests, commit**

Run: `npm run typecheck && npm test --workspace=backend`
Expected: typecheck clean; suite green.

```bash
git add backend/src/modules/validators/reconcile.ts backend/src/modules/validators/identity-reconcile.ts backend/tests/validator-reconcile.test.ts
git commit -m "feat(validators): stats epochs with a large identity residual run the probe search before settling"
```

---

### Task 3: Docs, dev one-shot, done log

**Files:**
- Modify: `docs/business-logic.md:301` (Reconciliation bullet of § Validator accounts)
- Modify: `docs/specs/2026-10-12-validator-accounts-design.md:416` (append amendment 18 after 17)
- Modify: `docs/deployment.md:246-254` (§ Ops one-shots)
- Modify: `docs/journal.md` (new entry on top)
- Modify: `TASK_DONE.md` (paragraph on top)

**Interfaces:** none (prose). Values from the spec: 256 slots, 2 000 credits, 10 / 100 credits, blind zone ≈ the epoch's block rewards, dev stats 302 epochs / 909 SOL.

- [ ] **Step 1: business-logic.md** — in the Reconciliation bullet, after the sentence on `VALIDATOR_UNRECONCILED`, add two sentences: stats epochs with a residual past the tolerance first run the probe search (binary search over `getTransactionsForAddress` balance anchors, corridor `[−5000×slots, +block rewards]`, known rows subtracted, leaves ≤ 256 slots scanned, 2 000-credit cap per epoch and sync); what it cannot see (transfers below the epoch's block rewards, opposite-sign transfers in one window) stays unreconciled for Find transactions.

- [ ] **Step 2: old spec amendment 18** — one numbered item in the style of 16/17: "**Probe search on stats epochs** (decided 2026-10-20). See `2026-10-20-identity-residual-probe-search-design.md`. Supersedes the 'cheap search is unreliable below a few SOL' remark in Step 3b: it is unreliable below the epoch's block rewards and is run automatically above that."

- [ ] **Step 3: deployment.md** — add under § Ops one-shots a sub-heading "Validator module — re-settle epochs with a large identity residual (dev only, once after the probe search ships)" with the SQL from the spec's *Rollout* section and the note: then trigger a sync of the validator; nothing on prod carries v2 data.

- [ ] **Step 4: journal.md + TASK_DONE.md** — journal: short entry (what, why, blind zone, credit math, link to spec). TASK_DONE: one paragraph on top, latest-first convention.

- [ ] **Step 5: Apply the one-shot to the dev DB and sync once; record the before/after**

Run the SQL against `postgres://chainbook:chainbook@localhost:5432/chainbook`, then start the backend (`npm run dev:backend`) and trigger a sync of the dev validator (POST `/api/wallets/:id/sync` as `val@test.local`, or the UI Sync button). After it finishes:

```sql
select count(*), round(sum(abs(identity_residual_lamports))/1e9,1)
  from validator_epochs
 where status = 'done' and source in ('svt','trillium')
   and abs(identity_residual_lamports) > greatest(10000000, abs(coalesce(vote_cost_lamports,0)) * 5 / 100);
```

Expected: fewer than the 302 epochs / 909 SOL recorded in the spec. Put the actual numbers into the journal entry. If the count does not move, stop and investigate before committing docs that claim it did.

- [ ] **Step 6: Commit**

```bash
git add docs/business-logic.md docs/specs/2026-10-12-validator-accounts-design.md docs/deployment.md docs/journal.md TASK_DONE.md
git commit -m "docs(validators): probe search — business rules, amendment 18, dev re-settle one-shot"
```
