# Dashboard Implementation Plan

**Goal:** Implement the Dashboard described in `docs/specs/2026-05-06-dashboard-design.md`: aggregate KPI strip, holdings/netflow chart, current-holdings table, and filter bar (range, wallet multi-select, asset multi-select).

**Architecture:** Two new GET endpoints under `/api/dashboard` powered by a new `services/dashboard.ts` aggregating directly over the existing `transfers` table (no migration). Live USD prices come from a new `fetchCurrent()` in `adapters/prices.ts` with a 5-minute in-memory TTL cache. Frontend uses Pinia + a new `stores/dashboard.ts`, ECharts via `vue-echarts`, and replaces the existing placeholder `views/DashboardView.vue`.

**Tech Stack:** TypeScript strict, Express + drizzle-orm + zod (backend); vitest + supertest + PGlite (backend tests); Vue 3 + Pinia + vue-echarts + happy-dom (frontend); npm workspaces; mini-PR auto-merge flow per `docs/context.md`.

---

## Workflow notes

- **Every task = its own mini-PR.** After commit, the engineer pushes, opens a PR with `gh pr create --fill`, then merges with `gh pr merge --merge --delete-branch` and `git checkout master && git pull --ff-only`. Direct push to `master` is sandbox-blocked.
- **Branch names:** task N uses `feat/dashboard-task-N-<short-slug>`.
- **Run from repo root** unless a step says otherwise.
- **Don't skip the failing-test step.** It's there to catch wrong assumptions before implementation.
- **Mints used in tests:**
  - Native SOL marker (Helius normalised): `So11111111111111111111111111111111111111111` (43 chars).
  - USDC: `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`.
  - USDT: `Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB`.
- **No DB migration.** If a task tempts you to add a column or table, stop and re-read the spec — the design avoids new schema by aggregating from `transfers`.

---

## File structure

### Created files
- `backend/src/services/dashboard.ts` — `getHoldings()` and `getTimeseries()`. Pure functions over Drizzle/db.
- `backend/src/routes/dashboard.ts` — Express router with two GETs, zod validation, ownership checks.
- `backend/tests/dashboard-holdings.test.ts` — service-level + endpoint integration tests for `/holdings`.
- `backend/tests/dashboard-timeseries.test.ts` — service-level tests for `/timeseries` (holdings + netflow).
- `backend/tests/prices-current.test.ts` — TTL cache tests for `fetchCurrent`.
- `frontend/src/stores/dashboard.ts` — Pinia store: filters (persisted), data, actions, reset.
- `frontend/src/components/common/WalletMultiSelect.vue` — wallet picker (dots + checkboxes).
- `frontend/src/components/common/AssetMultiSelect.vue` — asset picker (groups + search).
- `frontend/src/components/dashboard/KpiStrip.vue` — 4 KPI tiles.
- `frontend/src/components/dashboard/HoldingsTable.vue` — table of current holdings.
- `frontend/src/components/dashboard/HoldingsChart.vue` — ECharts wrapper.
- `frontend/src/components/dashboard/DashboardFilterBar.vue` — range tabs + selectors + metric tabs.
- `frontend/src/components/dashboard/__tests__/dashboard-store.test.ts` — store unit tests.
- `frontend/src/components/dashboard/__tests__/HoldingsTable.test.ts` — table behaviour tests.
- `frontend/src/components/dashboard/__tests__/KpiStrip.test.ts` — render tests.
- `frontend/src/lib/dashboard-defaults.ts` — default mints + stablecoin set + ECharts palette + helpers.

### Modified files
- `backend/src/adapters/prices.ts` — extend with `fetchCurrent()` + module-scoped TTL cache.
- `backend/src/app.ts` — mount `dashboardRoutes` under `/api/dashboard`.
- `frontend/src/types/api.ts` — add `Holding`, `HoldingsResponse`, `TimeseriesResponse`, `TimeseriesPoint`, `DashboardRange`, `DashboardMetric`, `DashboardMode`.
- `frontend/src/components/layout/AppLayout.vue` — call `useDashboardStore().reset()` on `auth.user.id` change (sibling to existing `categories.reset()`).
- `frontend/src/views/DashboardView.vue` — replace placeholder with the real page.
- `frontend/package.json` — add `echarts` and `vue-echarts`.
- `docs/business-logic.md` — section "Dashboard aggregation" (holdings reconstruction rules).
- `docs/architecture.md` — note the two new endpoints.
- `docs/journal.md` — entry on top.

---

## Task 1: Add `fetchCurrent` to the price adapter (with TTL cache + tests)

**Files:**
- Modify: `backend/src/adapters/prices.ts`
- Create: `backend/tests/prices-current.test.ts`

- [ ] **Step 1: Branch off master**

```bash
git checkout master && git pull --ff-only
git checkout -b feat/dashboard-task-1-prices-current
```

- [ ] **Step 2: Write the failing test**

Create `backend/tests/prices-current.test.ts`:

```ts
import { describe, it, expect, beforeEach } from 'vitest';
import { fetchCurrent, _resetCurrentPriceCacheForTests } from '../src/adapters/prices.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const SOL_MARKER = 'So11111111111111111111111111111111111111111';
const WSOL = 'So11111111111111111111111111111111111111112';

function makeFetch(coins: Record<string, { price: number; confidence?: number }>) {
  let calls = 0;
  const f = async (_url: string | URL): Promise<Response> => {
    calls++;
    return new Response(JSON.stringify({ coins }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { f: f as unknown as typeof fetch, get calls() { return calls; } };
}

beforeEach(() => _resetCurrentPriceCacheForTests());

describe('fetchCurrent', () => {
  it('returns prices for all mints when DefiLlama responds', async () => {
    const m = makeFetch({
      [`solana:${USDC}`]: { price: 1.0001, confidence: 0.99 },
      [`solana:${USDT}`]: { price: 0.9998, confidence: 0.99 },
    });
    const out = await fetchCurrent([USDC, USDT], { fetchImpl: m.f, now: () => 0 });
    expect(out.prices.get(USDC)).toBeCloseTo(1.0001);
    expect(out.prices.get(USDT)).toBeCloseTo(0.9998);
    expect(out.missing).toEqual([]);
  });

  it('maps native SOL marker to wSOL for the DefiLlama key', async () => {
    const m = makeFetch({ [`solana:${WSOL}`]: { price: 173.5, confidence: 0.99 } });
    const out = await fetchCurrent([SOL_MARKER], { fetchImpl: m.f, now: () => 0 });
    expect(out.prices.get(SOL_MARKER)).toBeCloseTo(173.5);
  });

  it('lists mints with no returned price under `missing`', async () => {
    const m = makeFetch({ [`solana:${USDC}`]: { price: 1, confidence: 0.99 } });
    const out = await fetchCurrent([USDC, USDT], { fetchImpl: m.f, now: () => 0 });
    expect(out.prices.get(USDC)).toBe(1);
    expect(out.missing).toEqual([USDT]);
  });

  it('drops low-confidence prices (<0.5) into `missing`', async () => {
    const m = makeFetch({ [`solana:${USDC}`]: { price: 1, confidence: 0.2 } });
    const out = await fetchCurrent([USDC], { fetchImpl: m.f, now: () => 0 });
    expect(out.prices.has(USDC)).toBe(false);
    expect(out.missing).toEqual([USDC]);
  });

  it('serves from cache within TTL and avoids a second network call', async () => {
    const m = makeFetch({ [`solana:${USDC}`]: { price: 1.23, confidence: 0.99 } });
    const t0 = 1_000_000;
    const r1 = await fetchCurrent([USDC], { fetchImpl: m.f, now: () => t0 });
    expect(r1.prices.get(USDC)).toBe(1.23);
    expect(m.calls).toBe(1);
    const r2 = await fetchCurrent([USDC], { fetchImpl: m.f, now: () => t0 + 60_000 });
    expect(r2.prices.get(USDC)).toBe(1.23);
    expect(m.calls).toBe(1); // still 1, served from cache
  });

  it('refetches after TTL expires', async () => {
    const m = makeFetch({ [`solana:${USDC}`]: { price: 1, confidence: 0.99 } });
    const t0 = 1_000_000;
    await fetchCurrent([USDC], { fetchImpl: m.f, now: () => t0 });
    await fetchCurrent([USDC], { fetchImpl: m.f, now: () => t0 + 6 * 60_000 });
    expect(m.calls).toBe(2);
  });

  it('returns empty result when fetch throws (network error)', async () => {
    const f = async () => { throw new Error('network'); };
    const out = await fetchCurrent([USDC], {
      fetchImpl: f as unknown as typeof fetch,
      now: () => 0,
    });
    expect(out.prices.size).toBe(0);
    expect(out.missing).toEqual([USDC]);
  });
});
```

- [ ] **Step 3: Run the test — expect FAIL**

```bash
npm test --workspace=backend -- tests/prices-current.test.ts
```
Expected: FAIL with `fetchCurrent is not exported` / `_resetCurrentPriceCacheForTests is not exported`.

- [ ] **Step 4: Extend `backend/src/adapters/prices.ts`**

Append to the bottom of the file:

```ts
// ─── Current-price cache (used by Dashboard) ────────────────────────────────

const CURRENT_TTL_MS = 5 * 60 * 1000;
const currentCache = new Map<string, { price: number; ts: number }>();

export interface FetchCurrentResult {
  prices: Map<string, number>;
  missing: string[];
}

export interface FetchCurrentOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  now?: () => number;
}

/**
 * Fetch latest USD prices for `mints` via DefiLlama coins/current.
 * Results cached for 5 minutes per (DefiLlama-keyed) mint. Native SOL
 * marker is mapped to wSOL for the lookup. Mints without a price returned
 * (or with confidence < 0.5) are reported in `missing`.
 */
export async function fetchCurrent(
  mints: readonly string[],
  opts: FetchCurrentOptions = {},
): Promise<FetchCurrentResult> {
  const now = opts.now ?? Date.now;
  const f = opts.fetchImpl ?? fetch;
  const base = opts.baseUrl ?? 'https://coins.llama.fi';
  const t = now();
  const prices = new Map<string, number>();
  const toFetchKeys = new Set<string>();
  const keyOf = (mint: string) => priceMint(mint);

  for (const m of mints) {
    const key = keyOf(m);
    const hit = currentCache.get(key);
    if (hit && t - hit.ts < CURRENT_TTL_MS) {
      prices.set(m, hit.price);
    } else {
      toFetchKeys.add(key);
    }
  }

  if (toFetchKeys.size > 0) {
    const arr = [...toFetchKeys];
    const CHUNK = 50;
    for (let i = 0; i < arr.length; i += CHUNK) {
      const slice = arr.slice(i, i + CHUNK);
      const url = `${base}/prices/current/${slice.map((m) => `solana:${m}`).join(',')}`;
      let res: Response;
      try {
        res = await f(url, { headers: { accept: 'application/json' } });
      } catch {
        continue;
      }
      if (!res.ok) continue;
      const json = (await res.json()) as DllamaResponse;
      for (const [k, val] of Object.entries(json.coins ?? {})) {
        if ((val.confidence ?? 1) < 0.5) continue;
        const mint = k.replace(/^solana:/, '');
        currentCache.set(mint, { price: val.price, ts: t });
      }
    }
    for (const m of mints) {
      if (prices.has(m)) continue;
      const cached = currentCache.get(keyOf(m));
      if (cached && t - cached.ts < CURRENT_TTL_MS) prices.set(m, cached.price);
    }
  }

  const missing = mints.filter((m) => !prices.has(m));
  return { prices, missing };
}

/** Internal: tests reset the in-memory cache between cases. */
export function _resetCurrentPriceCacheForTests(): void {
  currentCache.clear();
}
```

- [ ] **Step 5: Run the test — expect PASS**

```bash
npm test --workspace=backend -- tests/prices-current.test.ts
```
Expected: 7 passed.

- [ ] **Step 6: Typecheck**

```bash
npm run typecheck --workspace=backend
```
Expected: no errors.

- [ ] **Step 7: Commit, push, PR, merge**

```bash
git add backend/src/adapters/prices.ts backend/tests/prices-current.test.ts
git commit -m "feat(prices): add fetchCurrent with 5min TTL cache for dashboard

Adds adapters/prices.fetchCurrent — DefiLlama coins/current batched call
with module-scoped TTL cache. Maps native SOL marker to wSOL. Returns
{ prices: Map, missing: string[] }."
git push -u origin feat/dashboard-task-1-prices-current
gh pr create --fill
gh pr merge --merge --delete-branch
git checkout master && git pull --ff-only
```

---

## Task 2: Service `getHoldings()` + service-level test

**Files:**
- Create: `backend/src/services/dashboard.ts`
- Create: `backend/tests/dashboard-holdings.test.ts`

- [ ] **Step 1: Branch**

```bash
git checkout -b feat/dashboard-task-2-holdings-service
```

- [ ] **Step 2: Write the failing test**

Create `backend/tests/dashboard-holdings.test.ts`:

