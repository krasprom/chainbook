<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { usePriceBackfill } from '@/composables/usePriceBackfill';
import { useReportFilters } from '@/composables/useReportFilters';

interface Row { kind: string; message: string; txHash?: string; date?: string; mint?: string; symbol?: string | null; amount?: string; resolvable?: boolean }

const props = defineProps<{
  /** Capped sample of rows from the server. */
  rows: Row[];
  /** Full count (sample may be smaller). */
  total: number;
}>();
// A successful resolve writes transfers.price_usd, which ripples through the
// FIFO engine — the parent re-probes to recompute the gains on this event.
const emit = defineEmits<{ (e: 'resolved'): void }>();

const { resolveStates, rowKey, resolveOne } = usePriceBackfill();
const { bumpResolved } = useReportFilters();

const PAGE_SIZE = 25;
const page = ref(0);

// Reset to the first page whenever the underlying sample changes (re-probe).
watch(() => props.rows, () => { page.value = 0; });

function rowResolvable(r: Row): boolean { return !!(r.resolvable && r.txHash && r.mint); }
function state(r: Row): { loading: boolean; result?: string; error?: string } | undefined {
  return resolveStates.value[rowKey(r.txHash ?? '', r.mint ?? '')];
}

// Per-row backfill. Bulk "Pull all" lives in the parent card's metric row now
// (it owns the bucket-level pull); this table is view + single-row resolve.
async function pull(r: Row): Promise<void> {
  if (!r.txHash || !r.mint) return;
  await resolveOne(r.txHash, r.mint);
  bumpResolved();
  emit('resolved');
}

const pageCount = computed(() => Math.max(1, Math.ceil(props.rows.length / PAGE_SIZE)));
const start = computed(() => page.value * PAGE_SIZE);
const visible = computed(() => props.rows.slice(start.value, start.value + PAGE_SIZE));
const sampleCapped = computed(() => props.total > props.rows.length);

function rowDate(r: Row): string { return r.date ? r.date.slice(0, 10) : '—'; }
function rowAsset(r: Row): string {
  if (r.symbol) return r.symbol;
  if (r.mint) return `${r.mint.slice(0, 4)}…${r.mint.slice(-4)}`;
  return '—';
}
function txLink(sig?: string): string | null {
  if (!sig) return null;
  return /^[1-9A-HJ-NP-Za-km-z]{43,96}$/.test(sig) ? `https://solscan.io/tx/${sig}` : null;
}
</script>

<template>
  <div class="detail">
    <table class="dt">
      <thead>
        <tr><th>Date</th><th>Asset</th><th class="r">Amount</th><th>Transaction</th><th></th></tr>
      </thead>
      <tbody>
        <tr v-for="(r, i) in visible" :key="(r.txHash ?? '') + (r.mint ?? '') + i" :title="r.message">
          <td class="nowrap"><div>{{ rowDate(r) }}</div></td>
          <td class="asset"><div :title="r.mint ?? ''">{{ rowAsset(r) }}</div></td>
          <td class="amt"><div>{{ r.amount ?? '—' }}</div></td>
          <td class="tx"><div>
            <a v-if="txLink(r.txHash)" :href="txLink(r.txHash) ?? undefined" target="_blank" rel="noopener" class="mono">{{ r.txHash }}</a>
            <span v-else>—</span>
          </div></td>
          <td class="act"><div>
            <template v-if="rowResolvable(r)">
              <span v-if="state(r)?.result" class="ok">{{ state(r)?.result }}</span>
              <span v-else-if="state(r)?.error" class="muted">{{ state(r)?.error }}</span>
              <button v-else type="button" class="pull" :disabled="state(r)?.loading" @click="pull(r)">
                {{ state(r)?.loading ? '…' : '↓ Pull price' }}
              </button>
            </template>
            <span v-else class="muted" title="No price to pull — the matching acquisition is missing from synced history. Fix: Settings → Wallets → ⋮ menu → Force collect all (deep re-import of the wallet; deletes notes and categories on its transfers). If the row stays, the acquisition happened outside this wallet and the $0 basis is final.">needs deeper sync</span>
          </div></td>
        </tr>
      </tbody>
    </table>

    <div class="pager">
      <span class="pg-info">
        {{ start + 1 }}–{{ Math.min(start + PAGE_SIZE, rows.length) }} of {{ rows.length.toLocaleString('en-US') }}
        <template v-if="sampleCapped"> · sample of {{ total.toLocaleString('en-US') }} (download CSV for all)</template>
      </span>
      <span class="pg-ctrls">
        <button type="button" :disabled="page === 0" @click="page--">‹ Prev</button>
        <span class="pg-pos">{{ page + 1 }} / {{ pageCount }}</span>
        <button type="button" :disabled="page >= pageCount - 1" @click="page++">Next ›</button>
      </span>
    </div>
  </div>
</template>

<style scoped>
.detail { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
.dt { width: 100%; border-collapse: collapse; font-size: 11px; table-layout: auto; }
@media (max-width: 720px) {
  /* Five columns don't fit a phone — scroll the table inside the card. */
  .detail { overflow-x: auto; }
  .dt { min-width: 420px; }
}
.dt th {
  text-align: left; font-weight: 500; color: var(--color-fg-muted);
  padding: 6px 6px; border-bottom: 1px solid var(--color-border);
}
.dt td { padding: 6px 6px; border-bottom: 1px solid var(--color-border); vertical-align: middle; }
.dt td.nowrap { white-space: nowrap; width: 1%; }
.dt td.asset { white-space: nowrap; width: 1%; }
.dt th.r, .dt td.amt { text-align: right; white-space: nowrap; width: 1%; font-variant-numeric: tabular-nums; }
.dt td.tx { width: 99%; max-width: 0; }
.dt td.act { white-space: nowrap; width: 1%; text-align: right; }
.dt td.act .pull {
  background: none; border: none; padding: 0; cursor: pointer;
  font-size: 11px; color: var(--color-fg); text-decoration: underline; white-space: nowrap;
}
.dt td.act .pull:disabled { opacity: 0.6; cursor: default; }
.dt td.act .ok { color: var(--color-success, #2e7d32); }
.dt td.act .muted { color: var(--color-fg-faint); }
.dt .mono {
  display: block; max-width: 100%;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-family: var(--font-mono, monospace);
  color: var(--color-fg); text-decoration: underline;
}
.pager {
  display: flex; align-items: center; justify-content: space-between;
  flex-wrap: wrap; gap: 6px 12px;
}
.pg-info { font-size: 11px; color: var(--color-fg-muted); }
.pg-ctrls { display: inline-flex; align-items: center; gap: 8px; }
.pg-ctrls button {
  background: var(--color-bg); color: var(--color-fg);
  border: 1px solid var(--color-border); border-radius: 5px;
  padding: 3px 8px; font-size: 11px; cursor: pointer;
}
.pg-ctrls button:disabled { opacity: 0.5; cursor: default; }
.pg-pos { font-size: 11px; color: var(--color-fg-muted); font-variant-numeric: tabular-nums; }
</style>
