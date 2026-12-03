<script setup lang="ts">
import { computed, shallowRef } from 'vue';
import { use } from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import { LineChart, BarChart } from 'echarts/charts';
import {
  GridComponent, TooltipComponent, LegendComponent,
} from 'echarts/components';
import VChart from 'vue-echarts';
import type { TimeseriesResponse, TimeseriesSeries, DashboardMetric } from '@/types/api';
import { colorForMint } from '@/lib/dashboard-defaults';
import { renderHoldingsTooltip } from '@/lib/chart-tooltip';
import { useIsMobile } from '@/composables/useMediaQuery';

use([CanvasRenderer, LineChart, BarChart,
  GridComponent, TooltipComponent, LegendComponent]);

const props = defineProps<{
  data: TimeseriesResponse | null;
  metric: DashboardMetric;
  /** Selected mints (1 or 2). The first is plotted against the left
   *  Y-axis, the second against the right. */
  mints: string[];
  /** Display symbols, parallel to `mints`. */
  symbols: string[];
  /** 'native' = Y in token units; 'usd' = Y in USD value (using point.usd). */
  unit: 'native' | 'usd';
  granularity: 'day' | 'month';
  loading: boolean;
  errorMessage: string | null;
}>();
const emit = defineEmits<{
  (e: 'retry'): void;
  (e: 'update:metric', v: DashboardMetric): void;
  (e: 'update:unit', v: 'native' | 'usd'): void;
  (e: 'update:granularity', v: 'day' | 'month'): void;
}>();

const chartRef = shallowRef<InstanceType<typeof VChart> | null>(null);
// Phone: tighter grid + smaller axis text so the plot area stays usable
// at 390px. Reactive — the option recomputes on breakpoint change.
const isMobile = useIsMobile();