```ts
import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import { getHoldings } from '../src/services/dashboard.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const SOL = 'So11111111111111111111111111111111111111111';

let userId = '';
let walletA = '';
let walletB = '';

async function seed() {
  const db = getDb();
  const [u] = await db
    .insert(users)
    .values({ email: 'h@example.com', passwordHash: 'x' })
    .returning();
  userId = u!.id;
  const [a] = await db
    .insert(wallets)
    .values({ userId, address: 'AaaA', label: 'A', color: 'slate' })
    .returning();
  const [b] = await db
    .insert(wallets)
    .values({ userId, address: 'BbbB', label: 'B', color: 'amber' })
    .returning();
  walletA = a!.id;
  walletB = b!.id;
}

async function tx(over: Partial<typeof transfers.$inferInsert>) {
  await getDb().insert(transfers).values({
    userId,
    walletId: walletA,
    signature: `sig-${Math.random().toString(36).slice(2)}`,
    blockTime: new Date('2026-04-01T12:00:00Z'),
    direction: 'in',
    fromAddress: 'X',
    toAddress: 'Y',
    mint: USDC,
    symbol: 'USDC',
    amount: '100',
    amountRaw: '100000000',
    decimals: 6,
    type: 'TRANSFER',
    blockchain: 'solana',
    source: 'manual',
    ...over,
  });
}

beforeEach(async () => {
  await setupTestDb();
  await seed();
});

describe('getHoldings', () => {
  it('reconstructs balance per mint from in/out legs', async () => {
    await tx({ direction: 'in', amount: '100', mint: USDC });
    await tx({ direction: 'out', amount: '30', mint: USDC });
    await tx({ direction: 'in', amount: '500', mint: USDT, symbol: 'USDT' });
    const out = await getHoldings(userId);
    const usdc = out.holdings.find((h) => h.mint === USDC);
    const usdt = out.holdings.find((h) => h.mint === USDT);
    expect(Number(usdc!.balance)).toBeCloseTo(70);
    expect(Number(usdt!.balance)).toBeCloseTo(500);
  });

  it('aggregates across wallets and lists wallet ids per mint', async () => {
    await tx({ walletId: walletA, mint: USDC, amount: '40' });
    await tx({ walletId: walletB, mint: USDC, amount: '60' });
    const out = await getHoldings(userId);
    const usdc = out.holdings.find((h) => h.mint === USDC)!;
    expect(Number(usdc.balance)).toBeCloseTo(100);
    expect(usdc.walletIds.sort()).toEqual([walletA, walletB].sort());
  });

  it('respects walletIds filter', async () => {
    await tx({ walletId: walletA, mint: USDC, amount: '40' });
    await tx({ walletId: walletB, mint: USDC, amount: '60' });
    const out = await getHoldings(userId, [walletA]);
    const usdc = out.holdings.find((h) => h.mint === USDC)!;
    expect(Number(usdc.balance)).toBeCloseTo(40);
  });

  it('excludes spam, blocked, rent_overhead, and invisible legs', async () => {
    await tx({ mint: USDC, amount: '100' });
    await tx({ mint: USDC, amount: '1', isSpam: true });
    await tx({ mint: USDC, amount: '2', isBlocked: true });
    await tx({ mint: USDC, amount: '3', isRentOverhead: true });
    await tx({ mint: USDC, amount: '4', visible: false });
    const out = await getHoldings(userId);
    const usdc = out.holdings.find((h) => h.mint === USDC)!;
    expect(Number(usdc.balance)).toBeCloseTo(100);
  });

  it('drops mints with non-positive reconstructed balance', async () => {
    await tx({ mint: USDC, amount: '10', direction: 'in' });
    await tx({ mint: USDC, amount: '20', direction: 'out' });
    const out = await getHoldings(userId);
    expect(out.holdings.find((h) => h.mint === USDC)).toBeUndefined();
  });

  it('returns empty results for a brand-new user', async () => {
    const db = getDb();
    const [u2] = await db
      .insert(users)
      .values({ email: 'empty@example.com', passwordHash: 'x' })
      .returning();
    const out = await getHoldings(u2!.id);
    expect(out.holdings).toEqual([]);
    expect(out.totals.totalUsd).toBe(0);
    expect(out.totals.holdingsCount).toBe(0);
  });

  it('uses fetchCurrent prices for valueUsd and totalUsd, surfaces priceErrors', async () => {
    await tx({ mint: USDC, amount: '100' });
    await tx({ mint: SOL, symbol: 'SOL', amount: '2', decimals: 9 });
    const fakeFetch = async (url: string | URL): Promise<Response> => {
      // Only USDC priced, SOL deliberately omitted
      const json = {
        coins: { [`solana:${USDC}`]: { price: 1.0, confidence: 0.99 } },
      };
      return new Response(JSON.stringify(json), { status: 200 });
    };
    const out = await getHoldings(userId, undefined, {
      fetchImpl: fakeFetch as unknown as typeof fetch,
      now: () => 0,
    });
    const usdc = out.holdings.find((h) => h.mint === USDC)!;
    const sol = out.holdings.find((h) => h.mint === SOL)!;
    expect(usdc.priceUsd).toBe(1.0);
    expect(usdc.valueUsd).toBeCloseTo(100);
    expect(sol.priceUsd).toBeNull();
    expect(sol.valueUsd).toBeNull();
    expect(out.priceErrors).toEqual([SOL]);
    expect(out.totals.totalUsd).toBeCloseTo(100);
    expect(out.totals.holdingsCount).toBe(2);
  });
});
```

- [ ] **Step 3: Run the test — expect FAIL**

```bash
npm test --workspace=backend -- tests/dashboard-holdings.test.ts
```
Expected: FAIL with `getHoldings is not a function` (module not found).

- [ ] **Step 4: Create `backend/src/services/dashboard.ts`**

```ts
/**
 * Dashboard aggregation service.
 *
 * Reconstructs the user's current holdings and historical time series
 * directly from the `transfers` table — no separate snapshot store. Live
 * USD prices come from adapters/prices.fetchCurrent (5min TTL cache).
 */
import { sql, and, eq, inArray } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { transfers } from '../db/schema.js';
import {
  fetchCurrent,
  type FetchCurrentOptions,
} from '../adapters/prices.js';

export interface Holding {
  mint: string;
  symbol: string | null;
  decimals: number;
  balance: string;          // numeric, postgres precision preserved
  priceUsd: number | null;
  valueUsd: number | null;
  walletIds: string[];
}

export interface HoldingsResponse {
  holdings: Holding[];
  totals: { totalUsd: number; holdingsCount: number };
  priceErrors: string[];
  pricedAt: string;
}

/** Aggregation mask shared with /transfers default view. */
const visibleMask = and(
  eq(transfers.visible, true),
  eq(transfers.isSpam, false),
  eq(transfers.isBlocked, false),
  eq(transfers.isRentOverhead, false),
);

export async function getHoldings(
  userId: string,
  walletIds?: string[],
  priceOpts: FetchCurrentOptions = {},
): Promise<HoldingsResponse> {
  const db = getDb();

  const filters = [eq(transfers.userId, userId), visibleMask];
  if (walletIds && walletIds.length > 0) {
    filters.push(inArray(transfers.walletId, walletIds));
  } else if (walletIds && walletIds.length === 0) {
    // Explicit empty filter — return nothing.
    return {
      holdings: [],
      totals: { totalUsd: 0, holdingsCount: 0 },
      priceErrors: [],
      pricedAt: new Date().toISOString(),
    };
  }

  // Pick a representative symbol/decimals per mint (most recent occurrence).
  const rows = await db
    .select({
      mint: transfers.mint,
      symbol: sql<string | null>`(array_agg(${transfers.symbol} ORDER BY ${transfers.blockTime} DESC) FILTER (WHERE ${transfers.symbol} IS NOT NULL))[1]`,
      decimals: sql<number>`MAX(${transfers.decimals})`,
      balance: sql<string>`SUM(${transfers.amount} * CASE ${transfers.direction} WHEN 'in' THEN 1 ELSE -1 END)::text`,
      walletIds: sql<string[]>`array_agg(DISTINCT ${transfers.walletId}::text)`,
    })
    .from(transfers)
    .where(and(...filters))
    .groupBy(transfers.mint)
    .having(
      sql`SUM(${transfers.amount} * CASE ${transfers.direction} WHEN 'in' THEN 1 ELSE -1 END) > 0`,
    );

  const mints = rows.map((r) => r.mint);
  const { prices, missing } = await fetchCurrent(mints, priceOpts);

  let totalUsd = 0;
  const holdings: Holding[] = rows.map((r) => {
    const price = prices.get(r.mint) ?? null;
    const valueUsd = price !== null ? Number(r.balance) * price : null;
    if (valueUsd !== null) totalUsd += valueUsd;
    return {
      mint: r.mint,
      symbol: r.symbol,
      decimals: r.decimals,
      balance: r.balance,
      priceUsd: price,
      valueUsd,
      walletIds: r.walletIds,
    };
  });

  holdings.sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1));

  return {
    holdings,
    totals: { totalUsd, holdingsCount: holdings.length },
    priceErrors: missing,
    pricedAt: new Date().toISOString(),
  };
}
```

- [ ] **Step 5: Run the test — expect PASS**

```bash
npm test --workspace=backend -- tests/dashboard-holdings.test.ts
```
Expected: 7 passed.

- [ ] **Step 6: Typecheck**

```bash
npm run typecheck --workspace=backend
```
Expected: no errors.

- [ ] **Step 7: Commit, push, PR, merge**

```bash
git add backend/src/services/dashboard.ts backend/tests/dashboard-holdings.test.ts
git commit -m "feat(dashboard): add getHoldings service

Aggregates current per-mint balance from transfers (excluding spam,
blocked, rent_overhead, invisible). Joins with adapters/prices.fetchCurrent
for USD valuation; mints without a fresh price are reported in priceErrors."
git push -u origin feat/dashboard-task-2-holdings-service
gh pr create --fill
gh pr merge --merge --delete-branch
git checkout master && git pull --ff-only
```

---

## Task 3: Service `getTimeseries()` for `metric=holdings`

**Files:**
- Modify: `backend/src/services/dashboard.ts`
- Create: `backend/tests/dashboard-timeseries.test.ts`

- [ ] **Step 1: Branch**

```bash
git checkout -b feat/dashboard-task-3-timeseries-holdings
```

- [ ] **Step 2: Write the failing test**

Create `backend/tests/dashboard-timeseries.test.ts`:

```ts
import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb } from './helpers/test-db.js';
import { getDb } from '../src/db/db.js';
import { users, wallets, transfers } from '../src/db/schema.js';
import { getTimeseries } from '../src/services/dashboard.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

let userId = '';
let walletId = '';

async function seedUser() {
  const db = getDb();
  const [u] = await db
    .insert(users)
    .values({ email: 'ts@example.com', passwordHash: 'x' })
    .returning();
  userId = u!.id;
  const [w] = await db
    .insert(wallets)
    .values({ userId, address: 'A', label: 'A', color: 'slate' })
    .returning();
  walletId = w!.id;
}

async function tx(amount: string, direction: 'in' | 'out', when: string, priceUsd?: string) {
  await getDb().insert(transfers).values({
    userId,
    walletId,
    signature: `sig-${Math.random().toString(36).slice(2)}`,
    blockTime: new Date(when),
    direction,
    fromAddress: 'X',
    toAddress: 'Y',
    mint: USDC,
    symbol: 'USDC',
    amount,
    amountRaw: amount,
    decimals: 6,
    type: 'TRANSFER',
    priceUsd: priceUsd ?? null,
    blockchain: 'solana',
    source: 'manual',
  });
}

beforeEach(async () => {
  await setupTestDb();
  await seedUser();
});

describe('getTimeseries (metric=holdings)', () => {
  it('returns cumulative balance points per bucket', async () => {
    await tx('10', 'in',  '2026-04-01T10:00:00Z', '1.00');
    await tx('3',  'out', '2026-04-02T10:00:00Z', '1.00');
    await tx('5',  'in',  '2026-04-03T10:00:00Z', '1.00');
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-04T00:00:00Z'),
    });
    const series = r.series.find((s) => s.mint === USDC)!;
    const balances = series.points.map((p) => Number(p.units));
    expect(balances).toEqual([10, 7, 12]);
    expect(r.granularity).toBe('day');
  });

  it('honours opening balance for short ranges', async () => {
    await tx('100', 'in', '2026-01-01T00:00:00Z', '1.00');     // pre-range
    await tx('5',   'in', '2026-04-02T00:00:00Z', '1.00');     // in range
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-03T00:00:00Z'),
    });
    const series = r.series.find((s) => s.mint === USDC)!;
    // Last bucket should reflect opening (100) + flow in range (5) = 105.
    expect(Number(series.points.at(-1)!.units)).toBeCloseTo(105);
  });

  it('chooses granularity by range', async () => {
    const cases: Array<['30D'|'3M'|'9M'|'1Y'|'ALL', 'day'|'week'|'month']> = [
      ['30D', 'day'], ['3M', 'day'], ['9M', 'week'], ['1Y', 'week'], ['ALL', 'month'],
    ];
    for (const [range, expected] of cases) {
      const r = await getTimeseries(userId, {
        metric: 'holdings',
        range,
        mints: [USDC],
        now: new Date('2026-04-01T00:00:00Z'),
      });
      expect(r.granularity, `range=${range}`).toBe(expected);
    }
  });

  it('multiplies units × last-observed price for valueUsd, with carry-forward', async () => {
    await tx('10', 'in', '2026-04-01T10:00:00Z', '2.00'); // bucket #1
    await tx('5',  'in', '2026-04-02T10:00:00Z');          // bucket #2, no price → carry 2.00
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-03T00:00:00Z'),
    });
    const series = r.series.find((s) => s.mint === USDC)!;
    expect(series.points[0]!.usd).toBeCloseTo(20);   // 10 × 2.00
    expect(series.points[1]!.usd).toBeCloseTo(30);   // 15 × 2.00 (carry)
  });

  it('returns startUsd, endUsd, deltaUsd, deltaPct in totals', async () => {
    await tx('10', 'in', '2026-04-01T10:00:00Z', '2.00');
    await tx('10', 'in', '2026-04-02T10:00:00Z', '2.00');
    const r = await getTimeseries(userId, {
      metric: 'holdings',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-03T00:00:00Z'),
    });
    expect(r.totals.startUsd).toBeCloseTo(20);
    expect(r.totals.endUsd).toBeCloseTo(40);
    expect(r.totals.deltaUsd).toBeCloseTo(20);
    expect(r.totals.deltaPct).toBeCloseTo(100);
  });
});
```

- [ ] **Step 3: Run the test — expect FAIL**

```bash
npm test --workspace=backend -- tests/dashboard-timeseries.test.ts
```
Expected: FAIL — `getTimeseries is not a function`.

- [ ] **Step 4: Add `getTimeseries` (holdings only) to `backend/src/services/dashboard.ts`**

Append to `backend/src/services/dashboard.ts`:

```ts
// ─── Time series ────────────────────────────────────────────────────────────

export type DashboardRange = '30D' | '3M' | '9M' | '1Y' | 'ALL';
export type DashboardMetric = 'holdings' | 'netflow';
export type DashboardGranularity = 'day' | 'week' | 'month';

export interface TimeseriesPoint {
  t: string;
  units: string;
  usd: number | null;
}

export interface TimeseriesSeries {
  mint: string;
  symbol: string | null;
  points: TimeseriesPoint[];
}

export interface TimeseriesResponse {
  metric: DashboardMetric;
  granularity: DashboardGranularity;
  range: { from: string; to: string };
  series: TimeseriesSeries[];
  totals: { startUsd: number; endUsd: number; deltaUsd: number; deltaPct: number };
}

export interface GetTimeseriesParams {
  metric: DashboardMetric;
  range: DashboardRange;
  walletIds?: string[];
  mints?: string[];
  /** Test seam — defaults to `new Date()`. */
  now?: Date;
}

export function granularityFor(range: DashboardRange): DashboardGranularity {
  switch (range) {
    case '30D': return 'day';
    case '3M':  return 'day';
    case '9M':  return 'week';
    case '1Y':  return 'week';
    case 'ALL': return 'month';
  }
}

function rangeStart(range: DashboardRange, now: Date): Date | null {
  if (range === 'ALL') return null;
  const out = new Date(now);
  switch (range) {
    case '30D': out.setUTCDate(out.getUTCDate() - 30); break;
    case '3M':  out.setUTCMonth(out.getUTCMonth() - 3); break;
    case '9M':  out.setUTCMonth(out.getUTCMonth() - 9); break;
    case '1Y':  out.setUTCFullYear(out.getUTCFullYear() - 1); break;
  }
  return out;
}

export async function getTimeseries(
  userId: string,
  params: GetTimeseriesParams,
): Promise<TimeseriesResponse> {
  const db = getDb();
  const now = params.now ?? new Date();
  const granularity = granularityFor(params.range);
  const start = rangeStart(params.range, now);

  const baseFilters = [eq(transfers.userId, userId), visibleMask];
  if (params.walletIds && params.walletIds.length > 0) {
    baseFilters.push(inArray(transfers.walletId, params.walletIds));
  }
  if (params.mints && params.mints.length > 0) {
    baseFilters.push(inArray(transfers.mint, params.mints));
  }

  const truncSql = sql.raw(`'${granularity}'`);

  // Bucketed flows in range.
  const inRangeFilters = [...baseFilters];
  if (start) inRangeFilters.push(sql`${transfers.blockTime} >= ${start}`);
  inRangeFilters.push(sql`${transfers.blockTime} <= ${now}`);

  const flowRows = await db
    .select({
      bucket: sql<Date>`date_trunc(${truncSql}, ${transfers.blockTime})`,
      mint: transfers.mint,
      symbol: sql<string | null>`(array_agg(${transfers.symbol} ORDER BY ${transfers.blockTime} DESC) FILTER (WHERE ${transfers.symbol} IS NOT NULL))[1]`,
      delta: sql<string>`SUM(${transfers.amount} * CASE ${transfers.direction} WHEN 'in' THEN 1 ELSE -1 END)::text`,
      lastPrice: sql<string | null>`(array_agg(${transfers.priceUsd} ORDER BY ${transfers.blockTime} DESC) FILTER (WHERE ${transfers.priceUsd} IS NOT NULL))[1]`,
    })
    .from(transfers)
    .where(and(...inRangeFilters))
    .groupBy(sql`1`, transfers.mint)
    .orderBy(sql`1`);

  // Opening balances per mint (for absolute holdings line in short ranges).
  const openingByMint = new Map<string, number>();
  if (start) {
    const openingFilters = [...baseFilters, sql`${transfers.blockTime} < ${start}`];
    const openingRows = await db
      .select({
        mint: transfers.mint,
        balance: sql<string>`SUM(${transfers.amount} * CASE ${transfers.direction} WHEN 'in' THEN 1 ELSE -1 END)::text`,
      })
      .from(transfers)
      .where(and(...openingFilters))
      .groupBy(transfers.mint);
    for (const r of openingRows) openingByMint.set(r.mint, Number(r.balance));
  }

  // Group flows by mint, build cumulative units + USD with carry-forward price.
  const seriesByMint = new Map<string, { symbol: string | null; rows: typeof flowRows }>();
  for (const r of flowRows) {
    const entry = seriesByMint.get(r.mint) ?? { symbol: r.symbol, rows: [] as typeof flowRows };
    entry.symbol ??= r.symbol;
    entry.rows.push(r);
    seriesByMint.set(r.mint, entry);
  }

  const series: TimeseriesSeries[] = [];
  for (const [mint, entry] of seriesByMint) {
    let running = openingByMint.get(mint) ?? 0;
    let lastPrice: number | null = null;
    const points: TimeseriesPoint[] = [];
    for (const r of entry.rows) {
      running += Number(r.delta);
      if (r.lastPrice !== null) lastPrice = Number(r.lastPrice);
      const usd = lastPrice !== null ? running * lastPrice : null;
      points.push({
        t: new Date(r.bucket).toISOString(),
        units: String(running),
        usd,
      });
    }
    series.push({ mint, symbol: entry.symbol, points });
  }

  // Compute totals across all series at first/last shared moments.
  const sumUsd = (atIndex: 'first' | 'last') => {
    let total = 0;
    for (const s of series) {
      const p = atIndex === 'first' ? s.points[0] : s.points.at(-1);
      if (p?.usd != null) total += p.usd;
    }
    return total;
  };
  const startUsd = sumUsd('first');
  const endUsd = sumUsd('last');
  const deltaUsd = endUsd - startUsd;
  const deltaPct = startUsd === 0 ? 0 : (deltaUsd / startUsd) * 100;

  // Determine response range.
  const fromIso = start ? start.toISOString()
    : (flowRows[0]?.bucket ? new Date(flowRows[0].bucket).toISOString() : now.toISOString());

  return {
    metric: params.metric,
    granularity,
    range: { from: fromIso, to: now.toISOString() },
    series,
    totals: { startUsd, endUsd, deltaUsd, deltaPct },
  };
}
```

- [ ] **Step 5: Run the test — expect PASS**

```bash
npm test --workspace=backend -- tests/dashboard-timeseries.test.ts
```
Expected: 5 passed.

- [ ] **Step 6: Typecheck**

```bash
npm run typecheck --workspace=backend
```
Expected: no errors.

- [ ] **Step 7: Commit, push, PR, merge**

```bash
git add backend/src/services/dashboard.ts backend/tests/dashboard-timeseries.test.ts
git commit -m "feat(dashboard): add getTimeseries (holdings metric)

Bucketises transfers by date_trunc(granularity, block_time), computes
cumulative units per mint with opening balance for short ranges, and
multiplies by last-observed historical price (carry-forward). Granularity:
day / week / month based on range. Returns startUsd, endUsd, deltaUsd,
deltaPct in totals."
git push -u origin feat/dashboard-task-3-timeseries-holdings
gh pr create --fill
gh pr merge --merge --delete-branch
git checkout master && git pull --ff-only
```

---

## Task 4: Add `metric=netflow` branch + tests

**Files:**
- Modify: `backend/src/services/dashboard.ts`
- Modify: `backend/tests/dashboard-timeseries.test.ts`

- [ ] **Step 1: Branch**

```bash
git checkout -b feat/dashboard-task-4-netflow
```

- [ ] **Step 2: Append failing tests** at the bottom of `backend/tests/dashboard-timeseries.test.ts` (inside a new `describe`):

```ts
describe('getTimeseries (metric=netflow)', () => {
  it('returns signed bucket deltas (positive on inflow, negative on outflow)', async () => {
    await tx('10', 'in',  '2026-04-01T10:00:00Z', '1.00');
    await tx('4',  'out', '2026-04-02T10:00:00Z', '1.00');
    const r = await getTimeseries(userId, {
      metric: 'netflow',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-03T00:00:00Z'),
    });
    const points = r.series.find((s) => s.mint === USDC)!.points;
    expect(Number(points[0]!.units)).toBeCloseTo(10);
    expect(Number(points[1]!.units)).toBeCloseTo(-4);
    expect(points[0]!.usd).toBeCloseTo(10);
    expect(points[1]!.usd).toBeCloseTo(-4);
  });

  it('does not apply opening balance to netflow points', async () => {
    await tx('100', 'in', '2026-01-01T00:00:00Z', '1.00'); // pre-range
    await tx('5',   'in', '2026-04-02T00:00:00Z', '1.00');
    const r = await getTimeseries(userId, {
      metric: 'netflow',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-03T00:00:00Z'),
    });
    const points = r.series.find((s) => s.mint === USDC)!.points;
    expect(Number(points.at(-1)!.units)).toBeCloseTo(5);
  });

  it('skips USD when transfer has no priceUsd', async () => {
    await tx('10', 'in', '2026-04-01T10:00:00Z'); // no price
    const r = await getTimeseries(userId, {
      metric: 'netflow',
      range: '30D',
      mints: [USDC],
      now: new Date('2026-04-02T00:00:00Z'),
    });
    const point = r.series.find((s) => s.mint === USDC)!.points[0]!;
    expect(Number(point.units)).toBe(10);
    expect(point.usd).toBeNull();
  });
});
```

- [ ] **Step 3: Run the test — expect FAIL**

```bash
npm test --workspace=backend -- tests/dashboard-timeseries.test.ts
```
Expected: 3 new tests fail (existing 5 still pass).

- [ ] **Step 4: Branch on `params.metric` inside `getTimeseries`**

In `backend/src/services/dashboard.ts`, replace the body of `getTimeseries` with:

```ts
export async function getTimeseries(
  userId: string,
  params: GetTimeseriesParams,
): Promise<TimeseriesResponse> {
  const db = getDb();
  const now = params.now ?? new Date();
  const granularity = granularityFor(params.range);
  const start = rangeStart(params.range, now);

  const baseFilters = [eq(transfers.userId, userId), visibleMask];
  if (params.walletIds && params.walletIds.length > 0) {
    baseFilters.push(inArray(transfers.walletId, params.walletIds));
  }
  if (params.mints && params.mints.length > 0) {
    baseFilters.push(inArray(transfers.mint, params.mints));
  }

  const truncSql = sql.raw(`'${granularity}'`);

  const inRangeFilters = [...baseFilters];
  if (start) inRangeFilters.push(sql`${transfers.blockTime} >= ${start}`);
  inRangeFilters.push(sql`${transfers.blockTime} <= ${now}`);

  const flowRows = await db
    .select({
      bucket: sql<Date>`date_trunc(${truncSql}, ${transfers.blockTime})`,
      mint: transfers.mint,
      symbol: sql<string | null>`(array_agg(${transfers.symbol} ORDER BY ${transfers.blockTime} DESC) FILTER (WHERE ${transfers.symbol} IS NOT NULL))[1]`,
      delta: sql<string>`SUM(${transfers.amount} * CASE ${transfers.direction} WHEN 'in' THEN 1 ELSE -1 END)::text`,
      lastPrice: sql<string | null>`(array_agg(${transfers.priceUsd} ORDER BY ${transfers.blockTime} DESC) FILTER (WHERE ${transfers.priceUsd} IS NOT NULL))[1]`,
      flowUsd: sql<string | null>`SUM(${transfers.amount} * ${transfers.priceUsd} * CASE ${transfers.direction} WHEN 'in' THEN 1 ELSE -1 END)::text`,
    })
    .from(transfers)
    .where(and(...inRangeFilters))
    .groupBy(sql`1`, transfers.mint)
    .orderBy(sql`1`);

  // Opening balances only used by the holdings metric.
  const openingByMint = new Map<string, number>();
  if (params.metric === 'holdings' && start) {
    const openingFilters = [...baseFilters, sql`${transfers.blockTime} < ${start}`];
    const openingRows = await db
      .select({
        mint: transfers.mint,
        balance: sql<string>`SUM(${transfers.amount} * CASE ${transfers.direction} WHEN 'in' THEN 1 ELSE -1 END)::text`,
      })
      .from(transfers)
      .where(and(...openingFilters))
      .groupBy(transfers.mint);
    for (const r of openingRows) openingByMint.set(r.mint, Number(r.balance));
  }

  const seriesByMint = new Map<string, { symbol: string | null; rows: typeof flowRows }>();
  for (const r of flowRows) {
    const entry = seriesByMint.get(r.mint) ?? { symbol: r.symbol, rows: [] as typeof flowRows };
    entry.symbol ??= r.symbol;
    entry.rows.push(r);
    seriesByMint.set(r.mint, entry);
  }

  const series: TimeseriesSeries[] = [];
  for (const [mint, entry] of seriesByMint) {
    if (params.metric === 'holdings') {
      let running = openingByMint.get(mint) ?? 0;
      let lastPrice: number | null = null;
      const points: TimeseriesPoint[] = [];
      for (const r of entry.rows) {
        running += Number(r.delta);
        if (r.lastPrice !== null) lastPrice = Number(r.lastPrice);
        const usd = lastPrice !== null ? running * lastPrice : null;
        points.push({ t: new Date(r.bucket).toISOString(), units: String(running), usd });
      }
      series.push({ mint, symbol: entry.symbol, points });
    } else {
      const points: TimeseriesPoint[] = entry.rows.map((r) => ({
        t: new Date(r.bucket).toISOString(),
        units: r.delta,
        usd: r.flowUsd === null ? null : Number(r.flowUsd),
      }));
      series.push({ mint, symbol: entry.symbol, points });
    }
  }

  const sumUsd = (atIndex: 'first' | 'last') => {
    let total = 0;
    for (const s of series) {
      const p = atIndex === 'first' ? s.points[0] : s.points.at(-1);
      if (p?.usd != null) total += p.usd;
    }
    return total;
  };
  const startUsd = sumUsd('first');
  const endUsd = sumUsd('last');
  const deltaUsd = endUsd - startUsd;
  const deltaPct = startUsd === 0 ? 0 : (deltaUsd / startUsd) * 100;

  const fromIso = start ? start.toISOString()
    : (flowRows[0]?.bucket ? new Date(flowRows[0].bucket).toISOString() : now.toISOString());

  return {
    metric: params.metric,
    granularity,
    range: { from: fromIso, to: now.toISOString() },
    series,
    totals: { startUsd, endUsd, deltaUsd, deltaPct },
  };
}
```

- [ ] **Step 5: Run all dashboard tests — expect PASS**

```bash
npm test --workspace=backend -- tests/dashboard-timeseries.test.ts tests/dashboard-holdings.test.ts
```
Expected: 11 passed total (8 timeseries + 7 holdings — wait, holdings stays 7 — total 15).

- [ ] **Step 6: Commit, push, PR, merge**

```bash
git add backend/src/services/dashboard.ts backend/tests/dashboard-timeseries.test.ts
git commit -m "feat(dashboard): add netflow metric to getTimeseries

For metric=netflow, points carry per-bucket signed delta in units and
SUM(amount × priceUsd × sign) in USD; opening balance is not applied. USD
is null when no transfer in the bucket carries a price."
git push -u origin feat/dashboard-task-4-netflow
gh pr create --fill
gh pr merge --merge --delete-branch
git checkout master && git pull --ff-only
```

---

## Task 5: Routes `/api/dashboard/holdings` and `/api/dashboard/timeseries` + integration tests

