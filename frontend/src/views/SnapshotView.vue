<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { api, ApiHttpError } from '@/api/client';
import { useWallets } from '@/composables/useWallets';
import { useDashboardStore } from '@/stores/dashboard';
import WalletAddress from '@/components/common/WalletAddress.vue';
import LoadingOverlay from '@/components/common/LoadingOverlay.vue';
import TableSkeleton from '@/components/common/TableSkeleton.vue';
import { colorForMint, shortMint } from '@/lib/dashboard-defaults';
import { useLabelCrypto } from '@/composables/useLabelCrypto';
import type { SnapshotResponse } from '@/types/api';

const { wallets, fetchAll: fetchWallets } = useWallets();
const lc = useLabelCrypto();
const dashboard = useDashboardStore();

const DATE_KEY = 'chainbook.snapshot.date';

function defaultDate(): string {
  // Default to yesterday (UTC) — the last fully-closed day.
  const d = new Date(Date.now() - 86_400_000);
  return d.toISOString().slice(0, 10);
}

const date = ref<string>(
  (() => {
    try {
      const v = localStorage.getItem(DATE_KEY);
      if (v && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
    } catch { /* silent */ }
    return defaultDate();
  })(),
);
watch(date, (v) => {
  try { localStorage.setItem(DATE_KEY, v); } catch { /* silent */ }
});

const snapshot = ref<SnapshotResponse | null>(null);
const loading = ref(false);
const errorMessage = ref<string | null>(null);
let abort: AbortController | null = null;

// Snapshots are scoped to a single wallet at a time — multi-wallet
// snapshots would aggregate balances across addresses, which is
// rarely what someone reconciling on a specific date actually wants
// (e.g. tax / audit needs the per-wallet view). The page still reads
// from the same `dashboard.filters.walletIds` store so picking a
// wallet here propagates to Dashboard, but we only ever read/write
// a single id.
const selectedWalletId = computed<string>({
  get() {
    const ids = dashboard.filters.walletIds;
    return ids && ids.length > 0 ? (ids[0] ?? '') : '';
  },
  set(v: string) {
    dashboard.setWallets(v ? [v] : null);
  },
});

// If the global filter was previously set to >1 wallet (Dashboard
// multi-select), narrow it to the first one on entry so the Snapshots
// page is in a coherent single-wallet state from the moment it mounts.
watch(
  () => dashboard.filters.walletIds,
  (ids) => {
    if (ids && ids.length > 1) dashboard.setWallets([ids[0]!]);
  },
  { immediate: true },
);

const walletIdsForQuery = computed<string[] | null>(() =>
  selectedWalletId.value ? [selectedWalletId.value] : null,
);

const fmtUsd = (n: number | null): string =>
  n === null
    ? '—'
    : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });

function fmtBalance(s: string): string {
  const n = Number(s);
  if (!isFinite(n)) return s;
  return n.toLocaleString('en-US', { maximumFractionDigits: 6 });
}

const totalUsd = computed(() => snapshot.value?.totals.totalUsd ?? 0);

const rows = computed(() => {
  const list = snapshot.value?.holdings ?? [];
  // Share of priced subtotal so the percentage column is honest about
  // unpriced rows (which show "—" for share).
  let priced = 0;
  for (const h of list) if (h.valueUsd !== null) priced += h.valueUsd;
  return list.map((h) => ({
    ...h,
    color: colorForMint(h.mint),
    sharePct: h.valueUsd !== null && priced > 0 ? (h.valueUsd / priced) * 100 : null,
  }));
});

async function generate(): Promise<void> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date.value)) {
    errorMessage.value = 'Pick a date in YYYY-MM-DD format.';
    return;
  }
  abort?.abort();
  abort = new AbortController();
  loading.value = true;
  errorMessage.value = null;
  try {
    const ids = walletIdsForQuery.value;
    const query: Record<string, string> = { date: date.value };
    if (ids && ids.length > 0) query['walletIds'] = ids.join(',');
    snapshot.value = await api.get<SnapshotResponse>('/api/dashboard/snapshot', {
      query,
      signal: abort.signal,
    });
  } catch (err) {
    if ((err as { name?: string }).name === 'AbortError') return;
    errorMessage.value = err instanceof ApiHttpError ? err.message : 'Failed to load snapshot';
  } finally {
    loading.value = false;
  }
}

