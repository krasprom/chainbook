# Dashboard — design spec

**Date:** 2026-05-06
**Author:** Leonid Krassovitski
**Status:** approved (brainstorming) → ready for implementation plan
**Branch (this spec):** `docs/dashboard-design-spec`

## 1. Goal & scope

Replace the current placeholder `DashboardView.vue` with a real aggregate
view across all of the user's Solana wallets:

- Historical movement of selected tokens (chart + parallel table).
- Current holdings panel with USD value per asset and total portfolio USD.
- Time-range selector: `30D / 3M / 9M / 1Y / All`.
- Asset and wallet multi-select filters.
- Default selection: SOL + USDC + USDT.

Out of scope for this spec:
- Auto-refresh after sync completion (manual reload acceptable for MVP).
- Per-asset detail page / drill-down screen.
- Native-units display mode in the chart.
- Off-Solana chains.

## 2. Definitions & metric semantics

The chart supports two metrics, switchable via a tab inside the chart card:

| Metric | What is plotted | Default? |
|---|---|---|
| **Holdings** | Reconstructed balance per asset over time, valued in USD | yes |
| **Net flow** | Inflow − outflow per bucket, USD, signed bars (stacked by sign) | no |

For Holdings, two display modes (toggle):

- `Stacked` (default): stacked area, top edge = total portfolio USD.
- `Lines`: one line per asset, same Y-axis (USD).

Native-units mode is intentionally excluded from this iteration.

## 3. Architecture overview

```
Frontend (Vue 3 + Pinia)
  └── views/DashboardView.vue
        ├── KpiStrip         (Total USD, ΔPeriod, holdings count, wallets count)
        ├── DashboardFilterBar (range tabs, wallet multiselect, asset multiselect, metric tabs)
        ├── HoldingsChart    (vue-echarts wrapper; stacked area / lines / signed bars)
        └── HoldingsTable    (current holdings, sortable, drill-down)
                          ▲
                          │ stores/dashboard.ts (Pinia, persisted filters)
                          │
            HTTP (api/client.ts, JWT)
                          ▼
Backend (Express)
  └── routes/dashboard.ts
        ├── GET /api/dashboard/holdings    → services/dashboard.getHoldings()
        └── GET /api/dashboard/timeseries  → services/dashboard.getTimeseries()
                                          ▲
                                          │
                            adapters/prices.fetchCurrent (DefiLlama, in-memory TTL=5min)
                            db: transfers (existing schema, no migration)
```

No DB migration. No new env vars. Reuses existing auth middleware,
DefiLlama adapter (extended with `fetchCurrent`), and Drizzle schema.

## 4. Data sources

### 4.1 Current holdings
Reconstructed from `transfers` rows with the standard exclusion mask:

```sql
SELECT mint, symbol, decimals,
       SUM(amount * CASE direction WHEN 'in' THEN 1 ELSE -1 END) AS balance,
       array_agg(DISTINCT wallet_id) AS wallet_ids
FROM transfers
WHERE user_id = $1
  AND visible = true
  AND is_spam = false
  AND is_blocked = false
  AND is_rent_overhead = false
  AND ($2::uuid[] IS NULL OR wallet_id = ANY($2))
GROUP BY mint, symbol, decimals
HAVING SUM(amount * CASE direction WHEN 'in' THEN 1 ELSE -1 END) > 0;
```

Live prices come from `adapters/prices.fetchCurrent(mints)` (new). The
existing DefiLlama batch endpoint is reused; in-memory TTL cache 5 min;
batch timeout 3000 ms; mints whose price did not arrive are returned with
`priceUsd=null` and listed in `priceErrors`.

### 4.2 Historical time series
Two CTEs over `transfers`:

1. `flows` — bucketised deltas by `date_trunc(granularity, block_time)` for
   the requested range. Also pulls the most-recent in-bucket `price_usd`
   per mint via `array_agg ORDER BY block_time DESC FILTER NULL`.
2. `opening` — total balance per mint just before `range_start`, so that
   short ranges still render correct absolute balances (not deltas-from-zero).

Cumulative sum is computed in JS (`Map<mint, runningUnits>`), then USD
value per bucket = `units × (last_price | currentPrice fallback)`.

For `metric=netflow`, USD = `Σ amount_signed × price_usd_at_transfer`
aggregated by bucket; bars rendered ±0.

