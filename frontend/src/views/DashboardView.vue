<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useDashboardStore } from '@/stores/dashboard';
import { useWallets } from '@/composables/useWallets';
import AssetMultiSelect from '@/components/common/AssetMultiSelect.vue';
import AssetSelect from '@/components/common/AssetSelect.vue';
import WalletMultiSelect from '@/components/common/WalletMultiSelect.vue';
import DateRangePicker from '@/components/common/DateRangePicker.vue';
import ContactSelect from '@/components/common/ContactSelect.vue';
import { useContacts } from '@/composables/useContacts';
import HoldingsChart from '@/components/dashboard/HoldingsChart.vue';
import TimeseriesTable from '@/components/dashboard/TimeseriesTable.vue';
import StakeAccountsCard from '@/components/dashboard/StakeAccountsCard.vue';
import CounterpartiesCard from '@/components/dashboard/CounterpartiesCard.vue';
import AssetConcentrationCard from '@/components/dashboard/AssetConcentrationCard.vue';
import RecentActivityCard from '@/components/dashboard/RecentActivityCard.vue';
import DefiPositionsCard from '@/components/dashboard/DefiPositionsCard.vue';
import { SOL_MINT, shortMint } from '@/lib/dashboard-defaults';

const dashboard = useDashboardStore();
const { wallets, fetchAll: fetchWallets } = useWallets();
const { contacts, fetchAll: fetchContacts } = useContacts();

// ─── Tabs ───────────────────────────────────────────────────────────────────
type DashboardTab = 'performance' | 'portfolio' | 'staking' | 'defi' | 'transfers';
const TAB_STORAGE_KEY = 'chainbook.dashboard.tab';
// First-time visitors land on Portfolio because the dominant question is
// "what do I have right now?". Existing users keep whichever tab they last
// picked (read from localStorage in loadPersistedTab) — Conservatism, no
// muscle-memory disruption.
const DEFAULT_TAB: DashboardTab = 'portfolio';

function loadPersistedTab(): DashboardTab {
  try {
    const v = localStorage.getItem(TAB_STORAGE_KEY);
    if (v === 'performance' || v === 'portfolio' || v === 'staking' || v === 'defi' || v === 'transfers') return v;
  } catch { /* private mode / quota */ }
  return DEFAULT_TAB;
}

const tab = ref<DashboardTab>(loadPersistedTab());
watch(tab, (v) => {
  try { localStorage.setItem(TAB_STORAGE_KEY, v); } catch { /* silent */ }
});

const TABS: { key: DashboardTab; short: string; title: string }[] = [
  { key: 'performance', short: 'Performance',       title: 'Holdings & net flow over time' },
  { key: 'portfolio',   short: 'Portfolio',         title: 'Portfolio composition' },
  { key: 'staking',     short: 'Staking',           title: 'Stake accounts' },
  { key: 'defi',        short: 'DeFi',              title: 'DeFi positions' },
  { key: 'transfers',   short: 'Transfer Activity', title: 'Counterparties & system transfers' },
];

// ─── Sub-tabs for Transfer Activity ─────────────────────────────────────────
type TransferSubTab = 'counterparties' | 'system';
const SUB_TAB_STORAGE_KEY = 'chainbook.dashboard.transferSubTab';

function loadPersistedSubTab(): TransferSubTab {
  try {
    const v = localStorage.getItem(SUB_TAB_STORAGE_KEY);
    if (v === 'counterparties' || v === 'system') return v;
  } catch { /* silent */ }
  return 'counterparties';
}
const transferSubTab = ref<TransferSubTab>(loadPersistedSubTab());
watch(transferSubTab, (v) => {
  try { localStorage.setItem(SUB_TAB_STORAGE_KEY, v); } catch { /* silent */ }
});

// ─── Per-tab filter state ──────────────────────────────────────────────────
// Each tab carries its own filter, independent of others. null = "all".
// Persist so the user's selection survives reload + tab switching.
function loadJson<T>(key: string, parse: (raw: unknown) => T | null, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    const parsed = JSON.parse(raw);
    return parse(parsed) ?? fallback;
  } catch { return fallback; }
}
function persistJson(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* silent */ }
}
const parseStringArrayOrNull = (v: unknown): string[] | null | null => {
  if (v === null) return null;
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v;
  return null;
};

