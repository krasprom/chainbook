<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { TimeseriesResponse, DashboardMetric } from '@/types/api';
import TableSkeleton from '@/components/common/TableSkeleton.vue';

const props = defineProps<{
  data: TimeseriesResponse | null;
  /** True during initial load (no `data` yet). On refetch with data
   *  present we keep the current rows visible — no flicker. */
  loading?: boolean;
  metric: DashboardMetric;
  /** Mints from the filter bar (1 or 2). */
  mints: string[];
  /** Display symbols, parallel to `mints`. */
  symbols: string[];
  unit: 'native' | 'usd';
}>();

// Active mint for the table when 2 are selected. Defaults to the
// primary; resets when the filter set changes (e.g. user swaps
// secondary or removes it).
const activeMint = ref<string>(props.mints[0] ?? '');
watch(() => props.mints.join(','), () => {
  if (!props.mints.includes(activeMint.value)) {
    activeMint.value = props.mints[0] ?? '';
  }
});

const activeIndex = computed(() => Math.max(0, props.mints.indexOf(activeMint.value)));
const activeSymbol = computed(() => props.symbols[activeIndex.value] ?? props.symbols[0] ?? '');

interface Row {
  t: string;
  date: string;
  epochLabel: string;
  value: number | null;
  change: number | null;
  /** Percent change vs the previous bucket; null when prev is 0 / missing. */
  changePct: number | null;
  /** Cumulative displacement from the first bucket to this one.
   *  - For metric=holdings: current_value − first_value (since each point IS
   *    the cumulative balance — this expresses "how much has it moved since
   *    the start of the period").
   *  - For metric=netflow: running SUM of bucket flows from start to current
   *    (running cumulative net flow). */
  cumulative: number | null;
}

function formatEpochs(e: { from: number; to: number } | null): string {
  if (!e) return '—';
  return e.from === e.to ? String(e.from) : `${e.from}–${e.to}`;
}

const rows = computed<Row[]>(() => {
  const series = props.data?.series.find((s) => s.mint === activeMint.value)
    ?? props.data?.series[0];
  if (!series) return [];
  let prev: number | null = null;
  let firstValue: number | null = null;
  let runningSum = 0;
  // Build chronologically so 'change vs prev' / 'cumulative from start' are
  // correct, then reverse for display — newest bucket on top.
  const chronological = series.points.map((p) => {
    const value = props.unit === 'usd' ? (p.usd ?? null) : Number(p.units);
    const change = prev !== null && value !== null ? value - prev : null;
    const changePct = prev !== null && prev !== 0 && value !== null
      ? ((value - prev) / Math.abs(prev)) * 100
      : null;
    if (firstValue === null && value !== null) firstValue = value;
    if (props.metric === 'netflow' && value !== null) runningSum += value;
    const cumulative = props.metric === 'holdings'
      ? (value !== null && firstValue !== null ? value - firstValue : null)
      : (value !== null ? runningSum : null);
    prev = value;
    return {
      t: p.t,
      date: formatDate(p.t, props.data!.granularity),
      epochLabel: formatEpochs(p.epochs),
      value,
      change,
      changePct,
      cumulative,
    };
  });
  return chronological.reverse();
});

function formatDate(iso: string, granularity: 'day' | 'week' | 'month'): string {
  const d = new Date(iso);
  if (granularity === 'month') {
    return d.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
  }
  return d.toISOString().slice(0, 10);
}

function fmtUnits(n: number): string {
  return n.toLocaleString('en-US', { maximumFractionDigits: 6 });
}
function fmtUsd(n: number): string {
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
}
function fmtCell(v: number | null): string {
  if (v === null) return '—';
  if (props.unit === 'usd') return (v >= 0 ? '' : '−') + fmtUsd(Math.abs(v));
  return (v >= 0 ? '' : '−') + fmtUnits(Math.abs(v));
}
function fmtChange(v: number | null): string {
  if (v === null) return '—';
  if (v === 0) return '0';
  const sign = v > 0 ? '+' : '−';
  const abs = Math.abs(v);
  return sign + (props.unit === 'usd' ? fmtUsd(abs) : fmtUnits(abs));
}
function fmtPct(v: number | null): string {
  if (v === null) return '—';
  const abs = Math.abs(v).toFixed(2);
  if (v > 0) return `+${abs}%`;
  if (v < 0) return `−${abs}%`;
  return '0%';
}
function changeClass(v: number | null): string {
  if (v === null || v === 0) return '';
  return v > 0 ? 'pos' : 'neg';
}