**Files:**
- Create: `backend/src/routes/dashboard.ts`
- Modify: `backend/src/app.ts`
- Modify: `backend/tests/dashboard-holdings.test.ts` (append integration block)

- [ ] **Step 1: Branch**

```bash
git checkout -b feat/dashboard-task-5-routes
```

- [ ] **Step 2: Write the failing test — append to `backend/tests/dashboard-holdings.test.ts`**

Add at the end of the file:

```ts
import request from 'supertest';
import { createApp } from '../src/app.js';
import { signToken } from '../src/middleware/auth.js';

describe('GET /api/dashboard/holdings', () => {
  it('returns 401 without a token', async () => {
    const app = createApp();
    const res = await request(app).get('/api/dashboard/holdings');
    expect(res.status).toBe(401);
  });

  it('returns holdings for the authenticated user', async () => {
    await tx({ mint: USDC, amount: '50' });
    const app = createApp();
    const token = signToken({ userId, email: 'h@example.com' });
    const res = await request(app)
      .get('/api/dashboard/holdings')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.holdings).toBeInstanceOf(Array);
    const usdc = res.body.holdings.find((h: { mint: string }) => h.mint === USDC);
    expect(Number(usdc.balance)).toBeCloseTo(50);
  });

  it('rejects walletIds the user does not own with 403', async () => {
    const app = createApp();
    const token = signToken({ userId, email: 'h@example.com' });
    const res = await request(app)
      .get('/api/dashboard/holdings')
      .query({ walletIds: '00000000-0000-0000-0000-000000000000' })
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });
});

describe('GET /api/dashboard/timeseries', () => {
  it('rejects an invalid range with 400', async () => {
    const app = createApp();
    const token = signToken({ userId, email: 'h@example.com' });
    const res = await request(app)
      .get('/api/dashboard/timeseries')
      .query({ metric: 'holdings', range: 'BOGUS' })
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
  });

  it('returns the series shape for holdings', async () => {
    await tx({ mint: USDC, amount: '10' });
    const app = createApp();
    const token = signToken({ userId, email: 'h@example.com' });
    const res = await request(app)
      .get('/api/dashboard/timeseries')
      .query({ metric: 'holdings', range: '30D', mints: USDC })
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.granularity).toBe('day');
    expect(res.body.metric).toBe('holdings');
    expect(Array.isArray(res.body.series)).toBe(true);
  });
});
```

- [ ] **Step 3: Run the test — expect FAIL**

```bash
npm test --workspace=backend -- tests/dashboard-holdings.test.ts
```
Expected: FAIL on integration block (404 on `/api/dashboard/holdings`).

- [ ] **Step 4: Create `backend/src/routes/dashboard.ts`**

```ts
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { eq, and, inArray } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { wallets } from '../db/schema.js';
import {
  getHoldings,
  getTimeseries,
  type DashboardRange,
  type DashboardMetric,
} from '../services/dashboard.js';

const router = Router();

const csv = z
  .string()
  .optional()
  .transform((v) => (v && v.length > 0 ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined));

const uuidArrayCsv = csv.pipe(z.array(z.string().uuid()).optional());
const mintArrayCsv = csv.pipe(z.array(z.string().min(32).max(80)).optional());

const holdingsQuery = z.object({
  walletIds: uuidArrayCsv,
});

const timeseriesQuery = z.object({
  metric: z.enum(['holdings', 'netflow']),
  range: z.enum(['30D', '3M', '9M', '1Y', 'ALL']),
  walletIds: uuidArrayCsv,
  mints: mintArrayCsv,
});

async function assertOwnsWallets(userId: string, ids: string[]): Promise<boolean> {
  if (ids.length === 0) return true;
  const rows = await getDb()
    .select({ id: wallets.id })
    .from(wallets)
    .where(and(eq(wallets.userId, userId), inArray(wallets.id, ids)));
  return rows.length === ids.length;
}

router.get('/holdings', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const parsed = holdingsQuery.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  const ids = parsed.data.walletIds ?? [];
  if (ids.length > 0 && !(await assertOwnsWallets(userId, ids))) {
    res.status(403).json({ error: 'walletIds include wallets you do not own' });
    return;
  }
  const out = await getHoldings(userId, ids.length > 0 ? ids : undefined);
  res.json(out);
});

router.get('/timeseries', async (req: Request, res: Response) => {
  const userId = req.auth!.userId;
  const parsed = timeseriesQuery.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: 'Validation failed', details: parsed.error.errors });
    return;
  }
  const { metric, range, walletIds = [], mints } = parsed.data;
  if (walletIds.length > 0 && !(await assertOwnsWallets(userId, walletIds))) {
    res.status(403).json({ error: 'walletIds include wallets you do not own' });
    return;
  }
  const out = await getTimeseries(userId, {
    metric: metric as DashboardMetric,
    range: range as DashboardRange,
    walletIds: walletIds.length > 0 ? walletIds : undefined,
    mints,
  });
  res.json(out);
});

export default router;
```

- [ ] **Step 5: Mount the router in `backend/src/app.ts`**

After the `import backupRoutes` line, add:

```ts
import dashboardRoutes from './routes/dashboard.js';
```

After the `app.use('/api/backup', authMiddleware, backupRoutes);` line, add:

```ts
  app.use('/api/dashboard', authMiddleware, dashboardRoutes);
```

- [ ] **Step 6: Run the integration tests — expect PASS**

```bash
npm test --workspace=backend -- tests/dashboard-holdings.test.ts
```
Expected: 10 passed (7 service-level + 3 endpoint + 2 timeseries endpoint = check exact count, all green).

- [ ] **Step 7: Typecheck**

```bash
npm run typecheck --workspace=backend
```
Expected: no errors.

- [ ] **Step 8: Commit, push, PR, merge**

```bash
git add backend/src/routes/dashboard.ts backend/src/app.ts backend/tests/dashboard-holdings.test.ts
git commit -m "feat(api): add /api/dashboard/{holdings,timeseries} endpoints

GET /holdings — wallet-aware current snapshot. GET /timeseries — metric ∈
{holdings, netflow}, range ∈ {30D, 3M, 9M, 1Y, ALL}. Both verify wallet
ownership before any aggregation; 403 on mismatch. CSV-coded multi-value
query params."
git push -u origin feat/dashboard-task-5-routes
gh pr create --fill
gh pr merge --merge --delete-branch
git checkout master && git pull --ff-only
```

---

## Task 6: Frontend types + ECharts dependencies

**Files:**
- Modify: `frontend/src/types/api.ts`
- Modify: `frontend/package.json`
- Create: `frontend/src/lib/dashboard-defaults.ts`

- [ ] **Step 1: Branch**

```bash
git checkout -b feat/dashboard-task-6-frontend-types
```

- [ ] **Step 2: Install ECharts**

```bash
npm install --workspace=frontend echarts@^5 vue-echarts@^7
```

Verify the resulting versions in `frontend/package.json` look like `"echarts": "^5..."` and `"vue-echarts": "^7..."`.

- [ ] **Step 3: Add types to `frontend/src/types/api.ts`**

Append to `frontend/src/types/api.ts`:

```ts
// ─── Dashboard ──────────────────────────────────────────────────────────────

export type DashboardRange = '30D' | '3M' | '9M' | '1Y' | 'ALL';
export type DashboardMetric = 'holdings' | 'netflow';
export type DashboardMode = 'stacked' | 'lines';
export type DashboardGranularity = 'day' | 'week' | 'month';

export interface Holding {
  mint: string;
  symbol: string | null;
  decimals: number;
  balance: string;
  priceUsd: number | null;
  valueUsd: number | null;
  walletIds: string[];
}

export interface HoldingsResponse {
  holdings: Holding[];
  totals: { totalUsd: number; holdingsCount: number };
  priceErrors: string[];
  pricedAt: string;
}

export interface TimeseriesPoint {
  t: string;
  units: string;
  usd: number | null;
}

export interface TimeseriesSeries {
  mint: string;
  symbol: string | null;
  points: TimeseriesPoint[];
}

export interface TimeseriesResponse {
  metric: DashboardMetric;
  granularity: DashboardGranularity;
  range: { from: string; to: string };
  series: TimeseriesSeries[];
  totals: { startUsd: number; endUsd: number; deltaUsd: number; deltaPct: number };
}
```

- [ ] **Step 4: Create `frontend/src/lib/dashboard-defaults.ts`**

```ts
/** Canonical Solana mints + dashboard defaults. */

export const SOL_MINT = 'So11111111111111111111111111111111111111111';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
export const PYUSD_MINT = '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo';
export const USDS_MINT = 'USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA';
export const EURC_MINT = 'HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr';

/** Mints treated as "stablecoins" for the asset multi-select group. */
export const STABLECOIN_MINTS = [USDC_MINT, USDT_MINT, PYUSD_MINT, USDS_MINT, EURC_MINT];

/** Default selection when the user opens the dashboard for the first time. */
export const DEFAULT_SELECTED_MINTS = [SOL_MINT, USDC_MINT, USDT_MINT];

/** Stable per-mint colour. Brand-locked overrides for SOL and major stables. */
const FIXED_COLOR: Record<string, string> = {
  [SOL_MINT]: '#7d4eb8',
  [USDC_MINT]: '#5d8b9f',
  [USDT_MINT]: '#5d8b6e',
  [PYUSD_MINT]: '#7a6c9b',
};

/** 12 muted warm/cool tones picked to read against #faf9f5. */
const PALETTE = [
  '#92593a', '#a36e4f', '#7d4eb8', '#5d8b9f', '#5d8b6e', '#7a6c9b',
  '#b58a3a', '#b85a50', '#586e8a', '#80606e', '#3d5a4e', '#9f7e35',
];

function djb2(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return h >>> 0;
}

export function colorForMint(mint: string): string {
  return FIXED_COLOR[mint] ?? PALETTE[djb2(mint) % PALETTE.length]!;
}

/** Short label `So11…1111` style for the Asset multi-select trigger. */
export function shortMint(mint: string): string {
  return mint.length <= 10 ? mint : `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}
```

- [ ] **Step 5: Typecheck**

```bash
npm run typecheck --workspace=frontend
```
Expected: no errors.

- [ ] **Step 6: Commit, push, PR, merge**

```bash
git add frontend/package.json frontend/package-lock.json frontend/src/types/api.ts frontend/src/lib/dashboard-defaults.ts
git commit -m "feat(dashboard): add API types, defaults, and ECharts deps

- Add Dashboard* / Holding / TimeseriesResponse types matching backend.
- Install echarts@^5 and vue-echarts@^7.
- New lib/dashboard-defaults: canonical mints, stablecoin set, default
  selection, deterministic per-mint colour palette, shortMint helper."
git push -u origin feat/dashboard-task-6-frontend-types
gh pr create --fill
gh pr merge --merge --delete-branch
git checkout master && git pull --ff-only
```

---

## Task 7: Pinia store `stores/dashboard.ts` + tests

**Files:**
- Create: `frontend/src/stores/dashboard.ts`
- Create: `frontend/src/components/dashboard/__tests__/dashboard-store.test.ts`

- [ ] **Step 1: Branch**

```bash
git checkout -b feat/dashboard-task-7-store
```

- [ ] **Step 2: Write the failing test**

Create `frontend/src/components/dashboard/__tests__/dashboard-store.test.ts`:

```ts
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useDashboardStore, DASHBOARD_STORAGE_KEY } from '@/stores/dashboard';
import { DEFAULT_SELECTED_MINTS, USDC_MINT } from '@/lib/dashboard-defaults';

vi.mock('@/api/client', () => ({
  api: {
    get: vi.fn(async () => ({
      holdings: [], totals: { totalUsd: 0, holdingsCount: 0 },
      priceErrors: [], pricedAt: new Date().toISOString(),
    })),
  },
  ApiHttpError: class {},
}));

beforeEach(() => {
  localStorage.clear();
  setActivePinia(createPinia());
});

describe('dashboard store', () => {
  it('starts with default filters', () => {
    const s = useDashboardStore();
    expect(s.filters.range).toBe('3M');
    expect(s.filters.metric).toBe('holdings');
    expect(s.filters.mode).toBe('stacked');
    expect(s.filters.hideDust).toBe(true);
    expect(s.filters.mints).toEqual(DEFAULT_SELECTED_MINTS);
    expect(s.filters.walletIds).toBeNull();
  });

  it('persists filters to localStorage', () => {
    const s = useDashboardStore();
    s.setMints([USDC_MINT]);
    const raw = localStorage.getItem(DASHBOARD_STORAGE_KEY);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw!).mints).toEqual([USDC_MINT]);
  });

  it('hydrates from localStorage on init', () => {
    localStorage.setItem(
      DASHBOARD_STORAGE_KEY,
      JSON.stringify({ mints: [USDC_MINT], range: '1Y' }),
    );
    setActivePinia(createPinia());
    const s = useDashboardStore();
    expect(s.filters.mints).toEqual([USDC_MINT]);
    expect(s.filters.range).toBe('1Y');
  });

  it('reset() restores defaults and clears storage', () => {
    const s = useDashboardStore();
    s.setMints([USDC_MINT]);
    s.reset();
    expect(s.filters.mints).toEqual(DEFAULT_SELECTED_MINTS);
    expect(localStorage.getItem(DASHBOARD_STORAGE_KEY)).toBeNull();
  });
});
```

- [ ] **Step 3: Run the test — expect FAIL**

```bash
npm test --workspace=frontend -- src/components/dashboard/__tests__/dashboard-store.test.ts
```
Expected: FAIL with "Cannot find module '@/stores/dashboard'".

- [ ] **Step 4: Create `frontend/src/stores/dashboard.ts`**

```ts
import { defineStore } from 'pinia';
import { ref, watch } from 'vue';
import { api, ApiHttpError } from '@/api/client';
import type {
  DashboardMetric,
  DashboardMode,
  DashboardRange,
  HoldingsResponse,
  TimeseriesResponse,
} from '@/types/api';
import { DEFAULT_SELECTED_MINTS } from '@/lib/dashboard-defaults';

export const DASHBOARD_STORAGE_KEY = 'chainbook.dashboard.filters.v1';

export interface DashboardFilters {
  range: DashboardRange;
  walletIds: string[] | null;
  mints: string[];
  metric: DashboardMetric;
  mode: DashboardMode;
  hideDust: boolean;
}

