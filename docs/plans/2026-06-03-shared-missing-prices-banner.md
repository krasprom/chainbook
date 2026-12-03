# Shared Reports Filter Bar + Missing-Prices Banner Implementation Plan

**Goal:** Lift the Wallets + Period filters AND price backfill out of the two Reports cards into a single shared filter bar + "Missing prices — Pull all" banner above the tabs, so one filter selection and one Pull all fix both the CSV/Koinly export and the Bookkeeping gains report from a single source of truth — the set of `transfers` rows with `price_usd IS NULL`.

**Architecture:** Both Reports cards surface the *same* gap (`transfers.price_usd = NULL`) through two pipelines (CSV-extract, gains-FIFO). We make **Wallets + Period shared**: a flat module-level store (`useReportFilters`) holds one `{ walletIds, periodMode, year, from, to }` for the whole Reports view. `ReportsView` renders a filter bar (Wallets + Period) and the `MissingPricesBanner` above the tab strip; both cards consume the shared filters as props instead of owning their own selects, keeping only tab-specific controls (Format for CSV; Jurisdiction + Untracked toggles for Bookkeeping). A new backend endpoint `GET /api/reports/missing-prices` queries unpriced rows directly (pipeline-agnostic) to drive the banner; "Pull all" runs the existing `usePriceBackfill` worker pool and bumps a shared counter both cards watch to re-probe their own metrics.

**Tech Stack:** Backend — Express, Drizzle ORM, zod, vitest, supertest. Frontend — Vue 3 (`<script setup lang="ts">`), module-level reactive composable, vitest.

---

## File Structure

**Backend**
- `backend/src/routes/reports.ts` (modify) — add `GET /missing-prices` → `{ count, sample }` of unpriced resolvable `transfers`, same wallet-ownership + period parsing as `/export`.
- `backend/tests/reports-route.test.ts` (modify) — add a `describe('GET /missing-prices')` block.

**Frontend**
- `frontend/src/composables/useReportFilters.ts` (create) — flat module-level reactive `{ walletIds, periodMode, year, from, to }` + `activeQuery` selector + `resolvedBump` counter.
- `frontend/src/composables/useMissingPrices.ts` (create) — wraps `useReportFilters` + `usePriceBackfill`: count for the shared filters, `pullAllMissing()`.
- `frontend/src/components/reports/ReportFilterBar.vue` (create) — the shared Wallets + Period bar.
- `frontend/src/components/reports/MissingPricesBanner.vue` (create) — the above-tabs Pull-all banner.
- `frontend/src/views/ReportsView.vue` (modify) — render the filter bar + banner above the tabs.
- `frontend/src/components/reports/TransactionExportCard.vue` (modify) — drop own Wallets/Period selects + own Pull all; read shared filters; keep Format + detail table + per-row Pull price; re-probe on `resolvedBump`.
- `frontend/src/components/reports/CapitalGainsCard.vue` (modify) — drop own Wallets/Period selects; read shared filters; keep Jurisdiction + Untracked toggles; re-probe on `resolvedBump`.
- `frontend/src/components/reports/CaveatDetailTable.vue` (modify) — bump shared counter on per-row/per-table pull.
- `frontend/src/components/layout/AppLayout.vue` (modify) — reset shared filters on user switch.
- `frontend/src/composables/__tests__/useReportFilters.test.ts` (create) — unit test the flat state + query selector.

---

## Task 1: Backend `GET /api/reports/missing-prices` endpoint

Returns the full count + a capped sample of the user's unpriced, *resolvable* transfer rows, honoring the same `walletIds` / `year` / `from` / `to` filters as `/export`. "Resolvable" = not spam, not blocked, has a non-empty `symbol` (matches the `resolvable` rule already in `extract.ts` and `cost-basis.ts`). One row per `(signature, mint)` so `count` equals the number of Pull-all targets.

**Files:**
- Modify: `backend/src/routes/reports.ts`
- Test: `backend/tests/reports-route.test.ts`

- [ ] **Step 1: Write the failing test**

Add this block at the end of `backend/tests/reports-route.test.ts`, just before the final closing `});` of the top-level `describe`. It seeds two unpriced rows (one resolvable WIF, one spam) and asserts the endpoint counts only the resolvable one.