const PORTFOLIO_MINTS_KEY   = 'chainbook.dashboard.portfolioMints';
const PORTFOLIO_HIDE_ZERO_KEY = 'chainbook.dashboard.portfolioHideZero';
const TRANSFER_CONTACT_KEY  = 'chainbook.dashboard.transferContact';

// Legacy per-tab wallet keys (v3 and earlier) — kept here ONLY so we can
// migrate any value the user had saved before we switched to the
// global wallet filter (dashboard.filters.walletIds). The migration
// runs once on mount, then the keys are removed.
const LEGACY_WALLET_KEYS = [
  'chainbook.dashboard.portfolioWallets',
  'chainbook.dashboard.stakingWallets',
  'chainbook.dashboard.defiWallets',
  'chainbook.dashboard.transferWallets',
] as const;

const portfolioMints   = ref<string[] | null>(loadJson(PORTFOLIO_MINTS_KEY,   parseStringArrayOrNull, null));
const portfolioHideZero = ref<boolean>(
  loadJson(PORTFOLIO_HIDE_ZERO_KEY, (v) => (typeof v === 'boolean' ? v : null), true),
);
const transferContact  = ref<string>(
  loadJson(TRANSFER_CONTACT_KEY, (v) => (typeof v === 'string' ? v : null), ''),
);

watch(portfolioMints,   (v) => persistJson(PORTFOLIO_MINTS_KEY,   v));
watch(portfolioHideZero, (v) => persistJson(PORTFOLIO_HIDE_ZERO_KEY, v));
watch(transferContact,  (v) => persistJson(TRANSFER_CONTACT_KEY,  v));

// One-time migration: if the store hasn't picked up a global wallet
// selection yet (filters.walletIds === null) but one of the legacy
// per-tab keys carries one, lift the first non-null value into the
// global filter, then clear all four legacy keys so future sessions
// don't see them. Idempotent — runs on every mount but only does
// something when there's still legacy state to lift.
function migrateLegacyWalletFilters(): void {
  if (dashboard.filters.walletIds !== null) {
    // Already have a global selection — just sweep the old keys.
    for (const k of LEGACY_WALLET_KEYS) {
      try { localStorage.removeItem(k); } catch { /* silent */ }
    }
    return;
  }
  for (const k of LEGACY_WALLET_KEYS) {
    const v = loadJson<string[] | null>(k, parseStringArrayOrNull, null);
    if (v !== null && Array.isArray(v) && v.length > 0) {
      dashboard.setWallets(v);
      break;
    }
  }
  for (const k of LEGACY_WALLET_KEYS) {
    try { localStorage.removeItem(k); } catch { /* silent */ }
  }
}
migrateLegacyWalletFilters();

function symbolForMint(m: string): string {
  if (m === SOL_MINT) return 'SOL';
  const held = dashboard.holdings?.holdings.find((h) => h.mint === m);
  if (held?.symbol) return held.symbol;
  const fromSeries = dashboard.timeseries?.series.find((s) => s.mint === m);
  if (fromSeries?.symbol) return fromSeries.symbol;
  return shortMint(m);
}

const historicalMints = computed(() => dashboard.holdings?.historicalMints ?? []);

// ─── Portfolio — backend already scoped holdings to the global wallet
// filter, so client-side we only narrow further by selected mints.
// Also drop holdings the user can't meaningfully read: when *both*
// symbol and priceUsd are missing the row is just a raw mint with no
// number attached — practically always airdrop noise or scam tokens.
// Mints that have a symbol but no DefiLlama price (e.g. long-tail
// project tokens) stay visible — the user might still want to see
// the balance.
const readableHoldings = computed(() =>
  (dashboard.holdings?.holdings ?? []).filter(
    (h) => (h.symbol && h.symbol.length > 0) || h.priceUsd !== null,
  ),
);

// "Zero balance" for the toggle means "no USD value to show": either the
// mint has no price at all, or the position is worth nothing. Rows still
// carrying units but priced at 0 are noise for a portfolio view.
const isZeroValue = (h: { valueUsd: number | null }): boolean =>
  h.valueUsd === null || h.valueUsd <= 0;

const zeroValueCount = computed(() => readableHoldings.value.filter(isZeroValue).length);