const defaultFilters = (): DashboardFilters => ({
  range: '3M',
  walletIds: null,
  mints: [...DEFAULT_SELECTED_MINTS],
  metric: 'holdings',
  mode: 'stacked',
  hideDust: true,
});

function load(): DashboardFilters {
  try {
    const raw = localStorage.getItem(DASHBOARD_STORAGE_KEY);
    if (!raw) return defaultFilters();
    const parsed = JSON.parse(raw) as Partial<DashboardFilters>;
    const base = defaultFilters();
    return {
      ...base,
      ...parsed,
      mints: Array.isArray(parsed.mints) ? parsed.mints : base.mints,
      walletIds: Array.isArray(parsed.walletIds) || parsed.walletIds === null
        ? (parsed.walletIds as string[] | null)
        : base.walletIds,
    };
  } catch {
    return defaultFilters();
  }
}

function persist(f: DashboardFilters): void {
  try {
    localStorage.setItem(DASHBOARD_STORAGE_KEY, JSON.stringify(f));
  } catch {
    /* quota / private mode */
  }
}

function csv(arr?: string[] | null): string | undefined {
  if (!arr || arr.length === 0) return undefined;
  return arr.join(',');
}

export const useDashboardStore = defineStore('dashboard', () => {
  const filters = ref<DashboardFilters>(load());
  const holdings = ref<HoldingsResponse | null>(null);
  const timeseries = ref<TimeseriesResponse | null>(null);
  const loading = ref({ holdings: false, timeseries: false });
  const errorState = ref<{ holdings: string | null; timeseries: string | null }>({
    holdings: null, timeseries: null,
  });

  let holdingsAbort: AbortController | null = null;
  let timeseriesAbort: AbortController | null = null;

  watch(filters, (f) => persist(f), { deep: true });

  async function loadHoldings(): Promise<void> {
    holdingsAbort?.abort();
    holdingsAbort = new AbortController();
    loading.value.holdings = true;
    errorState.value.holdings = null;
    try {
      holdings.value = await api.get<HoldingsResponse>('/api/dashboard/holdings', {
        query: { walletIds: csv(filters.value.walletIds) },
        signal: holdingsAbort.signal,
      });
    } catch (err) {
      if ((err as { name?: string }).name === 'AbortError') return;
      errorState.value.holdings =
        err instanceof ApiHttpError ? err.message : 'Failed to load holdings';
    } finally {
      loading.value.holdings = false;
    }
  }

  async function loadTimeseries(): Promise<void> {
    timeseriesAbort?.abort();
    timeseriesAbort = new AbortController();
    loading.value.timeseries = true;
    errorState.value.timeseries = null;
    try {
      timeseries.value = await api.get<TimeseriesResponse>('/api/dashboard/timeseries', {
        query: {
          metric: filters.value.metric,
          range: filters.value.range,
          walletIds: csv(filters.value.walletIds),
          mints: csv(filters.value.mints),
        },
        signal: timeseriesAbort.signal,
      });
    } catch (err) {
      if ((err as { name?: string }).name === 'AbortError') return;
      errorState.value.timeseries =
        err instanceof ApiHttpError ? err.message : 'Failed to load timeseries';
    } finally {
      loading.value.timeseries = false;
    }
  }

  function setRange(r: DashboardRange): void { filters.value.range = r; }
  function setWallets(ids: string[] | null): void { filters.value.walletIds = ids; }
  function setMints(ids: string[]): void { filters.value.mints = ids; }
  function setMetric(m: DashboardMetric): void { filters.value.metric = m; }
  function setMode(m: DashboardMode): void { filters.value.mode = m; }
  function setHideDust(v: boolean): void { filters.value.hideDust = v; }

  function reset(): void {
    holdingsAbort?.abort();
    timeseriesAbort?.abort();
    holdings.value = null;
    timeseries.value = null;
    errorState.value = { holdings: null, timeseries: null };
    loading.value = { holdings: false, timeseries: false };
    filters.value = defaultFilters();
    try { localStorage.removeItem(DASHBOARD_STORAGE_KEY); } catch { /* noop */ }
  }

  return {
    filters, holdings, timeseries, loading, error: errorState,
    loadHoldings, loadTimeseries,
    setRange, setWallets, setMints, setMetric, setMode, setHideDust,
    reset,
  };
});
```

- [ ] **Step 5: Run the test — expect PASS**

```bash
npm test --workspace=frontend -- src/components/dashboard/__tests__/dashboard-store.test.ts
```
Expected: 4 passed.

- [ ] **Step 6: Typecheck**

```bash
npm run typecheck --workspace=frontend
```
Expected: no errors.

- [ ] **Step 7: Commit, push, PR, merge**

```bash
git add frontend/src/stores/dashboard.ts frontend/src/components/dashboard/__tests__/dashboard-store.test.ts
git commit -m "feat(dashboard): add Pinia store with persisted filters

Filters persist to localStorage 'chainbook.dashboard.filters.v1', hydrate
on init with safe fallbacks. AbortController per endpoint cancels stale
requests. reset() restores defaults and clears storage — invoked on
auth.user.id change in AppLayout (next task)."
git push -u origin feat/dashboard-task-7-store
gh pr create --fill
gh pr merge --merge --delete-branch
git checkout master && git pull --ff-only
```

---

## Task 8: Wire `dashboard.reset()` into `AppLayout` on auth change

**Files:**
- Modify: `frontend/src/components/layout/AppLayout.vue`

- [ ] **Step 1: Branch**

```bash
git checkout -b feat/dashboard-task-8-applayout-reset
```

- [ ] **Step 2: Modify `AppLayout.vue`**

In `frontend/src/components/layout/AppLayout.vue`, add the import next to the existing `useCategoriesStore` import:

```ts
import { useDashboardStore } from '@/stores/dashboard';
```

Right after `const categories = useCategoriesStore();`, add:

```ts
const dashboard = useDashboardStore();
```

Inside the existing `watch(() => auth.user?.id ?? null, async (id) => { … })` block, right after `categories.reset();` add:

```ts
    dashboard.reset();
```

- [ ] **Step 3: Verify typecheck**

```bash
npm run typecheck --workspace=frontend
```
Expected: no errors.

- [ ] **Step 4: Commit, push, PR, merge**

```bash
git add frontend/src/components/layout/AppLayout.vue
git commit -m "feat(dashboard): reset dashboard store on auth.user.id change

Per docs/context.md \"Pinia reset on auth\" footgun — without this, dashboard
filters and cached responses would leak between accounts on the same
browser."
git push -u origin feat/dashboard-task-8-applayout-reset
gh pr create --fill
gh pr merge --merge --delete-branch
git checkout master && git pull --ff-only
```

---

## Task 9: `WalletMultiSelect` component

**Files:**
- Create: `frontend/src/components/common/WalletMultiSelect.vue`

- [ ] **Step 1: Branch**

```bash
git checkout -b feat/dashboard-task-9-wallet-multiselect
```

- [ ] **Step 2: Create `frontend/src/components/common/WalletMultiSelect.vue`**

```vue
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { Wallet } from '@/types/api';
import { colorFor } from '@/lib/wallet-colors';

const props = defineProps<{
  wallets: Wallet[];
  /** null = "All wallets" (no filter). string[] = explicit subset. */
  modelValue: string[] | null;
}>();
const emit = defineEmits<{
  (e: 'update:modelValue', v: string[] | null): void;
}>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);

const isAll = computed(() => props.modelValue === null);
const selectedSet = computed(() => new Set(props.modelValue ?? []));

const triggerLabel = computed(() => {
  if (isAll.value) return 'All wallets';
  const n = (props.modelValue ?? []).length;
  if (n === 0) return 'No wallets';
  if (n === 1) {
    const w = props.wallets.find((w) => w.id === (props.modelValue ?? [])[0]);
    return w?.label ?? '1 wallet';
  }
  return `${n} of ${props.wallets.length}`;
});

function toggleOpen(): void { open.value = !open.value; }
function close(): void { open.value = false; }

function pick(id: string): void {
  if (isAll.value) {
    emit('update:modelValue', props.wallets.filter((w) => w.id !== id).map((w) => w.id));
    return;
  }
  const set = new Set(props.modelValue ?? []);
  if (set.has(id)) set.delete(id); else set.add(id);
  emit('update:modelValue', set.size === props.wallets.length ? null : [...set]);
}

function selectAll(): void { emit('update:modelValue', null); }
function selectNone(): void { emit('update:modelValue', []); }

function handleClickOutside(e: MouseEvent): void {
  if (!root.value) return;
  if (!root.value.contains(e.target as Node)) close();
}

onMounted(() => document.addEventListener('click', handleClickOutside));
onBeforeUnmount(() => document.removeEventListener('click', handleClickOutside));
</script>

<template>
  <div ref="root" class="wms-root" :class="{ open }">
    <button class="trigger" type="button" :aria-expanded="open" @click="toggleOpen">
      <span class="label">{{ triggerLabel }}</span>
      <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
        <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>
    <transition name="fade">
      <div v-if="open" class="popover" role="listbox">
        <div class="actions">
          <button class="link" type="button" @click="selectAll">All</button>
          <button class="link" type="button" @click="selectNone">None</button>
        </div>
        <button
          v-for="w in wallets"
          :key="w.id"
          class="opt"
          :class="{ active: isAll || selectedSet.has(w.id) }"
          type="button"
          role="option"
          :aria-selected="isAll || selectedSet.has(w.id)"
          @click="pick(w.id)"
        >
          <span class="dot" :style="{ background: colorFor(w.color).fg }"></span>
          <span class="lbl">{{ w.label }}</span>
          <span class="addr mono">{{ w.address.slice(0, 4) }}…{{ w.address.slice(-4) }}</span>
          <span class="check" aria-hidden="true">
            <svg v-if="isAll || selectedSet.has(w.id)" width="11" height="11" viewBox="0 0 12 12" fill="none">
              <path d="M2 6.5L5 9L10 3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </span>
        </button>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.wms-root { position: relative; display: inline-block; }
.trigger {
  display: flex; align-items: center; gap: 8px;
  height: var(--control-h);
  padding: 0 11px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-bg-elev);
  font-size: 13px; color: var(--color-fg);
}
.trigger:hover { border-color: var(--color-border-strong); }
.popover {
  position: absolute; top: calc(var(--control-h) + 4px); left: 0;
  min-width: 260px; max-height: 320px; overflow-y: auto;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  box-shadow: var(--shadow-pop);
  padding: 6px; z-index: 50;
}
.actions { display: flex; gap: 8px; padding: 4px 6px; }
.link {
  background: none; border: 0; padding: 0;
  color: var(--color-accent); font-size: 12px; cursor: pointer;
}
.opt {
  display: grid;
  grid-template-columns: 14px 1fr auto 16px;
  gap: 8px; align-items: center;
  width: 100%; padding: 7px 8px;
  background: transparent; border: 0;
  border-radius: 6px; cursor: pointer;
  font-size: 13px; color: var(--color-fg); text-align: left;
}
.opt:hover { background: var(--color-surface-2); }
.opt.active { background: var(--color-accent-soft); }
.dot { width: 10px; height: 10px; border-radius: 50%; }
.addr { font-size: 11px; color: var(--color-fg-faint); }
.check { display: inline-flex; color: var(--color-accent); }
.fade-enter-active, .fade-leave-active { transition: opacity 0.12s ease; }
.fade-enter-from, .fade-leave-to { opacity: 0; }
</style>
```

- [ ] **Step 3: Typecheck**

```bash
npm run typecheck --workspace=frontend
```
Expected: no errors.

- [ ] **Step 4: Commit, push, PR, merge**

```bash
git add frontend/src/components/common/WalletMultiSelect.vue
git commit -m "feat(common): add WalletMultiSelect

Multi-select dropdown for wallets with colour dots, address tail, and
\"All / None\" actions. modelValue===null means \"all wallets\" (no
filter); explicit array is a subset."
git push -u origin feat/dashboard-task-9-wallet-multiselect
gh pr create --fill
gh pr merge --merge --delete-branch
git checkout master && git pull --ff-only
```

---

## Task 10: `AssetMultiSelect` component

**Files:**
- Create: `frontend/src/components/common/AssetMultiSelect.vue`

- [ ] **Step 1: Branch**

```bash
git checkout -b feat/dashboard-task-10-asset-multiselect
```

- [ ] **Step 2: Create `frontend/src/components/common/AssetMultiSelect.vue`**

```vue
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { Holding } from '@/types/api';
import {
  SOL_MINT, STABLECOIN_MINTS, colorForMint, shortMint,
} from '@/lib/dashboard-defaults';

const props = defineProps<{
  holdings: Holding[];                // current holdings (for "Held now" + colour reference)
  historicalMints: { mint: string; symbol: string | null }[]; // ever-seen, balance==0 now
  modelValue: string[];
}>();
const emit = defineEmits<{ (e: 'update:modelValue', v: string[]): void }>();

const open = ref(false);
const query = ref('');
const root = ref<HTMLElement | null>(null);
const showHistorical = ref(false);

interface Group { name: string; items: { mint: string; symbol: string | null }[] }

const groups = computed<Group[]>(() => {
  const q = query.value.trim().toLowerCase();
  const filter = (it: { mint: string; symbol: string | null }) => {
    if (!q) return true;
    return (it.symbol ?? '').toLowerCase().includes(q) || it.mint.toLowerCase().includes(q);
  };

  const heldByMint = new Map<string, Holding>();
  for (const h of props.holdings) heldByMint.set(h.mint, h);

  const sol = heldByMint.get(SOL_MINT) ?? { mint: SOL_MINT, symbol: 'SOL' };

  const stablecoinsHeld = STABLECOIN_MINTS.filter((m) => heldByMint.has(m)).map((m) => {
    const h = heldByMint.get(m)!;
    return { mint: h.mint, symbol: h.symbol };
  });

  const heldOther = props.holdings
    .filter((h) => h.mint !== SOL_MINT && !STABLECOIN_MINTS.includes(h.mint))
    .sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1))
    .map((h) => ({ mint: h.mint, symbol: h.symbol }));

  const out: Group[] = [
    { name: 'SOL', items: [{ mint: sol.mint, symbol: sol.symbol }].filter(filter) },
    { name: 'Stablecoins', items: stablecoinsHeld.filter(filter) },
    { name: 'Held now', items: heldOther.filter(filter) },
  ];
  if (showHistorical.value) {
    out.push({ name: 'Historical', items: props.historicalMints.filter(filter) });
  }
  return out.filter((g) => g.items.length > 0);
});