```ts
describe('GET /api/reports/missing-prices', () => {
  beforeAll(async () => {
    const db = getDb();
    await db.insert(transfers).values([
      {
        userId, walletId, signature: 'mp_resolvable',
        blockTime: new Date('2025-07-01T10:00:00Z'), direction: 'in',
        fromAddress: 'Z', toAddress: 'X', mint: WIF, symbol: 'WIF',
        amount: '100', amountRaw: '100000000', decimals: 6, type: 'TRANSFER',
        priceUsd: null, blockchain: 'solana', source: 'manual',
      },
      {
        userId, walletId, signature: 'mp_spam',
        blockTime: new Date('2025-07-02T10:00:00Z'), direction: 'in',
        fromAddress: 'Z', toAddress: 'X', mint: WIF, symbol: 'SPAMCOIN',
        amount: '1', amountRaw: '1', decimals: 0, type: 'TRANSFER',
        priceUsd: null, isSpam: true, blockchain: 'solana', source: 'manual',
      },
    ]);
  });

  it('counts only resolvable unpriced rows and returns a sample', async () => {
    const res = await request(app)
      .get('/api/reports/missing-prices')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(1);
    expect(res.body.sample).toHaveLength(1);
    expect(res.body.sample[0]).toMatchObject({ signature: 'mp_resolvable', mint: WIF, symbol: 'WIF', amount: '100' });
  });

  it('respects the period filter', async () => {
    const res = await request(app)
      .get('/api/reports/missing-prices?year=2024')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(0);
  });

  it('rejects wallets the user does not own', async () => {
    const res = await request(app)
      .get(`/api/reports/missing-prices?walletIds=${otherWalletId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=backend -- tests/reports-route.test.ts -t "missing-prices"`
Expected: FAIL — `404` (route not found).

- [ ] **Step 3: Add the route handler**

In `backend/src/routes/reports.ts`, replace the existing two imports
`import { and, eq, inArray } from 'drizzle-orm';` and `import { wallets } from '../db/schema.js';`
with:

```ts
import { and, eq, inArray, isNull, gte, lt, asc } from 'drizzle-orm';
import { wallets, transfers } from '../db/schema.js';
```

Insert this **after** the `/jurisdictions` route and **before** `router.get('/export', ...)`:

```ts
const missingPricesSchema = z
  .object({
    year: z.coerce.number().int().min(2009).max(2100).optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    walletIds: z.string().optional(),
  })
  .refine((q) => !(q.year !== undefined && (q.from !== undefined || q.to !== undefined)), {
    message: 'Specify either `year` or `from`/`to`, not both.',
  });

// One row per (signature, mint) of the user's UNPRICED, RESOLVABLE transfers
// (price_usd NULL, not spam/blocked, has a symbol). Single source of truth for
// the above-tabs Missing-Prices banner — pipeline-agnostic (independent of
// CSV-extract and gains-FIFO), so the same set drives Pull all for both tabs.
router.get('/missing-prices', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const parsed = missingPricesSchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  const q = parsed.data;

  let from: Date | undefined;
  let to: Date | undefined;
  if (q.year !== undefined) {
    from = new Date(Date.UTC(q.year, 0, 1));
    to = new Date(Date.UTC(q.year + 1, 0, 1));
  } else if (q.from !== undefined || q.to !== undefined) {
    from = q.from ? new Date(q.from) : undefined;
    let toDate: Date | undefined = q.to ? new Date(q.to) : undefined;
    if ((from && Number.isNaN(from.getTime())) || (toDate && Number.isNaN(toDate.getTime()))) {
      res.status(400).json({ error: 'Invalid date in `from`/`to`.' });
      return;
    }
    if (toDate) toDate = new Date(Date.UTC(toDate.getUTCFullYear(), toDate.getUTCMonth(), toDate.getUTCDate() + 1));
    to = toDate;
  }

  try {
    const db = getDb();
    let walletIds: string[] | undefined;
    if (q.walletIds) {
      walletIds = q.walletIds.split(',').map((s) => s.trim()).filter(Boolean);
      if (walletIds.length > 0) {
        const owned = await db
          .select({ id: wallets.id })
          .from(wallets)
          .where(and(eq(wallets.userId, userId), inArray(wallets.id, walletIds)));
        if (owned.length !== walletIds.length) {
          res.status(403).json({ error: 'One or more wallets do not belong to you.' });
          return;
        }
      }
    }

    const where = [
      eq(transfers.userId, userId),
      isNull(transfers.priceUsd),
      eq(transfers.isSpam, false),
      eq(transfers.isBlocked, false),
    ];
    if (walletIds && walletIds.length > 0) where.push(inArray(transfers.walletId, walletIds));
    if (from) where.push(gte(transfers.blockTime, from));
    if (to) where.push(lt(transfers.blockTime, to));

    const rows = await db
      .select({
        signature: transfers.signature,
        mint: transfers.mint,
        symbol: transfers.symbol,
        amount: transfers.amount,
        blockTime: transfers.blockTime,
      })
      .from(transfers)
      .where(and(...where))
      .orderBy(asc(transfers.blockTime), asc(transfers.signature));

    // Dedup to one entry per (signature, mint); drop symbol-less rows (a bare
    // mint isn't resolvable).
    const seen = new Map<string, { signature: string; mint: string; symbol: string; amount: string; date: string }>();
    for (const r of rows) {
      const sym = r.symbol?.trim();
      if (!sym) continue;
      const key = `${r.signature}|${r.mint}`;
      if (seen.has(key)) continue;
      seen.set(key, {
        signature: r.signature,
        mint: r.mint,
        symbol: sym,
        amount: r.amount,
        date: r.blockTime instanceof Date ? r.blockTime.toISOString() : new Date(r.blockTime as unknown as string).toISOString(),
      });
    }

    const SAMPLE = 500;
    const all = [...seen.values()];
    res.json({ count: all.length, sample: all.slice(0, SAMPLE) });
  } catch (err) {
    console.error('Missing-prices probe error:', err);
    res.status(500).json({ error: 'Failed to probe missing prices' });
  }
});
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test --workspace=backend -- tests/reports-route.test.ts -t "missing-prices"`
Expected: PASS (3 tests).

- [ ] **Step 5: Full reports test + typecheck**

Run: `npm test --workspace=backend -- tests/reports-route.test.ts && npm run typecheck --workspace=backend`
Expected: all pass, no type errors.

- [ ] **Step 6: Commit**

```bash
git add backend/src/routes/reports.ts backend/tests/reports-route.test.ts
git commit -m "feat(reports): GET /missing-prices — pipeline-agnostic unpriced-transfer count for shared banner"
```

---

## Task 2: `useReportFilters` composable (flat shared filter state)

A module-level singleton holding ONE `{ walletIds, periodMode, year, from, to }` shared by the whole Reports view, plus an `activeQuery` selector and a `resolvedBump` counter. The filter bar and both cards bind to the same refs; the banner reads `activeQuery`; after a pull the banner bumps `resolvedBump` and cards watch it to re-probe.

**Files:**
- Create: `frontend/src/composables/useReportFilters.ts`
- Test: `frontend/src/composables/__tests__/useReportFilters.test.ts`

- [ ] **Step 1: Write the failing test**

Create `frontend/src/composables/__tests__/useReportFilters.test.ts`:

```ts
import { describe, it, expect, beforeEach } from 'vitest';
import { useReportFilters } from '../useReportFilters';