const filteredHoldings = computed(() => {
  let all = readableHoldings.value;
  if (portfolioHideZero.value) all = all.filter((h) => !isZeroValue(h));
  const mintFilter = portfolioMints.value;
  if (!mintFilter) return all;
  const mintSet = new Set(mintFilter);
  return all.filter((h) => mintSet.has(h.mint));
});
const filteredTotalUsd = computed(() =>
  filteredHoldings.value.reduce((s, h) => s + (h.valueUsd ?? 0), 0),
);

// ─── Transfer Activity — client-side narrow on selected contact for the
// counterparties leaderboard + router list. /api/dashboard/counterparties
// doesn't accept a contactAddress query param (would degenerate to one
// row backend-side anyway), so we filter post-fetch. RecentActivityCard
// is already filtered server-side via loadActivity(walletIds, contact).
const counterpartiesFiltered = computed(() => {
  const list = dashboard.counterparties?.counterparties ?? null;
  if (!list || !transferContact.value) return list;
  return list.filter((c) => c.address === transferContact.value);
});
const routersFiltered = computed(() => {
  const list = dashboard.counterparties?.routers ?? null;
  if (!list || !transferContact.value) return list;
  return list.filter((c) => c.address === transferContact.value);
});

// ─── Unified filter bar — same shell on every tab; controls light up
// or grey out based on which tab they apply to.
const canFilterDate    = computed(() => tab.value === 'performance');
const canFilterAsset   = computed(() => tab.value === 'performance' || tab.value === 'portfolio');
const canFilterContact = computed(() => tab.value === 'transfers');

// Wallet selection is global — every tab reads and writes the same
// dashboard.filters.walletIds. Changing the selection on one tab is
// immediately reflected when the user switches to another tab.
const walletModel = computed<string[] | null>(() => dashboard.filters.walletIds);
function onWalletUpdate(v: string[] | null): void {
  dashboard.setWallets(v);
}

function onPrimaryAssetUpdate(mint: string): void {
  if (!canFilterAsset.value || !mint) return;
  const second = dashboard.filters.mints[1];
  // Prevent the same mint occupying both slots — drop the secondary in
  // that case rather than silently de-duping behind the user's back.
  dashboard.setMints(second && second !== mint ? [mint, second] : [mint]);
}
function onSecondaryAssetUpdate(mint: string): void {
  if (!canFilterAsset.value) return;
  const primary = dashboard.filters.mints[0];
  if (!primary) return;
  if (!mint) { dashboard.setMints([primary]); return; }
  if (mint === primary) return;
  dashboard.setMints([primary, mint]);
}

async function reloadAll(): Promise<void> {
  const wids = dashboard.filters.walletIds;
  await Promise.all([
    dashboard.loadHoldings(wids),
    dashboard.loadTimeseries(),
    dashboard.loadStake(wids),
    dashboard.loadDefi(wids),
    dashboard.loadCounterparties(wids),
    dashboard.loadActivity(wids, transferContact.value),
  ]);
}

// Guard so the wallets-list watcher doesn't double-fire the initial load
// (it triggers synchronously when fetchWallets() mutates the singleton's
// state, which would race with onMounted's reloadAll and cancel the first
// batch via AbortController).
const initialLoadDone = ref(false);

onMounted(async () => {
  await Promise.all([fetchWallets(), fetchContacts()]);
  // Drop any persisted walletIds that no longer exist (e.g. after a
  // backup restore that regenerated UUIDs, or after switching accounts
  // in the same browser). Without this the dashboard sends ghost IDs
  // to the backend (403 "walletIds include wallets you do not own").
  dashboard.reconcileWalletIds(wallets.value.map((w) => w.id));
  await reloadAll();
  initialLoadDone.value = true;
});

// Global wallet filter changed → refetch *every* scoped endpoint so the
// active tab (and any inactive tab the user is about to switch to)
// reflects the new selection. loadTimeseries reads filters.walletIds
// directly from the store; the others take it as an argument.
//
// Debounced (~400ms): a multi-select interaction emits several intermediate
// walletIds values as the user ticks boxes; each would otherwise fire six
// endpoints (incl. the expensive /defi and /holdings) and burn paid RPC on
// states the user never settles on. The store aborts in-flight requests per
// endpoint, so coalescing to the final selection is free.
let walletFetchTimer: ReturnType<typeof setTimeout> | null = null;
watch(() => dashboard.filters.walletIds, (v) => {
  if (walletFetchTimer) clearTimeout(walletFetchTimer);
  walletFetchTimer = setTimeout(() => {
    walletFetchTimer = null;
    void dashboard.loadHoldings(v);
    void dashboard.loadTimeseries();
    void dashboard.loadStake(v);
    void dashboard.loadDefi(v);
    void dashboard.loadCounterparties(v);
    void dashboard.loadActivity(v, transferContact.value);
  }, 400);
});