function isPicked(mint: string): boolean { return props.modelValue.includes(mint); }
function toggle(mint: string): void {
  const next = isPicked(mint)
    ? props.modelValue.filter((m) => m !== mint)
    : [...props.modelValue, mint];
  emit('update:modelValue', next);
}
function selectAllVisible(): void {
  const all = new Set(props.modelValue);
  for (const g of groups.value) for (const it of g.items) all.add(it.mint);
  emit('update:modelValue', [...all]);
}
function clearAll(): void { emit('update:modelValue', []); }
function close(): void { open.value = false; }
function handleClickOutside(e: MouseEvent): void {
  if (!root.value) return;
  if (!root.value.contains(e.target as Node)) close();
}
onMounted(() => document.addEventListener('click', handleClickOutside));
onBeforeUnmount(() => document.removeEventListener('click', handleClickOutside));

const triggerChips = computed(() => {
  const first = props.modelValue.slice(0, 3);
  const more = props.modelValue.length - first.length;
  return { first, more };
});
function symbolFor(mint: string): string {
  const held = props.holdings.find((h) => h.mint === mint);
  if (held?.symbol) return held.symbol;
  const hist = props.historicalMints.find((h) => h.mint === mint);
  if (hist?.symbol) return hist.symbol;
  return shortMint(mint);
}
</script>

<template>
  <div ref="root" class="ams-root" :class="{ open }">
    <button class="trigger" type="button" :aria-expanded="open" @click="open = !open">
      <span v-if="modelValue.length === 0" class="placeholder">All assets</span>
      <span v-else class="chips">
        <span v-for="m in triggerChips.first" :key="m" class="chip">
          <span class="dot" :style="{ background: colorForMint(m) }"></span>
          {{ symbolFor(m) }}
        </span>
        <span v-if="triggerChips.more > 0" class="chip more">+{{ triggerChips.more }}</span>
      </span>
      <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
        <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5"
              stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>
    <transition name="fade">
      <div v-if="open" class="popover" role="listbox">
        <div class="search-wrap">
          <input v-model="query" placeholder="Search asset…" />
          <button v-if="modelValue.length > 0" class="link" type="button" @click="clearAll">Clear</button>
          <button class="link" type="button" @click="selectAllVisible">Select all</button>
        </div>
        <div v-if="groups.length === 0" class="empty">No matches.</div>
        <div v-for="g in groups" :key="g.name" class="group">
          <div class="g-head">{{ g.name }}</div>
          <button
            v-for="it in g.items"
            :key="it.mint"
            class="opt"
            :class="{ active: isPicked(it.mint) }"
            type="button"
            role="option"
            :aria-selected="isPicked(it.mint)"
            @click="toggle(it.mint)"
          >
            <span class="dot" :style="{ background: colorForMint(it.mint) }"></span>
            <span class="lbl">{{ it.symbol ?? shortMint(it.mint) }}</span>
            <span class="mint mono">{{ shortMint(it.mint) }}</span>
            <span class="check" aria-hidden="true">
              <svg v-if="isPicked(it.mint)" width="11" height="11" viewBox="0 0 12 12" fill="none">
                <path d="M2 6.5L5 9L10 3.5" stroke="currentColor" stroke-width="1.6"
                      stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </span>
          </button>
        </div>
        <button class="hist-toggle" type="button" @click="showHistorical = !showHistorical">
          {{ showHistorical ? 'Hide historical' : 'Show historical' }}
        </button>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.ams-root { position: relative; display: inline-block; }
.trigger {
  display: flex; align-items: center; gap: 8px;
  height: var(--control-h);
  padding: 0 11px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-bg-elev);
  font-size: 13px; color: var(--color-fg);
}
.trigger:hover { border-color: var(--color-border-strong); }
.placeholder { color: var(--color-fg-faint); }
.chips { display: inline-flex; gap: 4px; align-items: center; }
.chip {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 1px 6px; font-size: 12px;
  background: var(--color-surface); border-radius: 999px;
}
.chip.more { background: var(--color-accent-soft); color: var(--color-accent); }
.dot { width: 8px; height: 8px; border-radius: 50%; }
.popover {
  position: absolute; top: calc(var(--control-h) + 4px); left: 0;
  width: 320px; max-height: 380px; overflow-y: auto;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  box-shadow: var(--shadow-pop);
  padding: 8px; z-index: 50;
}
.search-wrap { display: flex; gap: 8px; align-items: center; padding: 0 4px 6px; }
.search-wrap input { flex: 1; height: 28px; }
.link {
  background: none; border: 0; padding: 0;
  color: var(--color-accent); font-size: 12px; cursor: pointer;
}
.empty { padding: 12px; color: var(--color-fg-faint); font-size: 12px; }
.group { padding: 4px 0; }
.g-head {
  padding: 4px 8px;
  font-size: 10px; text-transform: uppercase;
  letter-spacing: 0.06em; color: var(--color-fg-faint);
}
.opt {
  display: grid;
  grid-template-columns: 12px 1fr auto 16px;
  gap: 8px; align-items: center;
  width: 100%; padding: 6px 8px;
  background: transparent; border: 0;
  border-radius: 6px; cursor: pointer;
  font-size: 13px; color: var(--color-fg); text-align: left;
}
.opt:hover { background: var(--color-surface-2); }
.opt.active { background: var(--color-accent-soft); }
.mint { font-size: 11px; color: var(--color-fg-faint); }
.check { display: inline-flex; color: var(--color-accent); }
.hist-toggle {
  display: block; width: 100%; margin-top: 4px;
  background: none; border: 0; padding: 6px 8px;
  font-size: 12px; color: var(--color-fg-muted); cursor: pointer;
}
.hist-toggle:hover { color: var(--color-fg); }
.fade-enter-active, .fade-leave-active { transition: opacity 0.12s ease; }
.fade-enter-from, .fade-leave-to { opacity: 0; }
</style>
```

- [ ] **Step 3: Typecheck**

```bash
npm run typecheck --workspace=frontend
```
Expected: no errors.

- [ ] **Step 4: Commit, push, PR, merge**

```bash
git add frontend/src/components/common/AssetMultiSelect.vue
git commit -m "feat(common): add AssetMultiSelect

Grouped multi-select with search: SOL pinned, then Stablecoins (held),
Held now, and a collapsible Historical group. Trigger shows the first 3
chips + \"+N more\". Per-mint colour dot from dashboard-defaults."
git push -u origin feat/dashboard-task-10-asset-multiselect
gh pr create --fill
gh pr merge --merge --delete-branch
git checkout master && git pull --ff-only
```

---

## Task 11: `KpiStrip` component + tests

**Files:**
- Create: `frontend/src/components/dashboard/KpiStrip.vue`
- Create: `frontend/src/components/dashboard/__tests__/KpiStrip.test.ts`

- [ ] **Step 1: Branch**

```bash
git checkout -b feat/dashboard-task-11-kpi-strip
```

- [ ] **Step 2: Write the failing test**

Create `frontend/src/components/dashboard/__tests__/KpiStrip.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import KpiStrip from '@/components/dashboard/KpiStrip.vue';

describe('KpiStrip', () => {
  it('shows positive delta with .up class', () => {
    const wrap = mount(KpiStrip, {
      props: {
        totalUsd: 1000, holdingsCount: 3, walletsCount: 2,
        deltaUsd: 50, deltaPct: 5,
      },
    });
    expect(wrap.find('.delta').classes()).toContain('up');
  });

  it('shows negative delta with .down class', () => {
    const wrap = mount(KpiStrip, {
      props: {
        totalUsd: 1000, holdingsCount: 3, walletsCount: 2,
        deltaUsd: -50, deltaPct: -5,
      },
    });
    expect(wrap.find('.delta').classes()).toContain('down');
  });

  it('renders skeletons when loading', () => {
    const wrap = mount(KpiStrip, {
      props: {
        totalUsd: 0, holdingsCount: 0, walletsCount: 0,
        deltaUsd: 0, deltaPct: 0, loading: true,
      },
    });
    expect(wrap.findAll('.skeleton').length).toBeGreaterThan(0);
  });
});
```

- [ ] **Step 3: Run the test — expect FAIL**

```bash
npm test --workspace=frontend -- src/components/dashboard/__tests__/KpiStrip.test.ts
```
Expected: FAIL — module not found.

- [ ] **Step 4: Create `frontend/src/components/dashboard/KpiStrip.vue`**

```vue
<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{
  totalUsd: number;
  holdingsCount: number;
  walletsCount: number;
  deltaUsd: number;
  deltaPct: number;
  loading?: boolean;
}>();

const fmtUsd = (n: number) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
const deltaClass = computed(() =>
  props.deltaUsd > 0 ? 'up' : props.deltaUsd < 0 ? 'down' : 'flat',
);
const deltaSign = computed(() => (props.deltaUsd > 0 ? '+' : props.deltaUsd < 0 ? '−' : ''));
const absUsd = computed(() => Math.abs(props.deltaUsd));
const absPct = computed(() => Math.abs(props.deltaPct));
</script>

<template>
  <section class="kpi">
    <div class="tile">
      <div class="lbl">Total USD</div>
      <div v-if="loading" class="skeleton skeleton-lg"></div>
      <div v-else class="val mono">{{ fmtUsd(totalUsd) }}</div>
    </div>
    <div class="tile">
      <div class="lbl">Δ Period</div>
      <div v-if="loading" class="skeleton skeleton-lg"></div>
      <div v-else class="delta" :class="deltaClass">
        <span class="mono">{{ deltaSign }}{{ fmtUsd(absUsd) }}</span>
        <span class="pct mono">({{ deltaSign }}{{ absPct.toFixed(1) }}%)</span>
      </div>
    </div>
    <div class="tile">
      <div class="lbl">Holdings</div>
      <div v-if="loading" class="skeleton skeleton-md"></div>
      <div v-else class="val">{{ holdingsCount }} <span class="muted">assets</span></div>
    </div>
    <div class="tile">
      <div class="lbl">Wallets</div>
      <div v-if="loading" class="skeleton skeleton-md"></div>
      <div v-else class="val">{{ walletsCount }}</div>
    </div>
  </section>
</template>

<style scoped>
.kpi {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 12px;
}
.tile {
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  padding: 14px 16px;
  box-shadow: var(--shadow-card);
}
.lbl {
  font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em;
  color: var(--color-fg-faint); font-weight: 600;
}
.val {
  margin-top: 4px;
  font-size: 22px; font-weight: 500;
  color: var(--color-fg);
}
.muted { color: var(--color-fg-faint); font-size: 13px; font-weight: 400; }
.delta {
  margin-top: 4px;
  display: flex; align-items: baseline; gap: 6px;
  font-size: 18px; font-weight: 500;
}
.delta.up   { color: var(--color-success); }
.delta.down { color: var(--color-danger); }
.delta.flat { color: var(--color-fg-muted); }
.delta .pct { font-size: 12px; }
.skeleton {
  margin-top: 6px; height: 22px; border-radius: 6px;
  background: linear-gradient(90deg, var(--color-surface) 0%, var(--color-surface-2) 50%, var(--color-surface) 100%);
  background-size: 200% 100%;
  animation: shimmer 1.2s linear infinite;
}
.skeleton-lg { width: 60%; }
.skeleton-md { width: 30%; height: 18px; }
@keyframes shimmer {
  0%   { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
@media (max-width: 640px) {
  .kpi { grid-template-columns: 1fr 1fr; }
}
</style>
```

- [ ] **Step 5: Run the test — expect PASS**

```bash
npm test --workspace=frontend -- src/components/dashboard/__tests__/KpiStrip.test.ts
```
Expected: 3 passed.

- [ ] **Step 6: Commit, push, PR, merge**

```bash
git add frontend/src/components/dashboard/KpiStrip.vue frontend/src/components/dashboard/__tests__/KpiStrip.test.ts
git commit -m "feat(dashboard): add KpiStrip component

Four tiles — Total USD, Δ Period (signed, coloured), Holdings count,
Wallets count. Skeleton-shimmer placeholders when loading. 4-column grid
collapses to 2×2 on mobile."
git push -u origin feat/dashboard-task-11-kpi-strip
gh pr create --fill
gh pr merge --merge --delete-branch
git checkout master && git pull --ff-only
```

---

## Task 12: `HoldingsTable` component + tests

**Files:**
- Create: `frontend/src/components/dashboard/HoldingsTable.vue`
- Create: `frontend/src/components/dashboard/__tests__/HoldingsTable.test.ts`

- [ ] **Step 1: Branch**

```bash
git checkout -b feat/dashboard-task-12-holdings-table
```

- [ ] **Step 2: Write the failing test**

Create `frontend/src/components/dashboard/__tests__/HoldingsTable.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import HoldingsTable from '@/components/dashboard/HoldingsTable.vue';
import type { Holding, Wallet } from '@/types/api';

const wallets: Wallet[] = [{
  id: 'w1', address: 'A', label: 'Main', color: 'slate',
  blockchain: 'solana', lastSyncedAt: null, createdAt: '',
} as unknown as Wallet];

function holding(over: Partial<Holding>): Holding {
  return {
    mint: 'M', symbol: 'X', decimals: 6,
    balance: '10', priceUsd: 1, valueUsd: 10,
    walletIds: ['w1'], ...over,
  };
}

describe('HoldingsTable', () => {
  it('hides dust when hideDust is true', () => {
    const wrap = mount(HoldingsTable, {
      props: {
        holdings: [
          holding({ mint: 'A', valueUsd: 5 }),
          holding({ mint: 'B', valueUsd: 0.4 }),
        ],
        wallets, hideDust: true, totalUsd: 5.4,
      },
    });
    const rows = wrap.findAll('tbody tr');
    expect(rows.length).toBe(1);
    expect(wrap.text()).not.toContain('B');
  });

  it('renders priceUsd=null as em-dash', () => {
    const wrap = mount(HoldingsTable, {
      props: {
        holdings: [holding({ priceUsd: null, valueUsd: null, symbol: 'NPX' })],
        wallets, hideDust: false, totalUsd: 0,
      },
    });
    expect(wrap.find('tbody tr .price').text()).toBe('—');
  });

  it('emits select on row click', async () => {
    const h = holding({ mint: 'PICK_ME' });
    const wrap = mount(HoldingsTable, {
      props: { holdings: [h], wallets, hideDust: false, totalUsd: 10 },
    });
    await wrap.find('tbody tr').trigger('click');
    expect(wrap.emitted().select).toEqual([[h.mint]]);
  });
});
```

- [ ] **Step 3: Run the test — expect FAIL**

```bash
npm test --workspace=frontend -- src/components/dashboard/__tests__/HoldingsTable.test.ts
```
Expected: FAIL — module not found.

- [ ] **Step 4: Create `frontend/src/components/dashboard/HoldingsTable.vue`**

```vue
<script setup lang="ts">
import { computed } from 'vue';
import type { Holding, Wallet } from '@/types/api';
import { colorForMint, shortMint } from '@/lib/dashboard-defaults';
import { colorFor } from '@/lib/wallet-colors';

const props = defineProps<{
  holdings: Holding[];
  wallets: Wallet[];
  hideDust: boolean;
  totalUsd: number;
}>();
const emit = defineEmits<{
  (e: 'select', mint: string): void;
  (e: 'update:hideDust', v: boolean): void;
}>();

const visible = computed(() => {
  const list = props.hideDust
    ? props.holdings.filter((h) => (h.valueUsd ?? 0) >= 1)
    : [...props.holdings];
  return list.sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1));
});