describe('useReportFilters', () => {
  beforeEach(() => {
    useReportFilters().resetReportFilters();
  });

  it('builds a year query by default', () => {
    const { year, activeQuery } = useReportFilters();
    expect(activeQuery.value).toBe(`year=${year.value}`);
  });

  it('builds a wallet + range query', () => {
    const { walletIds, periodMode, from, to, activeQuery } = useReportFilters();
    walletIds.value = ['w1', 'w2'];
    periodMode.value = 'range';
    from.value = '2025-01-01';
    to.value = '2025-02-01';
    expect(activeQuery.value).toBe('from=2025-01-01&to=2025-02-01&walletIds=w1,w2');
  });

  it('bumps the resolved counter', () => {
    const { resolvedBump, bumpResolved } = useReportFilters();
    const before = resolvedBump.value;
    bumpResolved();
    expect(resolvedBump.value).toBe(before + 1);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test --workspace=frontend -- src/composables/__tests__/useReportFilters.test.ts`
Expected: FAIL — cannot resolve `../useReportFilters`.

- [ ] **Step 3: Implement the composable**

Create `frontend/src/composables/useReportFilters.ts`:

```ts
import { ref, computed } from 'vue';

// Module-level singleton: the ONE Wallets + Period selection shared across the
// whole Reports view. The filter bar and both cards bind the same refs, and the
// above-tabs Missing-Prices banner reads `activeQuery`. Lives outside the
// components so the bar/banner can sit above the tab strip without prop-drilling.

const walletIds = ref<string[] | null>(null); // null = all
const periodMode = ref<'year' | 'range'>('year');
const year = ref<number>(new Date().getFullYear() - 1);
const from = ref('');
const to = ref('');
// Incremented after a successful Pull (per-row or Pull all) so the cards know
// to re-probe their own metrics. A plain counter avoids coupling components.
const resolvedBump = ref(0);

// Wallet/period query fragment shared by /export, /gains and /missing-prices.
// Deliberately omits format/jurisdiction/untracked* — those don't change which
// transfers are unpriced, and the cards append their own tab-specific params.
const activeQuery = computed(() => {
  const p = new URLSearchParams();
  if (periodMode.value === 'year') {
    p.set('year', String(year.value));
  } else {
    if (from.value) p.set('from', from.value);
    if (to.value) p.set('to', to.value);
  }
  if (walletIds.value && walletIds.value.length > 0) p.set('walletIds', walletIds.value.join(','));
  // URLSearchParams encodes the comma in walletIds; decode it back for a
  // stable, readable query (the backend splits on a literal comma).
  return p.toString().replace(/%2C/g, ',');
});

export function useReportFilters() {
  function bumpResolved(): void { resolvedBump.value += 1; }
  function resetReportFilters(): void {
    walletIds.value = null;
    periodMode.value = 'year';
    year.value = new Date().getFullYear() - 1;
    from.value = '';
    to.value = '';
    resolvedBump.value = 0;
  }
  return { walletIds, periodMode, year, from, to, activeQuery, resolvedBump, bumpResolved, resetReportFilters };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test --workspace=frontend -- src/composables/__tests__/useReportFilters.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add frontend/src/composables/useReportFilters.ts frontend/src/composables/__tests__/useReportFilters.test.ts
git commit -m "feat(reports): useReportFilters — shared Wallets+Period state + resolved bump"
```

---

## Task 3: `useMissingPrices` composable (count + pull, wired to shared filters)

Fetches the unpriced count for the shared filters from `/api/reports/missing-prices`, runs Pull all through `usePriceBackfill`, re-probes on `activeQuery` change, and bumps the shared counter after each resolve so the cards refresh.

**Files:**
- Create: `frontend/src/composables/useMissingPrices.ts`

- [ ] **Step 1: Implement the composable**

Create `frontend/src/composables/useMissingPrices.ts`:

```ts
import { ref, computed, watch } from 'vue';
import { api } from '@/api/client';
import { useReportFilters } from './useReportFilters';
import { usePriceBackfill, type PriceTarget } from './usePriceBackfill';

interface MissingRow { signature: string; mint: string; symbol: string; amount: string; date: string }
interface MissingResponse { count: number; sample: MissingRow[] }

// Drives the above-tabs banner: unpriced count for the shared Wallets+Period
// filters + a Pull all over the (capped) sample. A resolve writes
// transfers.price_usd, so both cards' metrics shift — we bump the shared
// resolved counter to make them re-probe.
export function useMissingPrices() {
  const { activeQuery, bumpResolved } = useReportFilters();
  const { pullingAll, pullStatus, resolveStates, pullAll, cancelPullAll } = usePriceBackfill();

  const count = ref(0);
  const sample = ref<MissingRow[]>([]);
  const loading = ref(false);
  const firstLoad = ref(true);
  const resolvedThisRun = ref(0);
  const remaining = computed(() => Math.max(0, count.value - resolvedThisRun.value));
  const sampleCapped = computed(() => count.value > sample.value.length);

  async function refresh(): Promise<void> {
    loading.value = true;
    try {
      const qs = activeQuery.value;
      const res = await api.get<MissingResponse>(`/api/reports/missing-prices${qs ? `?${qs}` : ''}`);
      count.value = res.count;
      sample.value = res.sample;
      resolvedThisRun.value = 0;
      resolveStates.value = {};
    } catch {
      count.value = 0;
      sample.value = [];
    } finally {
      loading.value = false;
      firstLoad.value = false;
    }
  }

  function onResolved(): void {
    resolvedThisRun.value += 1;
    bumpResolved();
  }

  async function pullAllMissing(): Promise<void> {
    const targets: PriceTarget[] = sample.value.map((r) => ({ signature: r.signature, mint: r.mint }));
    if (targets.length === 0) return;
    await pullAll(targets, onResolved);
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  watch(activeQuery, () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(refresh, 400);
  });

  return { count, remaining, sample, sampleCapped, loading, firstLoad, pullingAll, pullStatus, refresh, pullAllMissing, cancelPullAll };
}
```

- [ ] **Step 2: Typecheck**

Run: `npm run typecheck --workspace=frontend`
Expected: no errors. (`PriceTarget` is already exported from `usePriceBackfill.ts`.)

- [ ] **Step 3: Commit**

```bash
git add frontend/src/composables/useMissingPrices.ts
git commit -m "feat(reports): useMissingPrices — shared-filter unpriced count + Pull all"
```

---

## Task 4: `ReportFilterBar` component (shared Wallets + Period)

The shared filter bar binding to `useReportFilters`. This is the SINGLE place the user picks wallets + period for the whole Reports view. Lifts the markup the two cards used to duplicate.

**Files:**
- Create: `frontend/src/components/reports/ReportFilterBar.vue`

- [ ] **Step 1: Implement the component**

Create `frontend/src/components/reports/ReportFilterBar.vue`:

```vue
<script setup lang="ts">
import { computed } from 'vue';
import type { Wallet } from '@/types/api';
import WalletMultiSelect from '@/components/common/WalletMultiSelect.vue';
import DateRangePicker from '@/components/common/DateRangePicker.vue';
import InfoTip from '@/components/common/InfoTip.vue';
import { useReportFilters } from '@/composables/useReportFilters';

defineProps<{ wallets: Wallet[] }>();

const WALLETS_TIP = 'Limit both reports to specific wallets. Leave empty for all. Cost basis is always built from full internal-wallet history — this only narrows which rows appear, not how they\'re valued.';
const PERIOD_TIP = 'Restrict both reports to a tax year or custom date range. Earlier history still feeds the cost basis; this only controls which rows are included in the output.';

const { walletIds, periodMode, year, from, to } = useReportFilters();
const yearOptions = computed(() => {
  const now = new Date().getFullYear();
  return Array.from({ length: 8 }, (_, i) => now - i);
});
</script>

<template>
  <div class="bar">
    <div class="ctl">
      <span class="lbl">Wallets <InfoTip :text="WALLETS_TIP" label="Wallets" /></span>
      <WalletMultiSelect :wallets="wallets" v-model="walletIds" />
    </div>
    <div class="ctl">
      <span class="lbl">Period <InfoTip :text="PERIOD_TIP" label="Period" /></span>
      <div class="period">
        <label class="radio" title="Aggregate a full calendar/tax year.">
          <input type="radio" value="year" v-model="periodMode" />
          <span>Tax year</span>
        </label>
        <select v-if="periodMode === 'year'" v-model.number="year">
          <option v-for="y in yearOptions" :key="y" :value="y">{{ y }}</option>
        </select>
        <label class="radio" title="Pick an explicit from–to date range.">
          <input type="radio" value="range" v-model="periodMode" />
          <span>Custom range</span>
        </label>
        <div v-if="periodMode === 'range'" class="dr-wrap"><DateRangePicker v-model:from="from" v-model:to="to" /></div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.bar {
  display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px 24px;
  padding: 16px 20px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
}
.ctl { display: grid; gap: 4px; }
.lbl { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--color-fg-muted); }
.period { display: flex; flex-wrap: nowrap; align-items: center; gap: 10px; }
.radio { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; white-space: nowrap; }
.dr-wrap { width: 210px; flex-shrink: 0; }
</style>
```

- [ ] **Step 2: Typecheck**

Run: `npm run typecheck --workspace=frontend`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/components/reports/ReportFilterBar.vue
git commit -m "feat(reports): ReportFilterBar — shared Wallets+Period above the tabs"
```

---

## Task 5: `MissingPricesBanner` component

The above-tabs banner. Hidden entirely when there are no unpriced rows (clean accounts stay quiet). Shows count + "Pull all" + cancel/status while pulling.

**Files:**
- Create: `frontend/src/components/reports/MissingPricesBanner.vue`

- [ ] **Step 1: Implement the component**

Create `frontend/src/components/reports/MissingPricesBanner.vue`:

```vue
<script setup lang="ts">
import { onMounted } from 'vue';
import { useMissingPrices } from '@/composables/useMissingPrices';
import InfoTip from '@/components/common/InfoTip.vue';

const TIP = 'Transfers stored without a USD price (DefiLlama had no datapoint at sync time). They cause blank Net Worth in the CSV and $0-basis / missing-proceeds rows in Bookkeeping. Pull all backfills the price for everything in the current filter — fixing both tabs at once.';

const { remaining, sampleCapped, loading, firstLoad, pullingAll, pullStatus, refresh, pullAllMissing, cancelPullAll } = useMissingPrices();
const fmt = (n: number) => n.toLocaleString('en-US');

onMounted(refresh);
</script>

<template>
  <div v-if="firstLoad && loading" class="banner banner-skel" aria-busy="true"></div>
  <div v-else-if="remaining > 0" class="banner" :aria-busy="loading">
    <div class="lead">
      <span class="warn-dot" :class="{ spin: loading }" aria-hidden="true"></span>
      <span class="msg">
        <strong>{{ fmt(remaining) }}</strong> transfer{{ remaining === 1 ? '' : 's' }} missing a USD price
        <InfoTip :text="TIP" label="Missing prices" />
      </span>
    </div>
    <div class="actions">
      <button v-if="!pullingAll" class="pull-all" type="button" @click="pullAllMissing">
        ↓ Pull all{{ sampleCapped ? ` (${fmt(remaining)})` : '' }}
      </button>
      <template v-else>
        <span class="pulling">Pulling… {{ fmt(remaining) }} left</span>
        <button class="cancel" type="button" @click="cancelPullAll">Cancel</button>
      </template>
    </div>
    <p v-if="pullStatus && !pullingAll" class="status">{{ pullStatus }}</p>
  </div>
</template>

<style scoped>
.banner {
  display: grid;
  grid-template-columns: 1fr auto;
  align-items: center;
  gap: 8px 16px;
  padding: 12px 16px;
  border: 1px solid var(--color-warning);
  border-radius: 12px;
  background: color-mix(in srgb, var(--color-warning) 8%, var(--color-bg-elev));
}
.banner-skel {
  height: 56px;
  border: 1px solid var(--color-border);
  border-radius: 12px;
  background: linear-gradient(90deg, var(--color-bg-elev) 0%, var(--color-surface) 50%, var(--color-bg-elev) 100%);
  background-size: 200% 100%;
  animation: shimmer 1.4s linear infinite;
}
@keyframes shimmer { from { background-position: 200% 0 } to { background-position: -200% 0 } }
.lead { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
.warn-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--color-warning); flex-shrink: 0; }
.warn-dot.spin { animation: pulse 1.2s ease-in-out infinite; }
@keyframes pulse { 0%, 100% { opacity: 0.3 } 50% { opacity: 1 } }
.msg { font-size: 13px; color: var(--color-fg); display: inline-flex; align-items: center; gap: 5px; }
.msg strong { font-variant-numeric: tabular-nums; }
.actions { display: inline-flex; align-items: center; gap: 8px; }
.pull-all {
  height: var(--control-h); padding: 0 14px;
  border: 1px solid var(--color-warning); border-radius: 8px;
  background: var(--color-warning); color: #fff;
  font-size: 13px; font-weight: 500; cursor: pointer; white-space: nowrap;
}
.pull-all:hover { filter: brightness(0.95); }
.pulling { font-size: 12px; color: var(--color-warning); font-variant-numeric: tabular-nums; white-space: nowrap; }
.cancel {
  height: var(--control-h); padding: 0 12px;
  border: 1px solid var(--color-border-strong); border-radius: 8px;
  background: var(--color-bg); color: var(--color-fg); font-size: 12px; cursor: pointer;
}
.cancel:hover { border-color: var(--color-danger); color: var(--color-danger); }
.status { grid-column: 1 / -1; margin: 0; font-size: 11px; color: var(--color-fg-muted); line-height: 1.35; }
</style>
```

- [ ] **Step 2: Typecheck**

Run: `npm run typecheck --workspace=frontend`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/components/reports/MissingPricesBanner.vue
git commit -m "feat(reports): MissingPricesBanner — above-tabs Pull all"
```

---

## Task 6: Mount filter bar + banner in `ReportsView`

Render the shared filter bar and banner above the tab strip.

**Files:**
- Modify: `frontend/src/views/ReportsView.vue`

- [ ] **Step 1: Wire the view**

Replace the `<script setup>` block of `frontend/src/views/ReportsView.vue` with:

```ts
import { ref, onMounted } from 'vue';
import { useWallets } from '@/composables/useWallets';
import TransactionExportCard from '@/components/reports/TransactionExportCard.vue';
import CapitalGainsCard from '@/components/reports/CapitalGainsCard.vue';
import ReportFilterBar from '@/components/reports/ReportFilterBar.vue';
import MissingPricesBanner from '@/components/reports/MissingPricesBanner.vue';

const { wallets, fetchAll } = useWallets();

type Tab = 'csv' | 'books';
const activeTab = ref<Tab>('csv');
// The Bookkeeping card runs a heavy full-history probe on mount — only mount it
// once the user first opens its tab, then keep it alive (v-show) for instant
// re-switching.
const booksMounted = ref(false);
function openBooks(): void {
  booksMounted.value = true;
  activeTab.value = 'books';
}

onMounted(() => { if (wallets.value.length === 0) fetchAll(); });
```

In the `<template>`, insert the bar + banner **between** `</header>` and `<div class="tabs">`:

```html
    </header>

    <ReportFilterBar :wallets="wallets" />
    <MissingPricesBanner />

    <div class="tabs" role="tablist">
```

- [ ] **Step 2: Typecheck**

Run: `npm run typecheck --workspace=frontend`
Expected: no errors.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/views/ReportsView.vue
git commit -m "feat(reports): mount shared filter bar + missing-prices banner above tabs"
```

---

## Task 7: `TransactionExportCard` — consume shared filters, drop own Wallets/Period + Pull all

The CSV card stops owning Wallets/Period selects and bulk pull. It reads the shared filters (for its caveats probe + download query) and keeps Format, the metric tiles, the detail table and per-row Pull price. Re-probes on `resolvedBump`.

**Files:**
- Modify: `frontend/src/components/reports/TransactionExportCard.vue`

- [ ] **Step 1: Read shared filters; remove local filter refs**

In `<script setup>`:

Add the import after the `usePriceBackfill` import (line 8):

```ts
import { useReportFilters } from '@/composables/useReportFilters';
```

Remove the now-shared local refs (lines 26-30):

```ts
const periodMode = ref<'year' | 'range'>('year');
const year = ref<number>(new Date().getFullYear() - 1);
const from = ref('');
const to = ref('');
const walletIds = ref<string[] | null>(null); // null = all
```

Replace the `usePriceBackfill()` destructure (line 23) — drop bulk-only members, keep per-row:

```ts
const { resolveStates, pullStatus, resolveOne: resolvePrice } = usePriceBackfill();
```

Add the shared filters + bump right after the `format` ref (keep `const format = ref<'koinly'>('koinly');`):

```ts
const { walletIds, periodMode, year, from, to, activeQuery, resolvedBump } = useReportFilters();
```

Delete the now-unused local `yearOptions` computed (lines 129-132) — the year picker now lives in `ReportFilterBar`.

- [ ] **Step 2: Simplify buildQuery to append onto the shared query**

Replace `buildQuery` (lines 135-145) with one that prepends `format` then appends the shared wallet/period query:

```ts
// Shared wallet/period come from the filter bar (activeQuery); only `format`
// is tab-specific here.
function buildQuery(extra: Record<string, string> = {}): string {
  const p = new URLSearchParams({ format: format.value, ...extra });
  const shared = activeQuery.value;
  const base = p.toString();
  return shared ? `${base}&${shared}` : base;
}
```

Replace the probe watcher (line 170) so it re-probes when the shared query changes:

```ts
watch([format, activeQuery], scheduleCaveatProbe);
// A banner Pull all (or any resolve) wrote prices — re-probe so the
// Missing-prices metric reflects the change.
watch(resolvedBump, scheduleCaveatProbe);
```

- [ ] **Step 3: Remove the card's own Pull all**

Delete the `pullAll` function (lines ~119-124) and the `resolvableRemaining` computed (line ~87). If `resolvableCount` (line ~82) becomes unused after Step 4's template edit, delete it too.

- [ ] **Step 4: Remove Wallets/Period from the template; trim the actions row**

In `<template>`, delete the Wallets `.ctl` block and the Period `.ctl` block from `.toolbar` (the `<div class="ctl">` containing `WalletMultiSelect` and the one containing the `.period`). Keep the Format `.ctl` and the `.download` button. The toolbar now holds Format + Download only.

Replace the `.metric-actions` block (lines ~280-296) with the no-bulk version:

```html
      <div class="metric-actions">
        <span v-if="caveatsLoading" class="refresh-dot" title="Refreshing…" aria-hidden="true"></span>
        <button class="caveats-toggle" type="button" @click="caveatsOpen = !caveatsOpen">
          {{ caveatsOpen ? 'Hide' : 'Show' }} details
        </button>
      </div>
```

Remove the now-unused imports `WalletMultiSelect` and `DateRangePicker` (lines 5-6) and their tooltips `WALLETS_TIP`, `PERIOD_TIP` (lines 12-13) — they moved to `ReportFilterBar`.

- [ ] **Step 5: Typecheck (catch leftover unused symbols)**

Run: `npm run typecheck --workspace=frontend`
Expected: no errors. Delete any symbol TS flags as unused (`pullingAll`, `cancelPullAll`, `pullAllPrices`, `resolvableRemaining`, `resolvableCount`, `WalletMultiSelect`, `DateRangePicker`, `WALLETS_TIP`, `PERIOD_TIP`, `yearOptions`). The dead CSS classes `.pull-all`, `.pulling-status`, `.pull-cancel`, `.pull-status-note`, `.period`, `.radio`, `.dr-wrap` can be removed for cleanliness.

- [ ] **Step 6: Frontend tests**

Run: `npm test --workspace=frontend`
Expected: all pass.

- [ ] **Step 7: Commit**

```bash
git add frontend/src/components/reports/TransactionExportCard.vue
git commit -m "refactor(reports): CSV card reads shared filters, drops own Wallets/Period + Pull all"
```

---

## Task 8: `CapitalGainsCard` — consume shared filters, drop own Wallets/Period

The gains card reads the shared filters and keeps Jurisdiction + Untracked toggles. Re-probes on `resolvedBump`. Detail tables keep per-row Pull price.

**Files:**
- Modify: `frontend/src/components/reports/CapitalGainsCard.vue`

- [ ] **Step 1: Read shared filters; remove local filter refs**

In `<script setup>`:

Add the import after the `CaveatDetailTable` import (line 9):

```ts
import { useReportFilters } from '@/composables/useReportFilters';
```

Remove the now-shared local refs (lines 19-23):

```ts
const periodMode = ref<'year' | 'range'>('year');
const year = ref<number>(new Date().getFullYear() - 1);
const from = ref('');
const to = ref('');
const walletIds = ref<string[] | null>(null); // null = all
```

Add the shared filters after `const format = ref<string>('us-8949');` (keep `format`, `untrackedOut`, `untrackedIn` local):

```ts
const { walletIds, periodMode, year, from, to, activeQuery, resolvedBump } = useReportFilters();
```

Delete the now-unused `yearOptions` computed (lines 38-41) — it moved to `ReportFilterBar`.

- [ ] **Step 2: Simplify buildQuery + watcher**

Replace `buildQuery` (lines 59-74) so format/untracked are local and wallet/period come from `activeQuery`:

```ts
// Tab-specific params (format + untracked policy) here; shared wallet/period
// come from the filter bar via activeQuery.
function buildQuery(extra: Record<string, string> = {}): string {
  const p = new URLSearchParams({
    format: format.value,
    untrackedOut: untrackedOut.value,
    untrackedIn: untrackedIn.value,
    ...extra,
  });
  const shared = activeQuery.value;
  const base = p.toString();
  return shared ? `${base}&${shared}` : base;
}
```

Replace the watcher (line 104):

```ts
watch([format, activeQuery, untrackedOut, untrackedIn], scheduleCaveatProbe);
// Banner Pull all wrote prices → recompute $0-basis / missing-proceeds.
watch(resolvedBump, scheduleCaveatProbe);
```

- [ ] **Step 3: Remove Wallets/Period from the template**

In `<template>`, inside `.row-primary`, delete the Wallets `.ctl` block (containing `WalletMultiSelect`) and the Period `.ctl` block (containing `.period`). Keep the Jurisdiction `.ctl` and the `.download` button. Untracked toggles stay in `.results` as-is.

Remove the now-unused imports `WalletMultiSelect`, `DateRangePicker` (lines 5-6) and the tooltips `WALLETS_TIP`, `PERIOD_TIP` (lines 47-48) — moved to `ReportFilterBar`.

- [ ] **Step 4: Typecheck (catch leftover unused symbols)**

Run: `npm run typecheck --workspace=frontend`
Expected: no errors. Delete anything flagged unused (`WalletMultiSelect`, `DateRangePicker`, `WALLETS_TIP`, `PERIOD_TIP`, `yearOptions`). Dead CSS (`.period`, `.radio`, `.dr-wrap`) may be removed.

- [ ] **Step 5: Frontend tests**

Run: `npm test --workspace=frontend`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/components/reports/CapitalGainsCard.vue
git commit -m "refactor(reports): gains card reads shared filters, drops own Wallets/Period"
```

---

## Task 9: `CaveatDetailTable` — bump shared resolved counter on pull

A resolve in the detail table should bump the shared counter so the banner count drops in step (in addition to the existing `emit('resolved')` the parent uses to re-probe).

**Files:**
- Modify: `frontend/src/components/reports/CaveatDetailTable.vue`

- [ ] **Step 1: Bump on resolve**

Add the import after the `usePriceBackfill` import (line 3):

```ts
import { useReportFilters } from '@/composables/useReportFilters';
```

Add after the `usePriceBackfill()` destructure (line 17):

```ts
const { bumpResolved } = useReportFilters();
```

Update `pull` (lines 32-36) and `pullAllResolvable` (lines 37-42):

```ts
async function pull(r: Row): Promise<void> {
  if (!r.txHash || !r.mint) return;
  await resolveOne(r.txHash, r.mint);
  bumpResolved();
  emit('resolved');
}
async function pullAllResolvable(): Promise<void> {
  const targets = props.rows.filter(rowResolvable).map((r) => ({ signature: r.txHash as string, mint: r.mint as string }));
  if (targets.length === 0) return;
  await pullAll(targets, () => bumpResolved());
  emit('resolved');
}
```

- [ ] **Step 2: Typecheck + tests**

Run: `npm run typecheck --workspace=frontend && npm test --workspace=frontend`
Expected: no errors, all tests pass.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/components/reports/CaveatDetailTable.vue
git commit -m "fix(reports): detail-table pulls bump shared counter so banner stays in sync"
```

---

## Task 10: Reset shared filter state on user switch

The `useReportFilters` singleton persists across the SPA lifetime; reset it on `auth.user.id` change like the other module-level singletons, so one account's filters don't leak into another's session.

**Files:**
- Modify: `frontend/src/components/layout/AppLayout.vue`

- [ ] **Step 1: Find the existing reset wiring**

Run: `grep -n "reset" frontend/src/components/layout/AppLayout.vue`
Expected: shows existing `.reset()` calls inside a `watch` on `auth.user?.id`.

- [ ] **Step 2: Add the reset call**

In `frontend/src/components/layout/AppLayout.vue` `<script setup>`, import alongside the other composables:

```ts
import { useReportFilters } from '@/composables/useReportFilters';
```

Destructure near the other singletons:

```ts
const { resetReportFilters } = useReportFilters();
```

Inside the existing `watch(() => auth.user?.id, ...)` callback that resets the other singletons, add (next to `useWallets().reset()` / `useSyncStatus().reset()`):

```ts
  resetReportFilters();
```

- [ ] **Step 3: Typecheck**

Run: `npm run typecheck --workspace=frontend`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/components/layout/AppLayout.vue
git commit -m "fix(reports): reset shared report filters on user switch"
```

---

## Task 11: Plain-language Untracked toggle labels

The Untracked IN/OUT toggles use cost-basis jargon (`Zero basis`, `Market value`, `Migrate`, `Dispose`). Relabel them by what they DO. The `value`s (`zero`/`fmv`/`migrate`/`dispose`) stay — only the visible `label` text and the surrounding wording change.

**Files:**
- Modify: `frontend/src/components/reports/CapitalGainsCard.vue`

- [ ] **Step 1: Relabel the IN toggle**

In `frontend/src/components/reports/CapitalGainsCard.vue` `<template>`, the Untracked IN `SegmentedToggle` (lines ~220-226). Replace its `:options` with action-phrased labels (keep the `value`s and `title`s):

```html
          <SegmentedToggle
            v-model="untrackedIn"
            :options="[
              { value: 'fmv', label: 'Use market price', title: 'Record cost basis = the asset\'s market price on the receipt date (treats it like a fresh buy). Recommended.' },
              { value: 'zero', label: 'Leave basis empty', title: 'Record $0 cost basis — conservative (maximizes the gain when later sold). The row is flagged so you can fill in the real basis.' },
            ]"
          />
```

Note: `fmv` is now listed FIRST so it reads as the default/primary option (matches the new default in Task 12).

- [ ] **Step 2: Relabel the OUT toggle**

The Untracked OUT `SegmentedToggle` (lines ~240-246). Replace its `:options`:

```html
          <SegmentedToggle
            v-model="untrackedOut"
            :options="[
              { value: 'migrate', label: 'Moving between my wallets', title: 'Not a sale: the lot leaves inventory with NO realized gain (you still own the funds, just elsewhere). Use when the destination is your own untracked wallet.' },
              { value: 'dispose', label: 'A real sale / disposal', title: 'Treat it as a normal taxable SALE at market value — realizes a capital gain/loss. Use when it really left your control.' },
            ]"
          />
```

- [ ] **Step 3: Typecheck**

Run: `npm run typecheck --workspace=frontend`
Expected: no errors.

- [ ] **Step 4: Commit**

```bash
git add frontend/src/components/reports/CapitalGainsCard.vue
git commit -m "ux(reports): plain-language Untracked IN/OUT toggle labels"
```

---

## Task 12: Default Untracked IN to Market value

Cost-basis-wise, valuing an internal receipt at its market price is the less-surprising default (a $0 basis silently maximizes the later gain). Flip the default; the backend default stays `zero` (conservative server-side), so the card must send `untrackedIn=fmv` explicitly — which it already does via `buildQuery`.

**Files:**
- Modify: `frontend/src/components/reports/CapitalGainsCard.vue`

- [ ] **Step 1: Change the default ref**

In `<script setup>`, the `untrackedIn` ref (line 25). Change its default from `'zero'` to `'fmv'`:

```ts
const untrackedIn = ref<'zero' | 'fmv'>('fmv');
```

(Leave `untrackedOut` defaulting to `'migrate'`.)

- [ ] **Step 2: Typecheck + tests**

Run: `npm run typecheck --workspace=frontend && npm test --workspace=frontend`
Expected: no errors, all pass.

- [ ] **Step 3: Commit**

```bash
git add frontend/src/components/reports/CapitalGainsCard.vue
git commit -m "ux(reports): default Untracked IN to market value"
```

---

## Task 13: Don't re-probe on an Untracked-OUT toggle; hint to pull prices on IN

Two related fixes:

**(a) No wasted probe on `untrackedOut`.** Switching Migrate ↔ Dispose changes only `migrated_out` caveats (and realized rows) — it does NOT change the `$0-basis` (`zero_basis`/`lot_underflow`) or `missing_proceeds` counts the card displays. So re-probing on `untrackedOut` reloads the same numbers. Keep `untrackedIn` in the watch (it DOES change `$0-basis`: with `fmv`, an internal receipt that lacks a price produces a `zero_basis` row), drop `untrackedOut`.

**(b) Pull-prices hint on the IN block.** With `fmv` as the default, unpriced internal receipts now show up as `$0-basis` rows that a price backfill would fix. Add a one-line hint under the IN metric pointing at the banner / details when there are resolvable rows.

**Files:**
- Modify: `frontend/src/components/reports/CapitalGainsCard.vue`

- [ ] **Step 1: Drop `untrackedOut` from the probe watcher**

In `<script setup>`, the watcher from Task 8 Step 2 currently reads:

```ts
watch([format, activeQuery, untrackedOut, untrackedIn], scheduleCaveatProbe);
```

Change it to exclude `untrackedOut` (it doesn't move the displayed counts):

```ts
// untrackedOut changes only migrated_out caveats / realized rows — NOT the
// $0-basis or missing-proceeds counts shown here — so it's left out of the
// probe deps. untrackedIn stays: fmv turns an unpriced internal receipt into a
// zero_basis row.
watch([format, activeQuery, untrackedIn], scheduleCaveatProbe);
```

- [ ] **Step 2: Add a resolvable-rows hint under the IN metric**

The server's `zeroBasis.sample` rows each carry `resolvable` (set in `cost-basis.ts`: `resolvable: !!leg.symbol?.trim()`). Add a computed that detects whether any sampled $0-basis row is price-resolvable:

In `<script setup>`, after the `zeroBasis`/`missingProceeds` refs (around line 29), add:

```ts
// Some $0-basis rows are just missing a price (an unpriced receipt under the
// market-value default) — those are fixable with a price backfill. Surface a
// hint pointing at the banner / detail Pull price.
const zeroBasisResolvable = computed(() => zeroBasis.value.sample.some((c) => (c as { resolvable?: boolean }).resolvable));
```

(`computed` is already imported on line 2.)

In `<template>`, inside the IN `.ut-block`, immediately after the `.ut-metric` div and before the `<CaveatDetailTable ...>` (around line 233), add:

```html
        <p v-if="zeroBasis.count > 0 && zeroBasisResolvable" class="ut-hint">
          Some of these are just missing a USD price — use <strong>Pull all</strong> above (or <em>View details</em>) to backfill and lower the count.
        </p>
```

- [ ] **Step 3: Add the hint style**

In `<style scoped>`, after the `.um-toggle:hover` rule (around line 355), add:

```css
.ut-hint { margin: 0; font-size: 11px; color: var(--color-fg-muted); line-height: 1.4; }
.ut-hint strong { color: var(--color-fg); font-weight: 600; }
```

- [ ] **Step 4: Typecheck + tests**

Run: `npm run typecheck --workspace=frontend && npm test --workspace=frontend`
Expected: no errors, all pass.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components/reports/CapitalGainsCard.vue
git commit -m "ux(reports): skip probe on Untracked-OUT toggle; hint price backfill on IN $0-basis"
```

---

## Task 14: Final verification

**Files:** none (verification only)

- [ ] **Step 1: Full typecheck**

Run: `npm run typecheck`
Expected: clean across all workspaces.

- [ ] **Step 2: Full test suite**

Run: `npm test --workspace=backend && npm test --workspace=frontend`
Expected: all green.

- [ ] **Step 3: Manual smoke (note for the user)**

Document that the user should: open Reports → the shared bar shows Wallets + Period once → pick a wallet/year and confirm BOTH tabs respect it → the banner shows the unpriced count for that selection → click "Pull all" → the banner count drops AND both cards' metrics re-probe (Missing prices on CSV; $0-basis / Missing proceeds on Bookkeeping). On Bookkeeping: confirm the IN/OUT toggles read in plain language, IN defaults to "Use market price", switching the OUT toggle does NOT trigger a refresh spinner, and the $0-basis IN block shows the "missing a USD price" hint when applicable.

- [ ] **Step 4: Review the diff before any push**

Run: `git log --oneline origin/master..HEAD`
Expected: the 13 feature commits from Tasks 1–13. Per project convention, do NOT push — wait for the user's explicit signal.