// Wallet list itself changed (added / removed / renamed) → also refetch.
// `wallets` is the useWallets singleton, mutated by Settings → Wallets
// CRUD. Without this the Dashboard keeps showing stale data until a full
// page reload. Reconcile first to drop any IDs no longer in the user's
// set, then trigger the standard reload pass via the walletIds watcher
// (changing filters.walletIds fires it; if filters didn't change we
// still need to refetch since the underlying wallet set did).
//
// Gated by `initialLoadDone` — the first wallets-arrived event fires
// synchronously inside onMounted's Promise.all (before the explicit
// reloadAll), and without the gate we'd kick off the same six requests
// twice; the second batch's AbortController would cancel the first,
// surfacing as a stream of `(canceled)` rows in DevTools / Network.
watch(() => wallets.value.map((w) => w.id).join(','), async (newSig, oldSig) => {
  if (!initialLoadDone.value) return;
  if (newSig === oldSig) return;
  dashboard.reconcileWalletIds(wallets.value.map((w) => w.id));
  await reloadAll();
});

// Performance-only filters (metric / mints / granularity / date range)
// touch the timeseries endpoint only.
watch(() => dashboard.filters.metric,      () => { void dashboard.loadTimeseries(); });
watch(() => dashboard.filters.mints,       () => { void dashboard.loadTimeseries(); }, { deep: true });
watch(() => dashboard.filters.granularity, () => { void dashboard.loadTimeseries(); });
watch(() => dashboard.filters.customFrom,  () => { void dashboard.loadTimeseries(); });
watch(() => dashboard.filters.customTo,    () => { void dashboard.loadTimeseries(); });

// Transfers contact filter → refetch activity only (counterparties
// leaderboard doesn't accept a contact narrowing — would degenerate to
// a single row).
watch(transferContact, (v) => {
  void dashboard.loadActivity(dashboard.filters.walletIds, v);
});
</script>