### 4.3 Granularity rule
| Range | Granularity |
|---|---|
| 30D, 3M | day |
| 9M, 1Y | week |
| ALL | month |

Server returns chosen granularity in the response so the frontend can label
axes consistently.

## 5. API surface

### 5.1 `GET /api/dashboard/holdings`

**Auth:** required (JWT).
**Query (zod):**
```ts
{
  walletIds: z.array(z.string().uuid()).optional()
}
```
If provided, every id is verified to belong to `req.auth.userId` (single
`SELECT … WHERE user_id=$1 AND id = ANY($2)`); 403 on mismatch.

**Response:**
```ts
{
  holdings: Array<{
    mint: string;
    symbol: string | null;
    decimals: number;
    balance: string;            // numeric (postgres precision preserved)
    priceUsd: number | null;
    valueUsd: number | null;
    walletIds: string[];
  }>;
  totals: { totalUsd: number; holdingsCount: number };
  priceErrors: string[];        // mints with no price (UI shows ⚠)
  pricedAt: string;             // ISO 8601
}
```

### 5.2 `GET /api/dashboard/timeseries`

**Query (zod):**
```ts
{
  metric: z.enum(['holdings', 'netflow']),
  range:  z.enum(['30D','3M','9M','1Y','ALL']),
  walletIds: z.array(z.string().uuid()).optional(),
  mints: z.array(z.string().min(32).max(80)).optional()
}
```

**Response:**
```ts
{
  metric: 'holdings' | 'netflow';
  granularity: 'day' | 'week' | 'month';
  range: { from: string; to: string };  // ISO 8601
  series: Array<{
    mint: string;
    symbol: string | null;
    points: Array<{ t: string; units: string; usd: number | null }>;
  }>;
  totals: {
    startUsd: number;     // value at range[0]
    endUsd:   number;     // value at range[-1]
    deltaUsd: number;     // endUsd − startUsd
    deltaPct: number;     // 0 if startUsd === 0
  };
}
```

### 5.3 Filtering rules (both endpoints)
Always exclude: `is_spam`, `is_blocked`, `is_rent_overhead`, `visible=false`.
Same default mask as the Transfers page.

## 6. Frontend design

### 6.1 Pinia store: `stores/dashboard.ts`
```ts
state {
  filters: {
    range: '30D'|'3M'|'9M'|'1Y'|'ALL';   // default '3M'
    walletIds: string[] | null;          // null = all
    mints: string[];                     // default = SOL + USDC + USDT
    metric: 'holdings' | 'netflow';      // default 'holdings'
    mode:   'stacked'  | 'lines';        // default 'stacked'
    hideDust: boolean;                   // default true
  };
  holdings:   HoldingsResponse | null;
  timeseries: TimeseriesResponse | null;
  loading:    { holdings: boolean; timeseries: boolean };
  error:      { holdings: string | null; timeseries: string | null };
}
```
- Persistence key: `chainbook.dashboard.filters.v1`.
- `reset()` invoked from `AppLayout` on `auth.user.id` change (per
  docs/context.md «Pinia reset on auth»).
- Mutations debounce 150 ms, except `range/metric/mode` which fire instantly.
- `AbortController` per endpoint; the previous request is aborted on a
  new fetch so loading flags reflect the latest only.

### 6.2 Components

**`views/DashboardView.vue`** — page shell, replaces placeholder. Triggers
`loadHoldings()` and `loadTimeseries()` on mount and on filter changes.

**`components/dashboard/KpiStrip.vue`**
Four tiles: `Total USD`, `Δ Period (USD + %)`, `Holdings count`, `Wallets count`.
Δ colour: `--color-success` if up, `--color-danger` if down. Skeleton at
`loading.holdings`.

**`components/dashboard/DashboardFilterBar.vue`**
Left-to-right: range segmented control, `WalletMultiSelect`,
`AssetMultiSelect`, metric tabs (Holdings | Net flow). All controls share
`var(--control-h)`.

**`components/common/WalletMultiSelect.vue`** (new, follows `TypeMultiSelect`)
- Trigger: colour dots + `«All wallets»` / `«2 of 3»`.
- Popover: `[●  Label  …addrTail]` rows, checkboxes, `All` / `None`.
- Per-wallet colour from `wallet.colorHex` (existing field).