onMounted(async () => {
  await fetchWallets();
  // If the user has no wallet selected globally yet, default to the
  // first one we have — Snapshots needs exactly one to be meaningful.
  if (!selectedWalletId.value && wallets.value.length > 0) {
    selectedWalletId.value = wallets.value[0]!.id;
  }
  await generate();
});

// Auto-refresh when the selected wallet or chosen date changes.
watch([selectedWalletId, date], () => { void generate(); });

// ─── CSV export ─────────────────────────────────────────────────────────────
// Honest artefact for accountants — caveats land inline as comment rows so
// the disclosure travels with the file when someone forwards it. Screenshot
// of a snapshot loses the caveats; CSV doesn't.
const caveatsOpen = ref(false);

function csvEscape(v: string | number | null): string {
  if (v === null || v === undefined) return '';
  const s = String(v);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function exportCsv(): void {
  if (!snapshot.value || rows.value.length === 0) return;
  const wallet = wallets.value.find((w) => w.id === selectedWalletId.value);
  const walletLabelPlain = wallet ? lc.displayLabel(wallet.label, wallet.address) : '';
  const walletLabel = walletLabelPlain.replace(/[^a-z0-9-_]+/gi, '_').toLowerCase() || 'wallet';
  const lines: string[] = [];
  lines.push(['Asset', 'Mint', 'Balance', 'Price USD (end of day)', 'Value USD', 'Share %'].join(','));
  for (const r of rows.value) {
    lines.push([
      csvEscape(r.symbol ?? shortMint(r.mint)),
      csvEscape(r.mint),
      csvEscape(r.balance),
      csvEscape(r.priceUsd),
      csvEscape(r.valueUsd),
      csvEscape(r.sharePct !== null ? r.sharePct.toFixed(2) : null),
    ].join(','));
  }
  lines.push('');
  lines.push(`# Chainbook snapshot — ${snapshot.value.date} (UTC), as of ${snapshot.value.asOf ?? '—'}`);
  lines.push(`# Wallet: ${walletLabelPlain || selectedWalletId.value} (${wallet?.address ?? ''})`);
  if (snapshot.value.caveats?.length) {
    lines.push('# Caveats:');
    for (const c of snapshot.value.caveats) lines.push(`# - ${c}`);
  }

  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `chainbook-snapshot-${walletLabel}-${date.value}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
</script>

<template>
  <section class="view">
    <header class="bar">
      <div class="title-block">
        <h1>Snapshots</h1>
        <p class="subtitle">Reconstructed holdings at the close of UTC day. Best-effort — see caveats below the table.</p>
      </div>
      <!-- Inline metric chips on the right side of the title row — same
           shape as DashboardView. Each chip stays visible while loading;
           null values render as "—". -->
      <ul class="header-metrics" aria-label="Snapshot metrics">
        <li>
          <span class="lbl">Total USD{{ snapshot?.date ? ` on ${snapshot.date}` : '' }}</span>
          <span class="val mono">{{ fmtUsd(totalUsd) }}</span>
        </li>
        <li>
          <span class="lbl">Holdings</span>
          <span class="val">{{ snapshot?.totals.holdingsCount ?? 0 }}</span>
        </li>
        <li>
          <span class="lbl">As of</span>
          <span class="val mono">{{ snapshot?.asOf?.replace('T', ' ').slice(0, 19) ?? '—' }} UTC</span>
        </li>
      </ul>
    </header>

    <div class="controls">
      <label class="ctl">
        <span class="lbl">Date (UTC)</span>
        <input v-model="date" type="date" :max="(() => new Date().toISOString().slice(0, 10))()" />
      </label>
      <label class="ctl">
        <span class="lbl">Wallet</span>
        <select v-model="selectedWalletId" :disabled="wallets.length === 0">
          <option value="" disabled>Select a wallet…</option>
          <option v-for="w in wallets" :key="w.id" :value="w.id">
            {{ w.label ? lc.displayLabel(w.label, w.address) : (w.address.length > 12 ? `${w.address.slice(0, 4)}…${w.address.slice(-4)}` : w.address) }}
          </option>
        </select>
      </label>
      <button class="primary" type="button" :disabled="loading" @click="generate">
        Refresh
      </button>
    </div>

    <div class="card-wrap">
      <details
        v-if="snapshot?.caveats?.length"
        class="caveats-accordion"
        :open="caveatsOpen"
        @toggle="caveatsOpen = ($event.target as HTMLDetailsElement).open"
      >
        <summary>
          <span class="caveat-icon">⚠</span>
          {{ snapshot.caveats.length }} caveat{{ snapshot.caveats.length === 1 ? '' : 's' }} apply
        </summary>
        <ul>
          <li v-for="c in snapshot.caveats" :key="c">{{ c }}</li>
        </ul>
      </details>

      <section class="card">
        <header class="head">
          <h3 class="title">Holdings</h3>
          <button
            class="export"
            type="button"
            :disabled="!snapshot || rows.length === 0"
            title="Download CSV of these holdings (caveats included as comments)"
            @click="exportCsv"
          >↓ Export CSV</button>
        </header>

        <div v-if="errorMessage" class="error">
          <span>{{ errorMessage }}</span>
          <button class="link" type="button" @click="generate">Retry</button>
        </div>
        <TableSkeleton v-else-if="loading && rows.length === 0" :columns="5" :rows="8" />
        <div v-else-if="rows.length === 0" class="empty">
          No holdings reconstructed for the chosen date and wallet selection.
        </div>
        <table v-else>
          <thead>
            <tr>
              <th>Asset</th>
              <th class="num">Balance</th>
              <th class="num">Price (end of day)</th>
              <th class="num">Value</th>
              <th class="num">Share</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="r in rows" :key="r.mint">
              <td class="asset-cell">
                <span class="dot" :style="{ background: r.color }"></span>
                <span class="sym">{{ r.symbol ?? shortMint(r.mint) }}</span>
                <span class="mint-mini"><WalletAddress :address="r.mint" /></span>
              </td>
              <td class="num mono">{{ fmtBalance(r.balance) }}</td>
              <td class="num mono">{{ fmtUsd(r.priceUsd) }}</td>
              <td class="num mono">{{ fmtUsd(r.valueUsd) }}</td>
              <td class="num mono">{{ r.sharePct !== null ? r.sharePct.toFixed(1) + '%' : '—' }}</td>
            </tr>
          </tbody>
        </table>

        <!-- Skeleton handles the initial load; the overlay still kicks in
             when the user regenerates with existing rows on screen so they
             know a refresh is in flight without blanking the table. -->
        <LoadingOverlay :active="loading && rows.length > 0" />
      </section>
    </div>
  </section>
</template>

<style scoped>
.view { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.view > * { min-width: 0; }
.bar {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.title-block h1 {
  margin: 0;
  font-size: 28px; font-weight: 500; letter-spacing: -0.01em;
}
.subtitle { margin: 1px 0 0; font-size: 11px; color: var(--color-fg-muted); }

/* Same inline-metric pattern as DashboardView — compact "label value"
   strip with hairline separators in one bordered container. */
.header-metrics {
  list-style: none;
  margin: 0;
  padding: 6px 12px;
  display: inline-flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 14px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-bg-elev);
  font-size: 12px;
}
.header-metrics li {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
}
.header-metrics li + li::before {
  content: '';
  display: inline-block;
  width: 1px;
  height: 11px;
  background: var(--color-border);
  margin-right: 8px;
  align-self: center;
}
.header-metrics .lbl {
  color: var(--color-fg-muted);
  font-weight: 400;
}
.header-metrics .val {
  font-weight: 600;
  color: var(--color-fg);
}
/* Phone: the inline strip wraps awkwardly — restack it as tidy
   label-left / value-right rows across the full width. */
@media (max-width: 720px) {
  .header-metrics {
    display: grid;
    width: 100%;
    gap: 6px;
    padding: 10px 12px;
  }
  .header-metrics li {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 10px;
  }
  .header-metrics li + li::before { display: none; }
  .header-metrics .val { text-align: right; }
}

.controls {
  display: flex;
  align-items: end;
  gap: 10px;
  padding: 14px 16px;
  outline: 1px solid var(--color-border);
  border-radius: 14px;
  background: var(--card-inner);
  flex-wrap: wrap;
}
.ctl {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ctl .lbl {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-fg-faint);
  font-weight: 600;
}
/* Inherits height / border / radius / chevron from the global rules so
   this dropdown matches the rest of the app. */
.ctl input[type=date] {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
}
.ctl select { min-width: 200px; }
.primary {
  height: var(--control-h, 32px);
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: var(--color-button-bg);
  color: var(--color-button-fg);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  align-self: end;
}
.primary:disabled { opacity: 0.55; cursor: not-allowed; }

.card-wrap {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
}
.card-wrap > * { min-width: 0; }
.card {
  position: relative;
  background: var(--color-bg-elev);
  border: 12px solid var(--color-bg-elev);
  outline: 1px solid var(--color-border);
  border-radius: 10px;
  padding: 10px 12px;
  box-shadow: var(--shadow-card);
  min-height: 240px;
}
.card .head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
.card .title { margin: 0; font-size: 14px; font-weight: 600; }
table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 13px; }
thead th {
  text-align: left; font-weight: 600;
  font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em;
  color: var(--color-fg-faint); padding: 14px 14px;
  border-bottom: 1px solid var(--color-border);
}
tbody td { padding: 14px 14px; border-bottom: 1px solid var(--color-border); }
tbody tr:last-child td { border-bottom: 0; }
.num { text-align: right; }
.asset-cell {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dot {
  width: 10px; height: 10px;
  border-radius: 3px;
  flex-shrink: 0;
}
.sym { font-weight: 500; }
.mint-mini { margin-left: auto; }
.empty { padding: 24px 0; text-align: center; color: var(--color-fg-faint); font-size: 13px; }
.error { padding: 16px; color: var(--color-danger); font-size: 13px; }
.link { background: transparent; border: 0; color: var(--color-accent); cursor: pointer; margin-left: 8px; }

.caveats-accordion { overflow-x: auto; }
.caveats-accordion {
  background: color-mix(in srgb, var(--color-warning) 6%, var(--color-bg-elev));
  border: 1px solid color-mix(in srgb, var(--color-warning) 30%, var(--color-border));
  border-radius: 8px;
  padding: 8px 12px;
  font-size: 12px;
}
.caveats-accordion summary {
  cursor: pointer;
  font-weight: 600;
  color: var(--color-warning);
  list-style: none;
  display: flex;
  align-items: center;
  gap: 6px;
}
.caveats-accordion summary::-webkit-details-marker { display: none; }
.caveats-accordion summary::after {
  content: '▾';
  margin-left: auto;
  transition: transform 120ms;
}
.caveats-accordion[open] summary::after { transform: rotate(180deg); }
.caveats-accordion .caveat-icon { font-size: 13px; }
.caveats-accordion ul {
  margin: 8px 0 2px;
  padding-left: 22px;
  list-style: disc;
  color: var(--color-fg-muted);
}
.caveats-accordion li { margin: 3px 0; }

.export {
  padding: 6px 11px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-bg);
  color: var(--color-fg);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 120ms, background-color 120ms;
}
.export:hover:not(:disabled) {
  border-color: var(--color-border-strong);
  background: var(--color-surface);
}
.export:disabled { opacity: 0.5; cursor: not-allowed; }

@media (max-width: 720px) {
  /* Five columns don't fit a phone — scroll the table inside the card. */
  .card { overflow-x: auto; }
  table { min-width: 520px; }
  tbody td, thead th { white-space: nowrap; }
}
</style>