<template>
  <section class="view">
    <header class="bar">
      <div class="title-block">
        <h1>Dashboard</h1>
        <p class="subtitle">Aggregate view across {{ wallets.length }} wallet{{ wallets.length === 1 ? '' : 's' }}.</p>
      </div>
      <!-- Inline metric chips on the right side of the title. Until the
           first /holdings response we show "—" rather than a fake 0,
           and the whole row dims (a skeleton would shift layout — chip
           widths vary). -->
      <ul class="header-metrics" :class="{ pending: !dashboard.holdings }" aria-label="Dashboard metrics">
        <li>
          <span class="lbl">Total USD</span>
          <span class="val mono">{{
            dashboard.holdings
              ? dashboard.holdings.totals.totalUsd.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
              : '—'
          }}</span>
        </li>
        <li>
          <span class="lbl">Holdings</span>
          <span class="val">{{ dashboard.holdings ? dashboard.holdings.totals.holdingsCount : '—' }}</span>
        </li>
        <li>
          <span class="lbl">Wallets</span>
          <span class="val">{{ wallets.length }}</span>
        </li>
      </ul>
    </header>

    <!-- First-load banner: between mount and the moment per-card loading
         states light up there's a 1-3s window where the whole view looks
         frozen. This stays visible until reloadAll's first pass settles. -->
    <div v-if="!initialLoadDone" class="initial-loader" role="status" aria-live="polite">
      <span class="il-spinner" aria-hidden="true"></span>
      <span>Loading dashboard…</span>
    </div>

    <nav class="tabs" role="tablist" aria-label="Dashboard sections">
      <button
        v-for="t in TABS"
        :key="t.key"
        type="button"
        role="tab"
        class="tab"
        :class="{ active: tab === t.key }"
        :aria-selected="tab === t.key"
        @click="tab = t.key"
      >{{ t.short }}</button>
    </nav>

    <!-- Filter bar: only render the controls relevant to the active tab.
         The wallet picker is always present (global scope). Other slots
         are inserted v-if so an empty bar doesn't reserve unused space. -->
    <div class="filter-bar" :aria-label="`Filters for ${tab} tab`">
      <div v-if="canFilterDate" class="ctrl">
        <DateRangePicker
          :from="dashboard.filters.customFrom ?? ''"
          :to="dashboard.filters.customTo ?? ''"
          @update:from="(v) => dashboard.setCustomFrom(v || null)"
          @update:to="(v) => dashboard.setCustomTo(v || null)"
        />
      </div>
      <div class="ctrl">
        <WalletMultiSelect
          :wallets="wallets"
          :model-value="walletModel"
          @update:model-value="onWalletUpdate"
        />
      </div>
      <div v-if="canFilterAsset" class="ctrl">
        <AssetMultiSelect
          v-if="tab === 'portfolio'"
          :holdings="dashboard.holdings?.holdings ?? []"
          :model-value="portfolioMints"
          @update:model-value="(v) => portfolioMints = v"
        />
        <template v-else>
          <AssetSelect
            :holdings="dashboard.holdings?.holdings ?? []"
            :historical-mints="historicalMints"
            :model-value="dashboard.filters.mints[0] ?? ''"
            @update:model-value="onPrimaryAssetUpdate"
          />
          <AssetSelect
            class="secondary"
            :holdings="dashboard.holdings?.holdings ?? []"
            :historical-mints="historicalMints"
            :model-value="dashboard.filters.mints[1] ?? ''"
            allow-empty
            empty-label="+ Compare with…"
            @update:model-value="onSecondaryAssetUpdate"
          />
        </template>
      </div>
      <div v-if="tab === 'portfolio'" class="ctrl">
        <button
          type="button"
          class="zero-toggle"
          :class="{ on: portfolioHideZero }"
          :aria-pressed="portfolioHideZero"
          :title="
            zeroValueCount > 0
              ? `${zeroValueCount} asset${zeroValueCount === 1 ? '' : 's'} with no USD value`
              : 'No zero-value assets right now'
          "
          @click="portfolioHideZero = !portfolioHideZero"
        >
          <span class="box" aria-hidden="true">{{ portfolioHideZero ? '✓' : '' }}</span>
          Hide zero balances
          <span v-if="zeroValueCount > 0" class="count mono">{{ zeroValueCount }}</span>
        </button>
      </div>
      <div v-if="canFilterContact" class="ctrl">
        <ContactSelect
          :contacts="contacts"
          :model-value="transferContact"
          @update:model-value="(v) => (transferContact = v)"
        />
      </div>
    </div>

    <section v-if="tab === 'performance'" class="tab-section">
      <h2 class="section-title">Holdings & net flow over time</h2>
      <div class="chart-table">
        <HoldingsChart
          :data="dashboard.timeseries"
          :metric="dashboard.filters.metric"
          :mints="dashboard.filters.mints"
          :symbols="dashboard.filters.mints.map(symbolForMint)"
          :unit="dashboard.filters.unit"
          :granularity="dashboard.filters.granularity"
          :loading="dashboard.loading.timeseries"
          :error-message="dashboard.error.timeseries"
          @retry="dashboard.loadTimeseries()"
          @update:metric="(v) => dashboard.setMetric(v)"
          @update:unit="(v) => dashboard.setUnit(v)"
          @update:granularity="(v) => dashboard.setGranularity(v)"
        />

        <TimeseriesTable
          :data="dashboard.timeseries"
          :loading="dashboard.loading.timeseries"
          :metric="dashboard.filters.metric"
          :mints="dashboard.filters.mints"
          :symbols="dashboard.filters.mints.map(symbolForMint)"
          :unit="dashboard.filters.unit"
        />
      </div>
    </section>

    <section v-else-if="tab === 'portfolio'" class="tab-section">
      <h2 class="section-title">Portfolio composition</h2>
      <AssetConcentrationCard
        :holdings="filteredHoldings"
        :total-usd="filteredTotalUsd"
        :loading="dashboard.loading.holdings && !dashboard.holdings"
        :wallets="wallets"
      />
    </section>

    <section v-else-if="tab === 'staking'" class="tab-section">
      <h2 class="section-title">Stake accounts</h2>
      <StakeAccountsCard
        :data="dashboard.stake"
        :loading="dashboard.loading.stake"
        :error-message="dashboard.error.stake"
        @retry="dashboard.loadStake(dashboard.filters.walletIds)"
      />
    </section>

    <section v-else-if="tab === 'defi'" class="tab-section">
      <h2 class="section-title">DeFi positions</h2>
      <DefiPositionsCard
        :data="dashboard.defi"
        :loading="dashboard.loading.defi"
        :error-message="dashboard.error.defi"
        :wallets="wallets"
        :symbol-for-mint="symbolForMint"
        @retry="dashboard.loadDefi(dashboard.filters.walletIds)"
      />
    </section>

    <section v-else-if="tab === 'transfers'" class="tab-section">
      <h2 class="section-title">Counterparties & system transfers</h2>

      <nav class="sub-tabs" role="tablist" aria-label="Transfer activity sub-sections">
        <button
          type="button"
          role="tab"
          class="sub-tab"
          :class="{ active: transferSubTab === 'counterparties' }"
          :aria-selected="transferSubTab === 'counterparties'"
          @click="transferSubTab = 'counterparties'"
        >Counterparties</button>
        <button
          type="button"
          role="tab"
          class="sub-tab"
          :class="{ active: transferSubTab === 'system' }"
          :aria-selected="transferSubTab === 'system'"
          @click="transferSubTab = 'system'"
        >System</button>
      </nav>

      <template v-if="transferSubTab === 'counterparties'">
        <CounterpartiesCard
          :rows="counterpartiesFiltered"
          :loading="dashboard.loading.counterparties"
          :error-message="dashboard.error.counterparties"
          @retry="dashboard.loadCounterparties(dashboard.filters.walletIds)"
        />

        <RecentActivityCard
          :data="dashboard.activity"
          :loading="dashboard.loading.activity"
          :error-message="dashboard.error.activity"
          @retry="dashboard.loadActivity(dashboard.filters.walletIds, transferContact)"
        />
      </template>

      <template v-else>
        <CounterpartiesCard
          :rows="routersFiltered"
          :loading="dashboard.loading.counterparties"
          :error-message="dashboard.error.counterparties"
          title="Router & flash-loan PDAs"
          empty-message="No router / flash-loan activity in the current window."
          @retry="dashboard.loadCounterparties(dashboard.filters.walletIds)"
        />
      </template>
    </section>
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
/* Header metrics — compact horizontal strip on the right side of the
   title row. Each metric is "label value" inline, separated by hairlines
   inside one bordered container. No oversized values, no uppercase
   shouting — reads as quiet supporting data, not a KPI dashboard. */
