<script setup lang="ts">
import { computed, ref } from 'vue';
import type { CounterpartyRow } from '@/types/api';
import WalletAddress from '@/components/common/WalletAddress.vue';
import LoadingOverlay from '@/components/common/LoadingOverlay.vue';
import TableSkeleton from '@/components/common/TableSkeleton.vue';
import { formatUsdCompact } from '@/lib/format';
import { useLabelCrypto } from '@/composables/useLabelCrypto';

const lc = useLabelCrypto();

// Only `contact`-kind labels are user-stored (and thus encryptable);
// `known` / `identity` are server-generated public catalog names — render
// those verbatim so the lock placeholder never hides a public protocol name.
function displayCpLabel(r: CounterpartyRow): string {
  if (!r.label) return '';
  return r.labelKind === 'contact' ? lc.displayLabel(r.label, r.address) : r.label;
}

const props = withDefaults(defineProps<{
  rows: CounterpartyRow[] | null;
  loading: boolean;
  errorMessage: string | null;
  title?: string;
  emptyMessage?: string;
}>(), {
  title: 'Counterparties',
  emptyMessage: 'No counterparty activity in the current window.',
});
defineEmits<{ (e: 'retry'): void }>();

// Click-on-header sort. Default to Volume DESC (biggest first) — same
// as the previous segmented sort default. `net` uses |netUsd| so the
// most lopsided rows surface regardless of direction.
type SortKey = 'volume' | 'inflow' | 'outflow' | 'net' | 'lastSeen';
type SortDir = 'asc' | 'desc';
const sortKey = ref<SortKey>('volume');
const sortDir = ref<SortDir>('desc');

function toggleSort(key: SortKey): void {
  if (sortKey.value === key) {
    sortDir.value = sortDir.value === 'desc' ? 'asc' : 'desc';
  } else {
    sortKey.value = key;
    sortDir.value = 'desc';
  }
}
function sortIndicator(key: SortKey): string {
  if (sortKey.value !== key) return '';
  return sortDir.value === 'desc' ? ' ↓' : ' ↑';
}

const sorted = computed(() => {
  const list = props.rows ?? [];
  const dir = sortDir.value === 'desc' ? -1 : 1;
  const out = [...list];
  out.sort((a, b) => {
    switch (sortKey.value) {
      case 'inflow':   return dir * (a.inflowUsd - b.inflowUsd);
      case 'outflow':  return dir * (a.outflowUsd - b.outflowUsd);
      case 'net':      return dir * (Math.abs(a.netUsd) - Math.abs(b.netUsd));
      case 'lastSeen': return dir * (new Date(a.lastSeen).getTime() - new Date(b.lastSeen).getTime());
      case 'volume':   return dir * ((a.inflowUsd + a.outflowUsd) - (b.inflowUsd + b.outflowUsd));
    }
  });
  return out;
});

const maxVolume = computed(() => {
  let m = 0;
  for (const r of props.rows ?? []) {
    m = Math.max(m, r.inflowUsd + r.outflowUsd);
  }
  return m || 1;
});

function fmtUsd(n: number): string {
  return formatUsdCompact(n);
}
function fmtRelative(iso: string): string {
  const d = new Date(iso);
  const days = Math.floor((Date.now() - d.getTime()) / 86_400_000);
  if (days === 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days}d ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}
</script>