const headerLabel = computed(() => {
  const u = props.unit === 'usd' ? 'USD' : activeSymbol.value;
  return props.metric === 'holdings' ? `Balance (${u})` : `Net flow (${u})`;
});

// Cumulative column header changes meaning per metric — keep it self-explanatory.
const cumulativeHeader = computed(() =>
  props.metric === 'holdings' ? 'Δ from start' : 'Σ cumulative',
);
const cumulativeTitle = computed(() =>
  props.metric === 'holdings'
    ? 'Change in balance versus the first bucket of the visible period'
    : 'Running sum of net flow from the first bucket to this one',
);
</script>

<template>
  <section class="card">
    <div v-if="mints.length > 1" class="asset-toggle" role="tablist" aria-label="Asset for table">
      <button
        v-for="(m, i) in mints"
        :key="m"
        type="button"
        role="tab"
        class="asset-tab"
        :class="{ active: activeMint === m }"
        :aria-selected="activeMint === m"
        @click="activeMint = m"
      >{{ symbols[i] ?? m.slice(0, 4) }}</button>
    </div>
    <TableSkeleton v-if="loading && !data" :columns="6" :rows="6" />
    <table v-else>
      <thead>
        <tr>
          <th>Date</th>
          <th class="num" title="Solana mainnet epoch number(s) covered by transfers in this bucket">Epoch</th>
          <th class="num">{{ headerLabel }}</th>
          <th class="num" title="Absolute change vs the previous bucket">Δ vs prev</th>
          <th class="num" title="Percent change vs the previous bucket">Δ %</th>
          <th class="num" :title="cumulativeTitle">{{ cumulativeHeader }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-if="rows.length === 0">
          <td colspan="6" class="empty">No data for current filters.</td>
        </tr>
        <tr v-for="r in rows" :key="r.t">
          <td>{{ r.date }}</td>
          <td class="num mono epoch-cell">{{ r.epochLabel }}</td>
          <td class="num mono" :class="{ neg: r.value !== null && r.value < 0 }">{{ fmtCell(r.value) }}</td>
          <td class="num mono" :class="changeClass(r.change)">{{ fmtChange(r.change) }}</td>
          <td class="num mono" :class="changeClass(r.changePct)">{{ fmtPct(r.changePct) }}</td>
          <td class="num mono" :class="changeClass(r.cumulative)">{{ fmtChange(r.cumulative) }}</td>
        </tr>
      </tbody>
    </table>
  </section>
</template>

<style scoped>
.card {
  background: var(--color-bg-elev);
  border: 12px solid var(--color-bg-elev);
  outline: 1px solid var(--color-border);
  border-radius: 10px;
  padding: 0 20px 16px;
  box-shadow: var(--shadow-card);
}
table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 13px; }
/* Six numeric columns can't compress below ~520px — scroll the table
   inside the card instead of stretching the page. */
@media (max-width: 720px) {
  .card { overflow-x: auto; }
  table { min-width: 520px; }
  tbody td, thead th { white-space: nowrap; }
}
thead th {
  text-align: left; font-weight: 600;
  font-size: 11px; text-transform: uppercase;
  letter-spacing: 0.06em; color: var(--color-fg-faint);
  padding: 14px 14px;
  border-bottom: 1px solid var(--color-border);
}
tbody td { padding: 14px 14px; border-bottom: 1px solid var(--color-border); }
tbody tr:last-child td { border-bottom: 0; }
.num { text-align: right; }
.empty { text-align: center; color: var(--color-fg-faint); padding: 24px 0; }
.neg { color: var(--color-danger); }
.pos { color: var(--color-success); }
.epoch-cell { color: var(--color-fg-muted); }
.asset-toggle {
  display: inline-flex;
  margin: 12px 0 4px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  overflow: hidden;
  background: var(--color-bg);
  height: 28px;
}
.asset-tab {
  height: 100%;
  padding: 0 12px;
  border: 0;
  background: transparent;
  font-size: 11px;
  font-weight: 500;
  color: var(--color-fg-muted);
  cursor: pointer;
}
.asset-tab + .asset-tab { border-left: 1px solid var(--color-border); }
.asset-tab.active {
  background: var(--color-accent);
  color: var(--color-on-accent);
}
.asset-tab:not(.active):hover {
  background: var(--color-surface-2);
  color: var(--color-fg);
}
</style>