.header-metrics {
  list-style: none;
  margin: 0;
  padding: 6px 12px;
  display: inline-flex;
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
.header-metrics.pending {
  opacity: 0.55;
  position: relative;
}
.header-metrics.pending::after {
  /* Slow shimmer band that hints "data is on the way" without resizing. */
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: linear-gradient(90deg, transparent 0%, color-mix(in srgb, var(--color-accent) 18%, transparent) 50%, transparent 100%);
  background-size: 200% 100%;
  animation: shimmer-band 1.6s linear infinite;
  pointer-events: none;
}
@keyframes shimmer-band { from { background-position: 200% 0 } to { background-position: -200% 0 } }

/* Out of the layout flow — a fixed toast at the bottom. In-flow it pushed
   the tabs/cards down and the whole view jumped when it disappeared. */
.initial-loader {
  position: fixed;
  bottom: 24px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 90;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 6px 14px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--color-bg-elev);
  font-size: 12px;
  color: var(--color-fg-muted);
  box-shadow: var(--shadow-pop);
  white-space: nowrap;
}
.il-spinner {
  width: 12px; height: 12px;
  border: 2px solid color-mix(in srgb, var(--color-accent) 30%, transparent);
  border-top-color: var(--color-accent);
  border-radius: 50%;
  animation: il-spin 0.7s linear infinite;
}
@keyframes il-spin { to { transform: rotate(360deg) } }
.title-block h1 {
  margin: 0;
  font-size: 28px; font-weight: 500; letter-spacing: -0.01em;
}
.subtitle { margin: 1px 0 0; font-size: 11px; color: var(--color-fg-muted); }

/* Top-level tabs — same pill style as the Settings tabs (ConfigurationView):
 * rounded frame, transparent buttons, soft surface fill on the active pill.
 * Scrolls sideways on a phone with no visible scrollbar. */