function fmtUnits(n: number): string {
  return n.toLocaleString('en-US', { maximumFractionDigits: 6 });
}
function fmtUnitsShort(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(2)}k`;
  if (abs >= 1) return n.toFixed(2);
  if (abs === 0) return '0';
  return n.toPrecision(3);
}
function fmtUsd(n: number): string {
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
}
function fmtUsdShort(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `$${(n / 1_000).toFixed(2)}k`;
  return fmtUsd(n);
}

interface PreparedSeries {
  mint: string;
  symbol: string;
  color: string;
  data: [string, number | null][];
  series: TimeseriesSeries;
  yAxisIndex: number;
}

const prepared = computed<PreparedSeries[]>(() => {
  const d = props.data;
  if (!d) return [];
  const out: PreparedSeries[] = [];
  // Honour the order the user picked in the filter, regardless of how
  // backend orders its series response.
  for (let i = 0; i < Math.min(props.mints.length, 2); i++) {
    const mint = props.mints[i]!;
    const series = d.series.find((s) => s.mint === mint);
    if (!series) continue;
    const symbol = props.symbols[i] ?? series.symbol ?? mint.slice(0, 6);
    const isUsd = props.unit === 'usd';
    const data = series.points.map((p): [string, number | null] => {
      const v = isUsd ? (p.usd ?? null) : Number(p.units);
      return [p.t, v];
    });
    out.push({
      mint,
      symbol,
      color: colorForMint(mint),
      data,
      series,
      yAxisIndex: i,
    });
  }
  return out;
});

const seriesLabelFor = (s: PreparedSeries) => {
  const base = props.metric === 'holdings' ? 'Balance' : 'Net flow';
  return `${s.symbol} · ${base}`;
};

const option = computed(() => {
  const items = prepared.value;
  if (items.length === 0) return null;
  const isBar = props.metric === 'netflow';
  const isUsd = props.unit === 'usd';
  const fmtVal = isUsd ? fmtUsd : fmtUnits;
  const fmtShort = isUsd ? fmtUsdShort : fmtUnitsShort;

  // Solana epoch boundaries — pulled from the primary series. Drawn
  // on series[0]'s markLine so it spans the full plot height.
  const epochMarkers: { xAxis: string; label?: { formatter: string } }[] = [];
  const primaryPoints = items[0]!.series.points;
  let prevEpochTo = -1;
  for (const p of primaryPoints) {
    if (!p.epochs) continue;
    if (prevEpochTo >= 0 && p.epochs.from > prevEpochTo) {
      epochMarkers.push({ xAxis: p.t, label: { formatter: `e${p.epochs.from}` } });
    }
    prevEpochTo = p.epochs.to;
  }
  const markLine = epochMarkers.length > 0
    ? {
        silent: true,
        symbol: 'none' as const,
        lineStyle: { color: '#b8b8b8', type: 'dashed' as const, width: 1, opacity: 0.6 },
        label: {
          show: true, position: 'insideEndTop' as const,
          color: '#000000', fontSize: 10,
          backgroundColor: 'rgba(255,255,255,0.7)', padding: [1, 3],
          borderRadius: 2,
        },
        data: epochMarkers,
      }
    : undefined;

  const legendNames = items.map(seriesLabelFor);

  const echartsSeries = items.map((it, idx) => {
    const name = seriesLabelFor(it);
    if (isBar) {
      return {
        name, type: 'bar' as const, data: it.data,
        yAxisIndex: it.yAxisIndex,
        itemStyle: {
          color: (params: { value: [string, number] }) =>
            (params.value[1] ?? 0) >= 0 ? it.color : 'var(--color-danger)',
        },
        ...(idx === 0 && markLine ? { markLine } : {}),
      };
    }
    return {
      name, type: 'line' as const,
      smooth: true,
      showSymbol: false,
      yAxisIndex: it.yAxisIndex,
      lineStyle: { color: it.color, width: 2 },
      itemStyle: { color: it.color },
      data: it.data,
      ...(idx === 0 && markLine ? { markLine } : {}),
    };
  });

  // Up to 2 Y-axes. Second one is on the right and shares no gridlines
  // with the first to avoid visual confusion when scales differ.
  const yAxis = items.map((it, idx) => ({
    type: 'value' as const,
    position: idx === 0 ? ('left' as const) : ('right' as const),
    axisLine: { show: false },
    axisLabel: {
      color: it.color,
      fontSize: isMobile.value ? 10 : 12,
      formatter: (v: number) => fmtShort(v),
    },
    splitLine: idx === 0 ? { lineStyle: { color: '#d6d6d6' } } : { show: false },
    name: items.length > 1 ? it.symbol : undefined,
    nameTextStyle: { color: it.color, fontSize: 11, fontWeight: 500 },
    nameLocation: 'end' as const,
  }));

  return {
    backgroundColor: 'transparent',
    textStyle: { fontFamily: 'Inter, system-ui, sans-serif' },
    // Phone: containLabel folds the axis labels into the grid box, so a
    // small symmetric left/right inset reads as an even container instead
    // of the plot hugging the right edge.
    grid: isMobile.value
      ? { left: 8, right: 8, top: items.length > 1 ? 32 : 24, bottom: 48, containLabel: true }
      : {
          left: 60,
          right: items.length > 1 ? 60 : 16,
          top: items.length > 1 ? 32 : 24,
          bottom: 56,
        },
    legend: {
      bottom: 4, left: 'center',
      icon: 'roundRect',
      itemWidth: 10, itemHeight: 10,
      textStyle: { color: '#000000', fontSize: 11 },
      data: legendNames,
    },
    tooltip: {
      trigger: 'axis',
      backgroundColor: '#ffffff',
      borderColor: '#d6d6d6',
      textStyle: { color: '#000000', fontSize: 12 },
      // seriesName carries the on-chain token symbol (attacker-controllable via
      // a dusted token); the renderer HTML-escapes it — see chart-tooltip.ts.
      formatter: (rows: Array<{ axisValue: string; value: [string, number | null]; color: string; seriesName: string; seriesIndex: number }>) =>
        renderHoldingsTooltip(rows, fmtVal),
    },
    xAxis: {
      type: 'time',
      axisLine: { lineStyle: { color: '#b8b8b8' } },
      axisLabel: { color: '#000000', fontSize: isMobile.value ? 10 : 12 },
      splitLine: { show: true, lineStyle: { color: '#e7e7e7', type: 'dashed' } },
    },
    yAxis,
    series: echartsSeries,
  };
});

const headerTitle = computed(() => {
  if (prepared.value.length === 0) return props.symbols[0] ?? '';
  if (prepared.value.length === 1) return prepared.value[0]!.symbol;
  return `${prepared.value[0]!.symbol} & ${prepared.value[1]!.symbol}`;
});
</script>

<template>
  <section class="card">
    <header class="head">
      <div class="title-block">
        <h3 class="title">{{ headerTitle }}</h3>
        <span v-if="loading && data" class="updating">Updating…</span>
      </div>
      <div class="controls">
        <div class="seg" role="tablist" aria-label="Metric">
          <button
            type="button"
            :class="{ active: metric === 'holdings' }"
            @click="emit('update:metric', 'holdings')"
          >Holdings</button>
          <button
            type="button"
            :class="{ active: metric === 'netflow' }"
            @click="emit('update:metric', 'netflow')"
          >Net flow</button>
        </div>
        <div class="seg" role="tablist" aria-label="Unit">
          <button
            type="button"
            :class="{ active: unit === 'native' }"
            @click="emit('update:unit', 'native')"
          >Units</button>
          <button
            type="button"
            :class="{ active: unit === 'usd' }"
            @click="emit('update:unit', 'usd')"
          >USD</button>
        </div>
        <div class="seg" role="tablist" aria-label="Granularity">
          <button
            type="button"
            :class="{ active: granularity === 'day' }"
            @click="emit('update:granularity', 'day')"
          >Day</button>
          <button
            type="button"
            :class="{ active: granularity === 'month' }"
            @click="emit('update:granularity', 'month')"
          >Month</button>
        </div>
      </div>
    </header>
    <div v-if="errorMessage" class="error">
      <span>{{ errorMessage }}</span>
      <button class="link" type="button" @click="emit('retry')">Retry</button>
    </div>
    <div v-else-if="!data && loading" class="skeleton"></div>
    <div v-else-if="data && prepared.length === 0" class="empty">No data for current filters.</div>
    <v-chart v-else-if="option" ref="chartRef" class="chart" :option="option" autoresize />
  </section>
</template>

<style scoped>
.card {
  background: var(--color-bg-elev);
  border: 12px solid var(--color-bg-elev);
  outline: 1px solid var(--color-border);
  border-radius: 10px;
  padding: 10px 12px;
  box-shadow: var(--shadow-card);
}
.head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.title-block { display: flex; align-items: baseline; gap: 8px; }
.title { margin: 0; font-size: 16px; font-weight: 600; }
.updating { font-size: 11px; color: var(--color-fg-faint); }
.controls { display: flex; gap: 8px; align-items: center; }
.seg {
  display: inline-flex;
  height: 28px;
  border: 1px solid var(--color-border);
  border-radius: 7px; overflow: hidden;
  background: var(--color-bg);
}
.seg button {
  height: 100%;
  padding: 0 10px;
  border: 0; background: transparent;
  font-size: 11px; font-weight: 500;
  color: var(--color-fg-muted); cursor: pointer;
  white-space: nowrap;
}
.seg button + button { border-left: 1px solid var(--color-border); }
.seg button.active { background: var(--color-accent); color: var(--color-on-accent); }
.seg button:not(.active):hover { background: var(--color-surface-2); color: var(--color-fg); }
.chart { height: 360px; }
.skeleton {
  height: 360px; border-radius: 8px;
  background: linear-gradient(90deg, var(--color-bg-elev) 0%, var(--color-surface) 50%, var(--color-bg-elev) 100%);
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

/* Phone: scale the plot down — 360px of chart dominates the whole screen.
   The metric/unit/granularity segments are desktop-only; defaults serve
   the phone view. */
@media (max-width: 720px) {
  .chart,
  .skeleton,
  .empty,
  .error { height: 240px; }
  .controls { display: none; }
}
</style>
