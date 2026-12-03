<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import { api } from '@/api/client';
import InfoTip from '@/components/common/InfoTip.vue';
import { usePriceBackfill, type PriceTarget, type PullAllResult } from '@/composables/usePriceBackfill';
import { useReportFilters } from '@/composables/useReportFilters';
import { useCsvExport } from '@/composables/useCsvExport';

// Click-to-explain tooltips — what each control/metric is + what it affects.
const MISSINGPRICE_TIP = 'Transfers exported without a USD value (no price found at that time). Use Pull price in the details below to backfill — otherwise their Net Worth column is blank in the CSV.';
const HIDDEN_TIP = 'Spam, blocked, and hidden rows are excluded from the export. This is the count that was left out.';
const SPLIT_TIP = 'Transactions touching 3+ assets are split into one row per asset so each is represented in the CSV (e.g. a multi-leg swap).';

interface Caveat { kind: string; message: string; txHash?: string; date?: string; mint?: string; symbol?: string | null; resolvable?: boolean }

// Shared price-enrichment primitive (also used by the gains detail tables).
const { resolveStates, pullStatus, resolveOne: resolvePrice, pullAll, pullingAll, pullProgress, cancelPullAll } =
  usePriceBackfill();

// Outcome of the last bulk pull, so we can show an honest "X of N priced" tally.
// If a run priced 0 (and wasn't cancelled) every remaining target is unpriceable
// on DefiLlama — hide the button until the next probe resets the outcome.
const pullOutcome = ref<PullAllResult | null>(null);

// Format + Download moved up to the shared ReportFilterBar (CSV Import tab
// only); this card reads `format` to build its caveat probe.
const { format, buildQuery } = useCsvExport();
const { activeQuery, resolvedBump } = useReportFilters();

const caveats = ref<Caveat[]>([]);
const caveatsOpen = ref(false);
const caveatsLoading = ref(false);
// True only for the very first probe — used to swap an empty view for a
// skeleton instead of "no caveats yet". Subsequent refreshes (filter
// changes, post-resolve refetch) keep the existing tiles visible and
// just light a subtle dot on the section header.
const caveatsFirstLoad = ref(true);

// Tracks resolved (signature, mint) keys WITHOUT being reactive — Vue
// computed re-evaluates via resolvedCount instead. Mutating caveats.value
// itself (e.g. .filter(...) after every resolve) caused a quadratic
// slowdown on 18k+ ledgers because every spread reallocated the array
// and re-triggered every dependent computed + table render.
const resolvedKeys = new Set<string>();
const resolvedCount = ref(0);
function rowKey(c: Caveat): string { return `${c.txHash ?? ''}|${c.mint ?? ''}`; }
// On a successful resolve, mark the row so the live counter decrements and it
// drops out of the table — no re-probe needed for the transaction list.
function onResolved(key: string): void { resolvedKeys.add(key); resolvedCount.value += 1; }

function caveatDate(c: Caveat): string {
  return c.date ? c.date.slice(0, 10) : '—';
}
function caveatAsset(c: Caveat): string {
  if (c.symbol) return c.symbol;
  if (c.mint) return `${c.mint.slice(0, 4)}…${c.mint.slice(-4)}`;
  return '—';
}
function txLink(sig?: string): string | null {
  if (!sig) return null;
  return /^[1-9A-HJ-NP-Za-km-z]{43,96}$/.test(sig) ? `https://solscan.io/tx/${sig}` : null;
}
function tokenLink(mint?: string): string | null {
  if (!mint) return null;
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint) ? `https://solscan.io/token/${mint}` : null;
}

async function resolveOne(c: Caveat): Promise<void> {
  if (!c.txHash || !c.mint) return;
  await resolvePrice(c.txHash, c.mint, onResolved);
}

async function pullPrice(c: Caveat): Promise<void> {
  pullStatus.value = null;
  await resolveOne(c);
}