.tabs {
  display: flex;
  gap: 4px;
  padding: 4px;
  margin: 10px 0;
  align-self: flex-start;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--color-bg-elev);
  width: fit-content;
  max-width: 100%;
  overflow-x: auto;
  scrollbar-width: none;
}
.tabs::-webkit-scrollbar { display: none; }
.tab {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--color-fg-muted);
  padding: 7px 14px;
  font-size: 13px;
  font-weight: 500;
  border-radius: 6px;
  cursor: pointer;
  flex-shrink: 0;
  white-space: nowrap;
  transition: color 120ms, background-color 120ms;
}
.tab:hover {
  color: var(--color-fg);
}
.tab.active {
  color: var(--color-fg);
  background: var(--color-surface-2);
}

/* Sub-tabs inside Transfer Activity share the same pill look. */
.sub-tabs {
  display: flex;
  gap: 4px;
  padding: 4px;
  align-self: flex-start;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--color-bg-elev);
  width: fit-content;
  max-width: 100%;
  overflow-x: auto;
  scrollbar-width: none;
}
.sub-tabs::-webkit-scrollbar { display: none; }
.sub-tab {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--color-fg-muted);
  padding: 7px 14px;
  font-size: 13px;
  font-weight: 500;
  border-radius: 6px;
  cursor: pointer;
  flex-shrink: 0;
  white-space: nowrap;
  transition: color 120ms, background-color 120ms;
}
.sub-tab:hover {
  color: var(--color-fg);
}
.sub-tab.active {
  color: var(--color-fg);
  background: var(--color-surface-2);
}

.tab-section { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.tab-section > * { min-width: 0; }
.section-title {
  margin: 0;
  font-size: 14px;
  font-weight: 500;
  letter-spacing: -0.005em;
  color: var(--color-fg);
}

/* Unified filter bar — same shell on every tab; controls become active
 * or inactive depending on the current tab's filter scope. Card-style
 * matches DashboardFilterBar (now retired here in favour of inline
 * controls bound to per-tab state). */
.filter-bar {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 10px;
  padding: 14px 16px;
  outline: 1px solid var(--color-border);
  border-radius: 14px;
  background: var(--card-inner);
}
.filter-bar > * { flex: 0 0 auto; }
.filter-bar > :deep(.dr-root) { width: auto; }
.filter-bar > :deep(.dr-root) .trigger { width: auto; min-width: 200px; }

.ctrl { display: inline-flex; gap: 6px; }
/* Secondary asset picker reads as a quieter "+ add comparison" affordance
 * until the user picks a value — a dashed border + muted background
 * differentiate it from the primary control. */
.ctrl :deep(.ams-root.secondary .trigger) {
  border-style: dashed;
  background: var(--color-bg);
  color: var(--color-fg-muted);
}
.ctrl :deep(.ams-root.secondary .trigger:hover) {
  border-style: solid;
  color: var(--color-fg);
}

/* Zero-balance toggle — same height/shape as the neighbouring select
 * triggers so the bar reads as one row of controls. */
.zero-toggle {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: var(--control-h);
  padding: 0 12px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-bg);
  color: var(--color-fg-muted);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
}
.zero-toggle:hover { color: var(--color-fg); }
.zero-toggle.on {
  color: var(--color-fg);
  background: var(--color-bg-elev);
  border-color: var(--color-fg-muted);
}
.zero-toggle .box {
  display: inline-grid;
  place-items: center;
  width: 14px;
  height: 14px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: var(--color-bg-elev);
  font-size: 10px;
  line-height: 1;
}
.zero-toggle.on .box {
  border-color: var(--color-fg);
  background: var(--color-fg);
  color: var(--color-bg-elev);
}
.zero-toggle .count { color: var(--color-fg-faint); font-size: 11px; }
@media (max-width: 720px) {
  .filter-bar { flex-wrap: wrap; }
  .header-metrics { flex-wrap: wrap; row-gap: 4px; }
}

/* Chart + table render inside a single shared frame: chart loses its
 * bottom border-radius, table loses its top border-radius and the seam
 * border, so they read as one unit. */
.chart-table { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0; }
/* min-width:0 so an early-mounted echarts canvas (measured before the
   final layout settles) can't prop the card wider than the column —
   autoresize then shrinks it to fit. */
.chart-table > * { min-width: 0; }
.chart-table > :deep(.card:first-child) {
  border-radius: 12px 12px 0 0;
  border-bottom: 0;
}
.chart-table > :deep(.card:last-child) {
  border-radius: 0 0 12px 12px;
  box-shadow: none;
}
</style>