<template>
  <section class="card">
    <header class="head">
      <h3 class="title">{{ title }}</h3>
    </header>

    <div v-if="errorMessage" class="error">
      <span>{{ errorMessage }}</span>
      <button class="link" type="button" @click="$emit('retry')">Retry</button>
    </div>
    <TableSkeleton v-else-if="!rows && loading" :columns="7" :rows="6" />
    <div v-else-if="rows && rows.length === 0" class="empty">
      {{ emptyMessage }}
    </div>

    <table v-else-if="rows">
      <thead>
        <tr>
          <th>Address</th>
          <th>Label</th>
          <th class="num sortable" @click="toggleSort('volume')">Volume{{ sortIndicator('volume') }}</th>
          <th class="num sortable" @click="toggleSort('inflow')">In{{ sortIndicator('inflow') }}</th>
          <th class="num sortable" @click="toggleSort('outflow')">Out{{ sortIndicator('outflow') }}</th>
          <th class="num sortable" @click="toggleSort('net')">Net{{ sortIndicator('net') }}</th>
          <th class="num sortable" @click="toggleSort('lastSeen')">Last seen{{ sortIndicator('lastSeen') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="r in sorted" :key="r.address">
          <td class="addr-cell">
            <div class="addr-inner">
              <WalletAddress :address="r.address" />
            </div>
          </td>
          <td class="label-cell">
            <div class="label-inner">
              <span v-if="r.label" class="label-text">{{ displayCpLabel(r) }}</span>
              <span v-else class="label-empty">—</span>
              <span v-if="r.labelKind === 'identity'" class="badge">id</span>
              <span v-else-if="r.labelKind === 'known'" class="badge known">protocol</span>
              <span v-else-if="r.labelKind === 'contact'" class="badge contact">contact</span>
            </div>
          </td>
          <td class="num">
            <div class="volume-cell">
              <span class="vbar"><span class="vfill" :style="{ width: `${((r.inflowUsd + r.outflowUsd) / maxVolume) * 100}%` }"></span></span>
              <span class="mono">{{ fmtUsd(r.inflowUsd + r.outflowUsd) }}</span>
            </div>
          </td>
          <td class="num mono pos">{{ r.inflowUsd === 0 ? '—' : fmtUsd(r.inflowUsd) }}</td>
          <td class="num mono neg">{{ r.outflowUsd === 0 ? '—' : `−${fmtUsd(r.outflowUsd)}` }}</td>
          <td class="num mono" :class="{ pos: r.netUsd > 0, neg: r.netUsd < 0 }">
            {{ r.netUsd > 0 ? `+${fmtUsd(r.netUsd)}` : r.netUsd < 0 ? `−${fmtUsd(-r.netUsd)}` : '—' }}
          </td>
          <td class="num last-seen">{{ fmtRelative(r.lastSeen) }}<span class="legs">· {{ r.txCount }} {{ r.txCount === 1 ? 'tx' : 'txs' }}</span></td>
        </tr>
      </tbody>
    </table>

    <!-- Overlay rendered as a sibling of the conditional content so the
         existing rows stay visible (avoiding layout collapse) while a
         refresh is in flight. Only triggers when we already have rows. -->
    <LoadingOverlay :active="!!rows && loading" />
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
.head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
.title { margin: 0; font-size: 16px; font-weight: 600; }

table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 13px; }
thead th {
  text-align: left; font-weight: 600;
  font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em;
  color: var(--color-fg-faint); padding: 14px 14px;
  border-bottom: 1px solid var(--color-border);
}
thead th.sortable { cursor: pointer; user-select: none; }
thead th.sortable:hover { color: var(--color-fg); }
tbody td { padding: 14px 14px; border-bottom: 1px solid var(--color-border); }
tbody tr:last-child td { border-bottom: 0; }
.num { text-align: right; }

.addr-inner { display: flex; align-items: center; gap: 6px; }
.label-cell { max-width: 240px; }
.label-inner {
  display: flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
}
.label-text {
  font-size: 13px;
  color: var(--color-fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.label-empty { color: var(--color-fg-faint); font-size: 13px; }
.badge {
  font-size: 9px; text-transform: uppercase; letter-spacing: 0.04em;
  padding: 1px 5px; border-radius: 999px;
  background: var(--color-accent-soft); color: var(--color-accent);
}
.badge.known { background: var(--color-surface-2); color: var(--color-fg-muted); }
.badge.contact { background: var(--color-success-soft); color: var(--color-success); }

.volume-cell { display: inline-flex; align-items: center; gap: 8px; }
.vbar { display: inline-block; width: 80px; height: 6px; background: var(--color-surface-2); border-radius: 999px; overflow: hidden; }
.vfill { display: block; height: 100%; background: var(--color-accent); }
.pos { color: var(--color-success); }
.neg { color: var(--color-danger); }
.last-seen { color: var(--color-fg-muted); font-size: 11px; }
.last-seen .legs { margin-left: 6px; color: var(--color-fg-faint); }

/* Same pattern as StakeAccountsCard: overlay loader without displacing
 * the body. min-height keeps the card a sensible size on first load. */
.card { position: relative; min-height: 240px; }
.skeleton-block {
  position: absolute; inset: 18px 20px;
  border-radius: 8px;
  background: linear-gradient(90deg, var(--color-bg-elev) 0%, var(--color-surface) 50%, var(--color-bg-elev) 100%);
  background-size: 200% 100%;
  animation: shimmer 1.4s linear infinite;
}
@keyframes shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
.empty { padding: 24px 0; text-align: center; color: var(--color-fg-faint); font-size: 13px; }
.error { display: flex; gap: 8px; align-items: center; padding: 16px 0; color: var(--color-danger); font-size: 13px; }
.link { background: none; border: 0; padding: 0; color: var(--color-accent); cursor: pointer; font-size: 12px; }

@media (max-width: 720px) {
  /* Allow horizontal scroll instead of cramping the columns. */
  table { display: block; overflow-x: auto; white-space: nowrap; }
}
</style>