**`components/common/AssetMultiSelect.vue`** (new)
- Trigger: chips for first 3 selected + «+N more».
- Popover with search box and four groups:
  - **SOL** (pinned top)
  - **Stablecoins** — only those the user has ever transacted: USDC, USDT,
    PYUSD, USDS, EURC.
  - **Held now** — `valueUsd > 0`, sorted by `valueUsd desc`.
  - **Historical** — collapsed by default; ever-seen mints with current
    balance 0.
- Actions: `Select all visible`, `Clear`.

**`components/dashboard/HoldingsChart.vue`** — ECharts via `vue-echarts`.

Tree-shaken imports (no full bundle):
```ts
import { use } from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import { LineChart, BarChart } from 'echarts/charts';
import {
  GridComponent, TooltipComponent, LegendComponent,
  DataZoomComponent
} from 'echarts/components';
use([CanvasRenderer, LineChart, BarChart,
     GridComponent, TooltipComponent, LegendComponent, DataZoomComponent]);
```

Theming overlay: transparent background, Inter font family,
`axisLine.color: var(--color-border-strong)`,
`splitLine.color: var(--color-border)`, dataZoom handle uses
`var(--color-accent)`.

Per-mint stable colour: `palette[hash(mint) % palette.length]`. Fixed
overrides: SOL `#7d4eb8`, USDC `#5d8b9f`, USDT `#5d8b6e`, PYUSD `#7a6c9b`.
Palette = 12 warm/cool muted tones tested against cream background.

Tooltip: date header, then per series `symbol — units (mono) — $usd —
%-of-stack`.

`metric=holdings` → `LineChart` with `areaStyle` when `mode=stacked`,
plain lines when `mode=lines`.
`metric=netflow` → `BarChart` stacked-by-sign, ±0 axis.

**`components/dashboard/HoldingsTable.vue`**
Columns: `Asset` (symbol + short mint) · `Wallets` (dots + count) ·
`Balance` (native, `.mono`) · `Price` (USD) · `USD value` (`.mono num`,
right-aligned) · `% portfolio` (mini progress bar). Default sort
`valueUsd desc`. `Hide dust < $1` toggle (top-right of card). Click on a
row → `dashboardStore.setMints([mint])` + smooth-scroll to chart.

### 6.3 Reactive flow
```
filters.walletIds  → loadHoldings + loadTimeseries
filters.range/metric/mints/mode → loadTimeseries
filters.hideDust  → render-time only, no fetch
auth.user.id changes → store.reset()
```

### 6.4 Loading & error UX
- First load: skeleton blocks for KPI and chart, table shows "Loading…".
- Subsequent loads: previous data remains, `Updating…` badge in chart
  card top-right.
- Fetch error: inline alert inside the chart card with `Retry` button.
  No toast (context matters more than visibility).

### 6.5 Layout & responsiveness
- Cards: `var(--color-bg-elev)`, `1px solid var(--color-border)`,
  `border-radius: 12px`, `padding: 18px 20px`, `box-shadow: var(--shadow-card)`.
- Inter-section gap 16 px in the main `.view` grid.
- Mobile (≤640 px): KPI strip becomes 2×2; filter bar wraps; chart keeps
  16:9; table scrolls horizontally.

## 7. Edge cases

| Case | Handling |
|---|---|
| Brand-new user, 0 wallets | Empty state with CTA → `/configuration` |
| Wallets exist, never synced | Empty state with `Sync all` CTA |
| `range=ALL` with one week of history | Effective `from` = first `block_time` |
| All assets filtered out | `series=[]`; chart shows "No data for current filters" |
| DefiLlama 5xx / timeout | Affected mints get `priceUsd=null`; total computed from priced subset; `priceErrors` populated; UI ⚠ banner with Retry |
| Transfer with `priceUsd=null` (legacy) | Holdings: last-observed price per mint, fallback to current price; Netflow USD: skipped (units still counted) |
| Negative reconstructed balance | Trimmed by `HAVING > 0` in /holdings; left visible in /timeseries to expose anomaly; one warning per response in server logs |
| Concurrent requests (rapid filter clicks) | Per-endpoint AbortController in store; only the latest response wins |
| 401 mid-flight | Existing `api/client.ts` redirects to `/login` |
| Wallet deleted | `transfers` cascade-deleted by FK; nothing to display |