const hidden = computed(() => props.holdings.length - visible.value.length);

function walletDots(ids: string[]): { color: string; label: string }[] {
  return ids
    .map((id) => props.wallets.find((w) => w.id === id))
    .filter((w): w is Wallet => Boolean(w))
    .map((w) => ({ color: colorFor(w.color).fg, label: w.label }));
}

function fmtUsd(n: number | null): string {
  if (n === null) return '—';
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
}
function fmtUnits(n: string, decimals: number): string {
  const v = Number(n);
  return v.toLocaleString('en-US', { maximumFractionDigits: Math.min(decimals, 6) });
}
function pct(n: number | null): number {
  if (n === null || props.totalUsd <= 0) return 0;
  return (n / props.totalUsd) * 100;
}
</script>

<template>
  <section class="card">
    <header class="head">
      <h3 class="title">Holdings</h3>
      <label class="dust">
        <input
          type="checkbox"
          :checked="hideDust"
          @change="emit('update:hideDust', ($event.target as HTMLInputElement).checked)"
        />
        Hide dust &lt; $1
      </label>
    </header>
    <table>
      <thead>
        <tr>
          <th>Asset</th>
          <th>Wallets</th>
          <th class="num">Balance</th>
          <th class="num">Price</th>
          <th class="num">USD value</th>
          <th class="num">% portfolio</th>
        </tr>
      </thead>
      <tbody>
        <tr v-if="visible.length === 0">
          <td colspan="6" class="empty">No holdings.</td>
        </tr>
        <tr v-for="h in visible" :key="h.mint" @click="emit('select', h.mint)">
          <td class="asset">
            <span class="dot" :style="{ background: colorForMint(h.mint) }"></span>
            <span class="sym">{{ h.symbol ?? shortMint(h.mint) }}</span>
            <span class="mint mono">{{ shortMint(h.mint) }}</span>
          </td>
          <td>
            <div class="dots">
              <span v-for="d in walletDots(h.walletIds)" :key="d.label"
                    class="dot" :title="d.label" :style="{ background: d.color }"></span>
              <span v-if="h.walletIds.length > 1" class="count">{{ h.walletIds.length }}</span>
            </div>
          </td>
          <td class="num mono">{{ fmtUnits(h.balance, h.decimals) }}</td>
          <td class="num price">{{ fmtUsd(h.priceUsd) }}</td>
          <td class="num mono">{{ fmtUsd(h.valueUsd) }}</td>
          <td class="num">
            <div class="pct-cell">
              <span class="bar"><span class="fill" :style="{ width: `${pct(h.valueUsd)}%` }"></span></span>
              <span class="pct-num">{{ pct(h.valueUsd).toFixed(1) }}%</span>
            </div>
          </td>
        </tr>
      </tbody>
    </table>
    <footer v-if="hidden > 0" class="hidden-row">{{ hidden }} hidden as dust</footer>
  </section>
</template>

<style scoped>
.card {
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  padding: 18px 20px;
  box-shadow: var(--shadow-card);
}
.head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
.title { margin: 0; font-size: 14px; font-weight: 600; }
.dust { font-size: 12px; color: var(--color-fg-muted); display: flex; align-items: center; gap: 6px; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
thead th {
  text-align: left; font-weight: 600;
  font-size: 11px; text-transform: uppercase;
  letter-spacing: 0.06em; color: var(--color-fg-faint);
  padding: 8px 10px; border-bottom: 1px solid var(--color-border);
}
tbody tr { cursor: pointer; }
tbody tr:hover { background: var(--color-surface-2); }
tbody td { padding: 10px; border-bottom: 1px solid var(--color-border); }
.num { text-align: right; }
.asset { display: flex; align-items: center; gap: 8px; }
.dot { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }
.sym { font-weight: 500; }
.mint { color: var(--color-fg-faint); font-size: 11px; }
.dots { display: flex; align-items: center; gap: 4px; }
.dots .count { color: var(--color-fg-faint); font-size: 11px; }
.empty { text-align: center; color: var(--color-fg-faint); padding: 24px 0; }
.hidden-row { font-size: 11px; color: var(--color-fg-faint); margin-top: 8px; }
.pct-cell { display: inline-flex; align-items: center; gap: 6px; }
.bar {
  display: inline-block; width: 60px; height: 6px;
  background: var(--color-surface-2);
  border-radius: 999px; overflow: hidden;
}
.bar .fill { display: block; height: 100%; background: var(--color-accent); }
.pct-num { font-size: 11px; color: var(--color-fg-muted); min-width: 40px; }
</style>
```

- [ ] **Step 5: Run the test — expect PASS**

```bash
npm test --workspace=frontend -- src/components/dashboard/__tests__/HoldingsTable.test.ts
```
Expected: 3 passed.

- [ ] **Step 6: Commit, push, PR, merge**

```bash
git add frontend/src/components/dashboard/HoldingsTable.vue frontend/src/components/dashboard/__tests__/HoldingsTable.test.ts
git commit -m "feat(dashboard): add HoldingsTable

Sortable table of current holdings with per-wallet colour dots,
right-aligned mono numerics, percent-of-portfolio mini-bar, and a
\"Hide dust < \$1\" toggle. Row click emits \`select\` for chart
drill-down."
git push -u origin feat/dashboard-task-12-holdings-table
gh pr create --fill
gh pr merge --merge --delete-branch
git checkout master && git pull --ff-only
```

---

## Task 13: `HoldingsChart` component (ECharts)

**Files:**
- Create: `frontend/src/components/dashboard/HoldingsChart.vue`

- [ ] **Step 1: Branch**

```bash
git checkout -b feat/dashboard-task-13-chart
```

- [ ] **Step 2: Create `frontend/src/components/dashboard/HoldingsChart.vue`**

```vue
<script setup lang="ts">
import { computed, shallowRef } from 'vue';
import { use } from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import { LineChart, BarChart } from 'echarts/charts';
import {
  GridComponent, TooltipComponent, LegendComponent, DataZoomComponent,
} from 'echarts/components';
import VChart from 'vue-echarts';
import type { TimeseriesResponse, DashboardMetric, DashboardMode } from '@/types/api';
import { colorForMint, shortMint } from '@/lib/dashboard-defaults';

use([CanvasRenderer, LineChart, BarChart,
  GridComponent, TooltipComponent, LegendComponent, DataZoomComponent]);

const props = defineProps<{
  data: TimeseriesResponse | null;
  metric: DashboardMetric;
  mode: DashboardMode;
  loading: boolean;
  errorMessage: string | null;
}>();
const emit = defineEmits<{ (e: 'retry'): void }>();

const chartRef = shallowRef<InstanceType<typeof VChart> | null>(null);

const fmtUsd = (n: number) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });

const option = computed(() => {
  const d = props.data;
  if (!d || d.series.length === 0) return null;
  const isBar = props.metric === 'netflow';
  const stack = !isBar && props.mode === 'stacked';
  const series = d.series.map((s) => {
    const color = colorForMint(s.mint);
    const name = s.symbol ?? shortMint(s.mint);
    const data = s.points.map((p) => [p.t, p.usd]);
    if (isBar) {
      return {
        name, type: 'bar' as const, stack: 'flow', data,
        itemStyle: { color },
      };
    }
    return {
      name, type: 'line' as const,
      smooth: true,
      showSymbol: false,
      stack: stack ? 'total' : undefined,
      areaStyle: stack ? { color } : undefined,
      lineStyle: { color, width: 2 },
      itemStyle: { color },
      data,
    };
  });
  return {
    backgroundColor: 'transparent',
    textStyle: { fontFamily: 'Inter, system-ui, sans-serif' },
    grid: { left: 50, right: 16, top: 30, bottom: 40 },
    legend: {
      bottom: 0, type: 'scroll',
      textStyle: { color: '#605d54', fontSize: 11 },
    },
    tooltip: {
      trigger: 'axis',
      backgroundColor: '#ffffff',
      borderColor: '#e8e5dc',
      textStyle: { color: '#1f1e1b', fontSize: 12 },
      formatter: (rows: Array<{ axisValue: string; seriesName: string; value: [string, number | null]; color: string }>) => {
        if (!Array.isArray(rows) || rows.length === 0) return '';
        const date = new Date(rows[0]!.axisValue).toISOString().slice(0, 10);
        const total = rows.reduce((acc, r) => acc + (Number(r.value[1]) || 0), 0);
        const lines = rows.map((r) => {
          const v = Number(r.value[1]) || 0;
          const pct = total > 0 ? (v / total) * 100 : 0;
          return `<div style="display:flex;align-items:center;gap:6px">
            <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${r.color}"></span>
            <span>${r.seriesName}</span>
            <span style="margin-left:auto;font-variant-numeric:tabular-nums">${fmtUsd(v)} <span style="color:#8e8b7e">(${pct.toFixed(1)}%)</span></span>
          </div>`;
        });
        return `<div style="font-weight:500;margin-bottom:4px">${date}</div>${lines.join('')}`;
      },
    },
    xAxis: {
      type: 'time',
      axisLine: { lineStyle: { color: '#d6d2c4' } },
      axisLabel: { color: '#8e8b7e' },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      axisLine: { show: false },
      axisLabel: { color: '#8e8b7e', formatter: (v: number) => fmtUsd(v) },
      splitLine: { lineStyle: { color: '#e8e5dc' } },
    },
    dataZoom: [
      { type: 'inside' },
      { type: 'slider', height: 18, bottom: 24, handleStyle: { color: '#92593a' } },
    ],
    series,
  };
});
</script>

<template>
  <section class="card">
    <header class="head">
      <h3 class="title">{{ metric === 'holdings' ? 'Holdings over time' : 'Net flow' }}</h3>
      <span v-if="loading && data" class="updating">Updating…</span>
    </header>
    <div v-if="errorMessage" class="error">
      <span>{{ errorMessage }}</span>
      <button class="link" type="button" @click="emit('retry')">Retry</button>
    </div>
    <div v-else-if="!data && loading" class="skeleton"></div>
    <div v-else-if="data && data.series.length === 0" class="empty">No data for current filters.</div>
    <v-chart v-else-if="option" ref="chartRef" class="chart" :option="option" autoresize />
  </section>
</template>