// Aggregates run once per probe (`caveats` is replaced wholesale by
// refreshCaveats). Per-resolve UI signals come from resolvedCount.
const noPriceCaveats = computed(() => caveats.value.filter((c) => c.kind === 'no_price'));
const splitCount = computed(() => caveats.value.filter((c) => c.kind === 'multi_asset_split').length);
// Live counters. Subtract resolvedCount instead of mutating caveats.
const noPriceRemaining = computed(() => Math.max(0, noPriceCaveats.value.length - resolvedCount.value));

// The headline ticks DOWN live as a bulk pull prices rows, instead of staying
// frozen until the debounced re-probe. While pulling we subtract how many the
// run has priced so far; the next probe reconciles to the true count.
const liveNoPriceRemaining = computed(() =>
  pullingAll.value ? Math.max(0, noPriceRemaining.value - pullProgress.value.priced) : noPriceRemaining.value,
);

// Full, deduped pull-target list across the WHOLE set (caveats are uncapped from
// the server — only the table is paginated client-side). One price pull can fix
// several legs sharing a (signature, mint), so dedup before sending.
const pullTargets = computed<PriceTarget[]>(() => {
  const seen = new Set<string>();
  const out: PriceTarget[] = [];
  for (const c of noPriceCaveats.value) {
    if (!c.resolvable || !c.txHash || !c.mint) continue;
    if (resolvedKeys.has(rowKey(c))) continue;
    const k = `${c.txHash}|${c.mint}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ signature: c.txHash, mint: c.mint });
  }
  return out;
});

// Show Pull all while there's something to try AND the last run wasn't a total
// miss (priced === 0 && not cancelled → all targets are unpriceable on DefiLlama).
const showPullAll = computed(() => {
  if (pullTargets.value.length === 0) return false;
  const o = pullOutcome.value;
  return !(o && !o.cancelled && o.priced === 0);
});

async function pullAllPrices(): Promise<void> {
  const targets = pullTargets.value;
  if (targets.length === 0) return;
  // onResolved bumps the same resolvedCount the single-row path uses, so the
  // live headline and table stay consistent whether pulled one-by-one or bulk.
  pullOutcome.value = await pullAll([...targets], (key) => onResolved(key));
}
function outcomeText(o: PullAllResult): string {
  if (o.priced === 0 && !o.cancelled) return `No DefiLlama price for any of the ${fmt(o.total)} — these tokens aren't priced on-chain.`;
  const tail = o.noPrice > 0 ? ` · ${fmt(o.noPrice)} have no DefiLlama price` : '';
  const cancelled = o.cancelled ? ' (cancelled)' : '';
  return `${fmt(o.priced)} of ${fmt(o.total)} priced${tail}${cancelled}.`;
}
// Table is paginated client-side. 18k+ rows in the DOM is the actual
// thing that makes Pull all crawl — Vue's diff cost on every counter
// tick is proportional to the rendered list, not the source array.
const TABLE_PAGE_SIZE = 200;
const visibleNoPrice = computed(() => {
  void resolvedCount.value; // trigger re-eval when something resolves
  const out: Caveat[] = [];
  for (const c of noPriceCaveats.value) {
    if (resolvedKeys.has(rowKey(c))) continue;
    out.push(c);
    if (out.length >= TABLE_PAGE_SIZE) break;
  }
  return out;
});
// Backend emits "N spam/blocked/hidden row(s) excluded..." — pluck N out so
// it can drive the metric tile (and stay text-free in the UI).
const hiddenCount = computed(() => {
  for (const c of caveats.value) {
    if (c.kind !== 'skipped_hidden') continue;
    const m = /^(\d[\d,]*)/.exec(c.message);
    if (m && m[1]) return Number(m[1].replace(/,/g, ''));
  }
  return 0;
});
// Ambiguous-symbol caveats stay as note lines under the metrics — each one
// has nuance ("BONK maps to 3 mints") that doesn't compress to a number.
const ambiguousNotes = computed(() =>
  caveats.value.filter((c) => c.kind === 'ambiguous_symbol').map((c) => c.message),
);
const fmt = (n: number) => n.toLocaleString('en-US');

let probeTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleCaveatProbe(): void {
  if (probeTimer) clearTimeout(probeTimer);
  probeTimer = setTimeout(refreshCaveats, 400);
}

async function refreshCaveats(): Promise<void> {
  caveatsLoading.value = true;
  try {
    const res = await api.get<{ caveats: Caveat[] }>(`/api/reports/export?${buildQuery({ caveats: '1' })}`);
    caveats.value = res.caveats;
    // Fresh probe = fresh baseline. Drop the live decrement bookkeeping.
    resolvedKeys.clear();
    resolvedCount.value = 0;
    resolveStates.value = {};
  } catch {
    caveats.value = []; // a failing probe must never block download
  } finally {
    caveatsLoading.value = false;
    caveatsFirstLoad.value = false;
  }
}

watch([format, activeQuery], scheduleCaveatProbe);
// A banner Pull all (or any resolve) wrote prices — re-probe so the
// Missing-prices metric reflects the change.
watch(resolvedBump, scheduleCaveatProbe);

onMounted(async () => {
  await refreshCaveats();
});
</script>

<template>
  <div class="section">
  <h2 class="heading">CSV export</h2>
  <blockquote class="note">
    Export your full transfer ledger as a CSV for <strong>tax tools</strong> — Koinly Universal (also accepted by CoinTracker &amp; TurboTax).
    This is a transaction list, not a gains report; for realized capital gains use the <strong>Bookkeeping</strong> tab.
    Format &amp; Download are in the filter bar above.
  </blockquote>

  <div v-if="caveatsFirstLoad && caveatsLoading" class="caveats caveats-skeleton" aria-busy="true">
    <div class="metrics-row">
      <div class="metric metric-loading" v-for="m in ['missing prices', 'hidden rows', 'multi-leg splits']" :key="m" aria-live="polite">
        <span class="load-spinner" aria-hidden="true"></span>
        <span class="load-text">Loading {{ m }}…</span>
      </div>
      <div class="actions-skel"></div>
    </div>
  </div>

  <div v-else-if="caveats.length > 0" class="caveats" :class="{ refreshing: caveatsLoading }" :aria-busy="caveatsLoading">
    <div v-if="caveatsLoading" class="refresh-overlay" aria-hidden="true">
      <span class="refresh-spinner"></span>
      <span class="refresh-label">Refreshing…</span>
    </div>
    <div class="metrics-row">
      <div class="metric" :class="{ warn: liveNoPriceRemaining > 0 }">
        <span class="metric-num">{{ fmt(liveNoPriceRemaining) }}</span>
        <span class="metric-lbl">Missing price{{ liveNoPriceRemaining === 1 ? '' : 's' }} <InfoTip :text="MISSINGPRICE_TIP" label="Missing prices" /></span>
      </div>
      <div class="metric">
        <span class="metric-num">{{ fmt(hiddenCount) }}</span>
        <span class="metric-lbl">Hidden rows excluded <InfoTip :text="HIDDEN_TIP" label="Hidden rows excluded" /></span>
      </div>
      <div class="metric">
        <span class="metric-num">{{ fmt(splitCount) }}</span>
        <span class="metric-lbl">Multi-leg splits <InfoTip :text="SPLIT_TIP" label="Multi-leg splits" /></span>
      </div>

      <div class="metric-actions">
        <span v-if="caveatsLoading" class="refresh-dot" title="Refreshing…" aria-hidden="true"></span>
        <!-- Bulk backfill across the WHOLE missing-price set (not just the
             visible table page). Lives here in the metric row per the refactor
             that moved it out of the old filter row. -->
        <button
          v-if="showPullAll && !pullingAll"
          class="pull-all"
          type="button"
          @click="pullAllPrices"
        >↓ Pull all {{ fmt(pullTargets.length) }} price{{ pullTargets.length === 1 ? '' : 's' }}</button>
        <template v-else-if="pullingAll">
          <span class="pull-progress">Pulling… {{ fmt(pullProgress.priced) }}/{{ fmt(pullProgress.total) }}</span>
          <button class="pull-cancel" type="button" @click="cancelPullAll">Cancel</button>
        </template>
        <button class="caveats-toggle" type="button" @click="caveatsOpen = !caveatsOpen">
          {{ caveatsOpen ? 'Hide' : 'Show' }} details
        </button>
      </div>
    </div>
    <p v-if="pullOutcome && !pullingAll" class="caveat-note pull-outcome">{{ outcomeText(pullOutcome) }}</p>
    <p v-if="pullStatus" class="caveat-note pull-status">{{ pullStatus }}</p>

    <template v-if="caveatsOpen">
      <p v-for="(line, i) in ambiguousNotes" :key="`n${i}`" class="caveat-note">{{ line }}</p>
      <p v-if="noPriceRemaining > visibleNoPrice.length" class="caveat-note">
        Showing first {{ fmt(visibleNoPrice.length) }} of {{ fmt(noPriceRemaining) }} unresolved rows — Pull all works across the full set.
      </p>
      <table v-if="visibleNoPrice.length > 0" class="caveats-table">
        <thead>
          <tr><th>Date</th><th>Asset</th><th>Transaction</th><th></th></tr>
        </thead>
        <tbody>
          <tr v-for="c in visibleNoPrice" :key="rowKey(c)" :title="c.message">
            <td class="nowrap"><div>{{ caveatDate(c) }}</div></td>
            <td class="asset-cell"><div>
              <a v-if="tokenLink(c.mint)" :href="tokenLink(c.mint) ?? undefined" target="_blank" rel="noopener" :title="c.mint ?? ''">{{ caveatAsset(c) }}</a>
              <span v-else :title="c.mint ?? ''">{{ caveatAsset(c) }}</span>
            </div></td>
            <td class="tx-cell"><div>
              <a v-if="txLink(c.txHash)" :href="txLink(c.txHash) ?? undefined" target="_blank" rel="noopener" class="tx" :title="c.txHash">
                {{ c.txHash }}
              </a>
              <span v-else>—</span>
            </div></td>
            <td class="nowrap"><div>
              <template v-if="c.resolvable">
                <span v-if="resolveStates[rowKey(c)]?.result" class="ok">{{ resolveStates[rowKey(c)]?.result }}</span>
                <span v-else-if="resolveStates[rowKey(c)]?.error" class="muted">{{ resolveStates[rowKey(c)]?.error }}</span>
                <button v-else type="button" class="pull" :disabled="resolveStates[rowKey(c)]?.loading" @click="pullPrice(c)">
                  {{ resolveStates[rowKey(c)]?.loading ? '…' : '↓ Pull price' }}
                </button>
              </template>
              <span v-else>—</span>
            </div></td>
          </tr>
        </tbody>
      </table>
    </template>
  </div>
  </div>
</template>

<style scoped>
.section { display: grid; gap: 12px; }
.heading { margin: 0; font-size: 16px; font-weight: 500; letter-spacing: -0.01em; }
.note {
  margin: 0;
  padding: 10px 14px;
  border-left: 3px solid var(--color-border-strong);
  background: var(--color-surface);
  border-radius: 0 8px 8px 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-fg-muted);
}
.note strong { color: var(--color-fg); font-weight: 600; }

.caveats {
  display: grid; gap: 10px;
  padding: 16px 20px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
}
.metrics-row {
  display: flex;
  gap: 10px;
  align-items: stretch;
  flex-wrap: wrap;
}
.metric {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 4px;
  padding: 12px 16px;
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  /* Fixed box so tiles never reflow between loading → loaded → counter ticks
   * (.metric-loading inherits this box for a shift-free swap). */
  width: 180px;
  height: 72px;
}
.metric.warn { border-color: var(--color-warning); }
.metric-num {
  font-size: 24px;
  font-weight: 600;
  letter-spacing: -0.015em;
  font-variant-numeric: tabular-nums;
  line-height: 1.1;
  color: var(--color-fg);
}
.metric.warn .metric-num { color: var(--color-warning); }
.metric-lbl {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--color-fg-muted);
  letter-spacing: 0.01em;
  white-space: nowrap;
}
.metric-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 8px;
}
.refresh-dot {
  width: 8px; height: 8px;
  border-radius: 50%;
  background: var(--color-warning);
  animation: pulse 1.2s ease-in-out infinite;
}
@keyframes pulse { 0%, 100% { opacity: 0.3 } 50% { opacity: 1 } }