## 8. Performance

Targets:
- `/api/dashboard/holdings` p95 ≤ 200 ms (≤ 50 ms with cache hit).
- `/api/dashboard/timeseries` p95 ≤ 400 ms for `range=1Y` × 5 mints.

Existing indexes are sufficient: `idx_transfers_user`, `idx_transfers_block_time`,
`idx_transfers_mint`. A composite `(user_id, mint, block_time)` will be
considered only after measured regression with `EXPLAIN ANALYZE` on real
volumes — not added preemptively.

Frontend: ECharts `CanvasRenderer` (not SVG); ~365 buckets × 5 series
renders well under one frame.

## 9. Security

- All endpoints behind `requireAuth`. `userId` is taken from
  `req.auth.userId`, never from query.
- `walletIds` and `mints` validated as `uuid[]` and `string[]` (length-
  bounded). For `walletIds`, ownership is verified by a single SELECT
  before any aggregation; 403 on mismatch.

## 10. Testing

### Backend (vitest)
- `dashboard-holdings.test.ts`
  - Single-wallet reconstruction, in/out/swap legs.
  - Exclusion mask: spam / blocked / rent_overhead / visible=false.
  - Multi-wallet aggregation; wallet-id filter.
  - `HAVING > 0` removes negative reconstructions.
  - DefiLlama mock: full success, partial failure, full timeout.
- `dashboard-timeseries.test.ts`
  - Cumulative correctness over 3 sample buckets.
  - Opening balance respected for short ranges.
  - Granularity selection per range.
  - Net-flow signs.
  - mints filter sub-selection.
  - Empty period.
- `prices-current.test.ts`
  - In-memory cache TTL=5 min behaviour.

### Frontend (vitest + happy-dom)
- `dashboard-store.test.ts`
  - Filter persistence in localStorage; round-trip load.
  - `setMints` persists and triggers `loadTimeseries`.
  - `reset()` clears state and storage key.
- `HoldingsTable.test.ts`
  - `hideDust=true` filters `valueUsd < 1`.
  - Row click invokes `setMints`.
  - `priceUsd=null` rendered as `—`.
- `KpiStrip.test.ts`
  - `deltaUsd > 0` → success class; otherwise danger class.

ECharts component is not unit-tested (canvas/jsdom limits); covered by
manual QA.

### Manual QA
- Total USD on dashboard matches sum of recent transfers within ±5 %
  (justified by historical-vs-current price drift).
- Range tabs switch without page reload.
- Stacked ↔ Lines toggle preserves the selected mints.
- Wallet multi-select affects KPI and chart but not the holdings table's
  per-row dots.
- After syncing a new wallet, manual page reload reflects new data.
- Mobile (≤640 px): everything readable, no horizontal scroll on body.

## 11. Constants and defaults

Default selected mints (Solana mainnet):
- SOL (native): `So11111111111111111111111111111111111111112`
- USDC: `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`
- USDT: `Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB`

Stablecoin group (shown in dropdown):
- PYUSD: `2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo`
- USDS: `USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA`
- EURC: `HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr`

Default range: `3M`. Default mode: `stacked`. Default `hideDust`: true.

## 12. Open questions / future work

- Auto-refresh dashboard on sync completion (would require existing
  notifications channel or a small SSE endpoint).
- Native-units chart mode (per-asset Y-axis or normalised %).
- Per-asset detail screen with deeper stats (cost basis, realised PnL).
- Off-Solana chains (architecture is mint-agnostic, but DefiLlama and
  Helius parts assume Solana).

## 13. Implementation outline

To be detailed in a follow-up plan document.
At a high level, work splits cleanly along the architecture diagram:

1. Backend service `services/dashboard.ts` + `routes/dashboard.ts` + zod
   schemas + `prices.fetchCurrent` extension (with tests).
2. Pinia store `stores/dashboard.ts` + `api/client` typings.
3. Components: `KpiStrip`, `WalletMultiSelect`, `AssetMultiSelect`,
   `HoldingsChart`, `HoldingsTable`, `DashboardFilterBar`, then wire up
   `DashboardView`.
4. Manual QA + docs update (`docs/business-logic.md`, `docs/architecture.md`,
   `docs/journal.md` entry on top).

Each piece lands in its own mini-PR per workflow conventions.
