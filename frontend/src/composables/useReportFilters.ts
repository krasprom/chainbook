import { ref, computed, watch } from 'vue';

// YYYY-MM-DD `n` months back from today (used to seed Custom range).
function isoMonthsAgo(n: number): string {
  const d = new Date();
  d.setMonth(d.getMonth() - n);
  return d.toISOString().slice(0, 10);
}
function isoToday(): string { return new Date().toISOString().slice(0, 10); }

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

// Switching to Custom range with no dates yet defaults to the last 12 months
// (not all-time) — a more useful starting window the user can then narrow.
watch(periodMode, (mode) => {
  if (mode === 'range' && !from.value && !to.value) {
    from.value = isoMonthsAgo(12);
    to.value = isoToday();
  }
}, { flush: 'sync' });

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