/* While the caveats probe re-runs (year change / wallet filter / post-
 * Pull-all refetch) the metric tiles stay visible but dim — an overlay
 * with a spinner and "Refreshing…" label sits on top so the user
 * doesn't think the page is frozen during the 2-5s probe. */
.caveats { position: relative; }
.caveats.refreshing > .metrics-row,
.caveats.refreshing > .caveats-table,
.caveats.refreshing > .caveat-note { opacity: 0.35; pointer-events: none; transition: opacity 120ms; }
.refresh-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  z-index: 2;
  pointer-events: none;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-warning);
}
.refresh-spinner {
  width: 16px; height: 16px;
  border: 2px solid color-mix(in srgb, var(--color-warning) 30%, transparent);
  border-top-color: var(--color-warning);
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg) } }
.caveats-toggle {
  background: none; border: none; padding: 0; cursor: pointer;
  font-size: 12px; color: var(--color-fg-muted);
  text-decoration: underline; text-underline-offset: 3px;
}
.caveats-toggle:hover { color: var(--color-fg); }
/* Bulk Pull all — primary emphasis (solid) since it's the headline action for
 * clearing the Missing-prices count; sits left of the muted "Show details". */
.pull-all {
  background: var(--color-accent); color: var(--color-bg);
  border: none; border-radius: 6px; padding: 3px 9px; cursor: pointer;
  font-size: 11px; white-space: nowrap;
}
.pull-all:hover { filter: brightness(0.92); }
.pull-progress { font-size: 11px; color: var(--color-fg-muted); white-space: nowrap; }
.pull-cancel {
  background: none; border: none; padding: 0; cursor: pointer;
  font-size: 11px; color: var(--color-fg); text-decoration: underline; text-underline-offset: 3px;
}
.pull-outcome { color: var(--color-fg); }
.pull-status { color: var(--color-fg); }
.caveat-note { margin: 4px 0 0; font-size: 11px; color: var(--color-fg-muted); }
/* metric-loading inherits the .metric box (fixed size → shift-free swap to the
 * real tile) and shows a labelled spinner saying which metric is loading. */