<style scoped>
.card {
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  padding: 18px 20px;
  box-shadow: var(--shadow-card);
}
.head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
.title { margin: 0; font-size: 14px; font-weight: 600; }
.updating { font-size: 11px; color: var(--color-fg-faint); }
.chart { height: 360px; }
.skeleton {
  height: 360px; border-radius: 8px;
  background: linear-gradient(90deg, var(--color-surface) 0%, var(--color-surface-2) 50%, var(--color-surface) 100%);
  background-size: 200% 100%;
  animation: shimmer 1.4s linear infinite;
}
@keyframes shimmer {
  0%   { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
.empty { display: grid; place-items: center; height: 360px; color: var(--color-fg-faint); font-size: 13px; }
.error {
  display: flex; gap: 8px; align-items: center;
  height: 360px; justify-content: center;
  color: var(--color-danger); font-size: 13px;
}
.link {
  background: none; border: 0; padding: 0;
  color: var(--color-accent); cursor: pointer; font-size: 12px;
}
</style>
```

- [ ] **Step 3: Typecheck**

```bash
npm run typecheck --workspace=frontend
```
Expected: no errors.

- [ ] **Step 4: Commit, push, PR, merge**

```bash
git add frontend/src/components/dashboard/HoldingsChart.vue
git commit -m "feat(dashboard): add HoldingsChart (ECharts)

Tree-shaken vue-echarts wrapper. Stacked area / lines toggle for
metric=holdings; signed bars for metric=netflow. Cream-themed axes,
deterministic per-mint colours, custom tooltip with %-of-stack."
git push -u origin feat/dashboard-task-13-chart
gh pr create --fill
gh pr merge --merge --delete-branch
git checkout master && git pull --ff-only
```

---

## Task 14: `DashboardFilterBar` component

**Files:**
- Create: `frontend/src/components/dashboard/DashboardFilterBar.vue`

- [ ] **Step 1: Branch**

```bash
git checkout -b feat/dashboard-task-14-filter-bar
```

- [ ] **Step 2: Create `frontend/src/components/dashboard/DashboardFilterBar.vue`**

```vue
<script setup lang="ts">
import type {
  DashboardRange, DashboardMetric, DashboardMode,
  Holding, Wallet,
} from '@/types/api';
import WalletMultiSelect from '@/components/common/WalletMultiSelect.vue';
import AssetMultiSelect from '@/components/common/AssetMultiSelect.vue';

const props = defineProps<{
  range: DashboardRange;
  walletIds: string[] | null;
  mints: string[];
  metric: DashboardMetric;
  mode: DashboardMode;
  wallets: Wallet[];
  holdings: Holding[];
  historicalMints: { mint: string; symbol: string | null }[];
}>();
const emit = defineEmits<{
  (e: 'update:range', v: DashboardRange): void;
  (e: 'update:walletIds', v: string[] | null): void;
  (e: 'update:mints', v: string[]): void;
  (e: 'update:metric', v: DashboardMetric): void;
  (e: 'update:mode', v: DashboardMode): void;
}>();

const RANGES: DashboardRange[] = ['30D', '3M', '9M', '1Y', 'ALL'];
</script>

<template>
  <div class="bar">
    <div class="seg" role="tablist" aria-label="Time range">
      <button
        v-for="r in RANGES"
        :key="r"
        type="button"
        :class="{ active: r === range }"
        @click="emit('update:range', r)"
      >{{ r === 'ALL' ? 'All' : r }}</button>
    </div>

    <WalletMultiSelect
      :wallets="wallets"
      :model-value="walletIds"
      @update:model-value="(v: string[] | null) => emit('update:walletIds', v)"
    />

    <AssetMultiSelect
      :holdings="holdings"
      :historical-mints="historicalMints"
      :model-value="mints"
      @update:model-value="(v: string[]) => emit('update:mints', v)"
    />

    <div class="spacer"></div>

    <div class="seg metric" role="tablist" aria-label="Metric">
      <button type="button" :class="{ active: metric === 'holdings' }" @click="emit('update:metric', 'holdings')">Holdings</button>
      <button type="button" :class="{ active: metric === 'netflow' }" @click="emit('update:metric', 'netflow')">Net flow</button>
    </div>

    <div v-if="metric === 'holdings'" class="seg metric" role="tablist" aria-label="Mode">
      <button type="button" :class="{ active: mode === 'stacked' }" @click="emit('update:mode', 'stacked')">Stacked</button>
      <button type="button" :class="{ active: mode === 'lines' }" @click="emit('update:mode', 'lines')">Lines</button>
    </div>
  </div>
</template>

<style scoped>
.bar {
  display: flex; gap: 10px; flex-wrap: wrap; align-items: center;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  padding: 10px 12px;
  box-shadow: var(--shadow-card);
}
.spacer { flex: 1; min-width: 8px; }
.seg {
  display: inline-flex; height: var(--control-h);
  border: 1px solid var(--color-border);
  border-radius: 8px; overflow: hidden;
  background: var(--color-bg);
}
.seg button {
  height: 100%;
  padding: 0 12px;
  border: 0; background: transparent;
  font-size: 12px; font-weight: 500;
  color: var(--color-fg-muted); cursor: pointer;
}
.seg button + button { border-left: 1px solid var(--color-border); }
.seg button.active { background: var(--color-accent); color: var(--color-on-accent); }
.seg button:not(.active):hover { background: var(--color-surface-2); color: var(--color-fg); }
</style>
```

- [ ] **Step 3: Typecheck**

```bash
npm run typecheck --workspace=frontend
```
Expected: no errors.

- [ ] **Step 4: Commit, push, PR, merge**

```bash
git add frontend/src/components/dashboard/DashboardFilterBar.vue
git commit -m "feat(dashboard): add DashboardFilterBar

Range segmented control (30D/3M/9M/1Y/All), WalletMultiSelect,
AssetMultiSelect, metric tabs (Holdings | Net flow), and a Stacked/Lines
toggle that only renders for metric=holdings."
git push -u origin feat/dashboard-task-14-filter-bar
gh pr create --fill
gh pr merge --merge --delete-branch
git checkout master && git pull --ff-only
```

---

## Task 15: Replace placeholder `DashboardView.vue` with the real page

**Files:**
- Modify: `frontend/src/views/DashboardView.vue`

- [ ] **Step 1: Branch**

```bash
git checkout -b feat/dashboard-task-15-view
```

- [ ] **Step 2: Replace the file contents**

Replace the entire contents of `frontend/src/views/DashboardView.vue` with:

```vue
<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useDashboardStore } from '@/stores/dashboard';
import { useWallets } from '@/composables/useWallets';
import KpiStrip from '@/components/dashboard/KpiStrip.vue';
import DashboardFilterBar from '@/components/dashboard/DashboardFilterBar.vue';
import HoldingsChart from '@/components/dashboard/HoldingsChart.vue';
import HoldingsTable from '@/components/dashboard/HoldingsTable.vue';

const dashboard = useDashboardStore();
const { wallets, fetchAll: fetchWallets } = useWallets();
const chartRef = ref<HTMLElement | null>(null);

const totals = computed(() => {
  const ts = dashboard.timeseries?.totals;
  return {
    totalUsd: dashboard.holdings?.totals.totalUsd ?? 0,
    holdingsCount: dashboard.holdings?.totals.holdingsCount ?? 0,
    walletsCount: wallets.value.length,
    deltaUsd: ts?.deltaUsd ?? 0,
    deltaPct: ts?.deltaPct ?? 0,
  };
});

// Currently held mints come from /holdings; "Historical" group is everything
// the user once had but no longer holds. We don't have a dedicated endpoint —
// derive from any series mint not in current holdings.
const heldMints = computed(() => new Set(dashboard.holdings?.holdings.map((h) => h.mint) ?? []));
const historicalMints = computed(() => {
  const seen = new Map<string, { mint: string; symbol: string | null }>();
  for (const s of dashboard.timeseries?.series ?? []) {
    if (!heldMints.value.has(s.mint)) seen.set(s.mint, { mint: s.mint, symbol: s.symbol });
  }
  return [...seen.values()];
});

function selectMint(mint: string): void {
  dashboard.setMints([mint]);
  chartRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function reloadAll(): Promise<void> {
  await Promise.all([dashboard.loadHoldings(), dashboard.loadTimeseries()]);
}

onMounted(async () => {
  await fetchWallets();
  await reloadAll();
});

// Reactive fetches per the spec.
watch(() => dashboard.filters.walletIds, () => { void reloadAll(); });
watch(() => dashboard.filters.range,    () => { void dashboard.loadTimeseries(); });
watch(() => dashboard.filters.metric,   () => { void dashboard.loadTimeseries(); });
watch(() => dashboard.filters.mints,    () => { void dashboard.loadTimeseries(); });
</script>

<template>
  <section class="view">
    <header class="bar">
      <div class="title-block">
        <h1>Dashboard</h1>
        <p class="subtitle">Aggregate view across {{ wallets.length }} wallet{{ wallets.length === 1 ? '' : 's' }}.</p>
      </div>
    </header>

    <KpiStrip
      :total-usd="totals.totalUsd"
      :holdings-count="totals.holdingsCount"
      :wallets-count="totals.walletsCount"
      :delta-usd="totals.deltaUsd"
      :delta-pct="totals.deltaPct"
      :loading="dashboard.loading.holdings && !dashboard.holdings"
    />

    <DashboardFilterBar
      :range="dashboard.filters.range"
      :wallet-ids="dashboard.filters.walletIds"
      :mints="dashboard.filters.mints"
      :metric="dashboard.filters.metric"
      :mode="dashboard.filters.mode"
      :wallets="wallets"
      :holdings="dashboard.holdings?.holdings ?? []"
      :historical-mints="historicalMints"
      @update:range="(v) => dashboard.setRange(v)"
      @update:wallet-ids="(v) => dashboard.setWallets(v)"
      @update:mints="(v) => dashboard.setMints(v)"
      @update:metric="(v) => dashboard.setMetric(v)"
      @update:mode="(v) => dashboard.setMode(v)"
    />

    <div ref="chartRef">
      <HoldingsChart
        :data="dashboard.timeseries"
        :metric="dashboard.filters.metric"
        :mode="dashboard.filters.mode"
        :loading="dashboard.loading.timeseries"
        :error-message="dashboard.error.timeseries"
        @retry="dashboard.loadTimeseries()"
      />
    </div>

    <HoldingsTable
      :holdings="dashboard.holdings?.holdings ?? []"
      :wallets="wallets"
      :hide-dust="dashboard.filters.hideDust"
      :total-usd="totals.totalUsd"
      @select="selectMint"
      @update:hide-dust="(v) => dashboard.setHideDust(v)"
    />
  </section>
</template>

<style scoped>
.view { display: grid; gap: 16px; }
.bar { display: flex; justify-content: space-between; align-items: flex-start; }
.title-block h1 {
  margin: 0;
  font-size: 28px; font-weight: 500; letter-spacing: -0.01em;
}
.subtitle { margin: 2px 0 0; font-size: 12px; color: var(--color-fg-muted); }
</style>
```

- [ ] **Step 3: Typecheck**

```bash
npm run typecheck --workspace=frontend
```
Expected: no errors.

- [ ] **Step 4: Manual smoke test**

```bash
npm run dev   # if not already running; ensure backend + frontend up
```

Open `http://localhost:5173/dashboard` after logging in. Verify:
- Range tabs switch the chart without page reload.
- Wallet multi-select changes KPI total + chart.
- Asset multi-select changes chart only.
- Stacked ↔ Lines preserves selected mints.
- Click on a holdings-table row sets mints to that single asset and scrolls to chart.
- KPI Total USD ≈ sum of `valueUsd` in the holdings table.

- [ ] **Step 5: Commit, push, PR, merge**

```bash
git add frontend/src/views/DashboardView.vue
git commit -m "feat(dashboard): replace placeholder DashboardView with real page

Wires KpiStrip + DashboardFilterBar + HoldingsChart + HoldingsTable to
the new Pinia store. Reactive fetches per spec: wallet change reloads
both endpoints, range/metric/mints reload only timeseries. Row click in
table drills the chart down to that mint."
git push -u origin feat/dashboard-task-15-view
gh pr create --fill
gh pr merge --merge --delete-branch
git checkout master && git pull --ff-only
```

---

## Task 16: Documentation update

**Files:**
- Modify: `docs/business-logic.md`
- Modify: `docs/architecture.md`
- Modify: `docs/journal.md`

- [ ] **Step 1: Branch**

```bash
git checkout -b docs/dashboard-update
```

- [ ] **Step 2: Append section to `docs/business-logic.md`**

Append at the end of the file:

```markdown
## Dashboard aggregation

The Dashboard reconstructs both the current holdings snapshot and the
historical time series directly from the `transfers` table — no
materialised store. The default exclusion mask is the same one used by
the Transfers list: `is_spam = false AND is_blocked = false AND is_rent_overhead = false AND visible = true`.

- **Current holdings:** per `(mint)`, `SUM(amount × sign(direction))`,
  filtered with `HAVING balance > 0`. Wallet ids surfaced as `array_agg(DISTINCT)`.
  USD value = `balance × current_price` from `adapters/prices.fetchCurrent`
  (DefiLlama, 5-min TTL cache). Mints with no fresh price are reported in
  `priceErrors` and excluded from the total.
- **Time series (holdings):** flows bucketised by `date_trunc(granularity, block_time)`
  with the per-mint last-observed `price_usd` carried forward. An
  `opening` query computes balance just before `range_start` so short
  ranges still render absolute balances.
- **Time series (netflow):** signed `SUM(amount × sign × price_usd)` per
  bucket; opening balance is **not** applied. USD is null when no
  transfer in the bucket carries a price.
- **Granularity rule:** `30D`/`3M` → day, `9M`/`1Y` → week, `ALL` → month.
- **Negative reconstructed balances** are dropped from /holdings via
  `HAVING > 0` and surfaced as a one-time server-log warning per request
  in /timeseries — they are usually a sign of an unmarked rent-overhead
  leg or a missed token drop.
```

- [ ] **Step 3: Update `docs/architecture.md`**

In `docs/architecture.md`, locate the "API endpoints" / routes overview section (or, if no such section exists, add one near the top under "Backend"). Add a bullet:

```markdown
- `GET /api/dashboard/holdings`, `GET /api/dashboard/timeseries` — Dashboard
  aggregation. Both rely on the existing `transfers` table; no migration.
  Live USD prices via `adapters/prices.fetchCurrent` with a 5-minute
  in-memory TTL cache.
```

- [ ] **Step 4: Add an entry to the top of `docs/journal.md`**

Insert at the top of the file (above any existing entries):

```markdown
## 2026-05-06 — Dashboard

Replaced the placeholder Dashboard with a real aggregate view. Two new
GET endpoints under `/api/dashboard` (`holdings`, `timeseries`), both
reading from the existing `transfers` table — no schema migration. Live
prices from a new `adapters/prices.fetchCurrent` (DefiLlama batch with
5-min TTL cache). Frontend uses ECharts via `vue-echarts`, a new Pinia
store `stores/dashboard` with persisted filters, and three new reusable
pieces: `WalletMultiSelect`, `AssetMultiSelect`, `KpiStrip` /
`HoldingsTable` / `HoldingsChart`. Spec at
`docs/specs/2026-05-06-dashboard-design.md`.
```

- [ ] **Step 5: Commit, push, PR, merge**

```bash
git add docs/business-logic.md docs/architecture.md docs/journal.md
git commit -m "docs(dashboard): document aggregation rules and endpoints

- business-logic.md: add \"Dashboard aggregation\" section.
- architecture.md: list the two new endpoints + cache.
- journal.md: 2026-05-06 entry."
git push -u origin docs/dashboard-update
gh pr create --fill
gh pr merge --merge --delete-branch
git checkout master && git pull --ff-only
```

---

## Final checklist (after all tasks merged)

- [ ] `npm run typecheck` — green in both workspaces.
- [ ] `npm test` — all suites pass.
- [ ] `/dashboard` loads at `http://localhost:5173/dashboard` with KPI, filter bar, chart, and table.
- [ ] Total USD on Dashboard ≈ sum of `valueUsd` rows in HoldingsTable (within rounding).
- [ ] Range tabs switch without page reload.
- [ ] Stacked ↔ Lines toggle preserves the selected mints.
- [ ] Wallet multi-select changes KPI + chart, not the holdings table per-row dots.
- [ ] After syncing a new wallet, manual page reload shows the new data.
- [ ] Mobile width ≤640 px: KPI 2×2, filter bar wraps, chart keeps 16:9, table scrolls horizontally.

---

## Self-review notes

- **Spec coverage:** every section of `2026-05-06-dashboard-design.md` is mapped — §3 architecture (Tasks 1–5 backend, 6–15 frontend), §4 data sources (Tasks 1–4), §5 API (Task 5), §6 frontend (Tasks 6–15), §7 edge cases (covered by tests in 2/3/4 + manual checklist), §8 perf (manual checklist), §9 security (Task 5 ownership check + 401 from existing middleware), §10 testing (Tasks 1–4, 7, 11, 12), §11 constants (Task 6), §13 implementation outline mirrors task ordering.
- **Type/name consistency:** `DashboardRange`, `DashboardMetric`, `DashboardMode`, `DashboardGranularity`, `Holding`, `HoldingsResponse`, `TimeseriesResponse`, `TimeseriesPoint`, `TimeseriesSeries` are defined identically in backend (Task 3) and frontend (Task 6). Store fields and component prop names match the spec §6.1/§6.2.
- **No placeholders:** every task contains complete code blocks; no "TBD" or "similar to". Migration example in docs/context.md (line about 0006) was unrelated to this plan.