.metric-loading { align-items: center; justify-content: center; gap: 7px; text-align: center; }
.load-spinner {
  width: 14px; height: 14px;
  border: 2px solid color-mix(in srgb, var(--color-fg-muted) 30%, transparent);
  border-top-color: var(--color-fg-muted);
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
}
.load-text { font-size: 11px; color: var(--color-fg-muted); line-height: 1.3; }
.actions-skel {
  margin-left: auto; align-self: center;
  width: 180px; height: 32px; border-radius: 8px;
  background: linear-gradient(90deg, var(--color-bg) 0%, var(--color-surface) 50%, var(--color-bg) 100%);
  background-size: 200% 100%;
  animation: shimmer 1.4s linear infinite;
}
@keyframes shimmer { from { background-position: 200% 0 } to { background-position: -200% 0 } }

.caveats-table { width: 100%; border-collapse: collapse; font-size: 11px; table-layout: auto; }
.caveats-table th {
  text-align: left; font-weight: 500; color: var(--color-fg-muted);
  padding: 8px 6px; border-bottom: 1px solid var(--color-border);
}
.caveats-table td { padding: 8px 6px; border-bottom: 1px solid var(--color-border); vertical-align: middle; }
.caveats-table td.nowrap { white-space: nowrap; width: 1%; }
.caveats-table td.asset-cell { white-space: nowrap; min-width: 140px; }
.caveats-table td.tx-cell { width: 99%; max-width: 0; }
.caveats-table .tx {
  display: block; max-width: 100%;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-family: var(--font-mono, monospace);
}
.caveats-table a { color: var(--color-fg); text-decoration: underline; }
.pull {
  background: none; border: none; padding: 0; cursor: pointer;
  font-size: 11px; color: var(--color-fg); text-decoration: underline; white-space: nowrap;
}
.pull:disabled { opacity: 0.6; cursor: default; }
.caveats-table .ok { color: var(--color-success, #2e7d32); }
.caveats-table .muted { color: var(--color-fg-muted); }
</style>
