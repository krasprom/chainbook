import { defineStore } from 'pinia';
import { ref, watch } from 'vue';
import { api, ApiHttpError } from '@/api/client';
import type {
  DashboardMetric,
  HoldingsResponse,
  TimeseriesResponse,
  StakeResponse,
  CounterpartiesResponse,
  DefiResponse,
  PaginatedTransfers,
  Transfer,
} from '@/types/api';
import { DEFAULT_MINT } from '@/lib/dashboard-defaults';

export const DASHBOARD_STORAGE_KEY = 'chainbook.dashboard.filters.v3';
const DASHBOARD_STORAGE_KEY_V2 = 'chainbook.dashboard.filters.v2';

export type DashboardUnit = 'native' | 'usd';
export type DashboardGranularityChoice = 'day' | 'month';

export interface DashboardFilters {
  walletIds: string[] | null;
  /** Selected assets (mints) for the Performance chart. Length 1–2: the
   *  first is plotted on the left Y-axis, the optional second on the
   *  right. Frontend caps at 2; backend supports more but we don't. */
  mints: string[];
  metric: DashboardMetric;
  /** Y-axis: native units of the asset, or USD value. */
  unit: DashboardUnit;
  /** Bucket granularity (chart + table). Sent verbatim to backend. */
  granularity: DashboardGranularityChoice;
  /** YYYY-MM-DD or null. Empty for both = "All time". */
  customFrom: string | null;
  customTo: string | null;
}

const defaultFilters = (): DashboardFilters => ({
  walletIds: null,
  mints: [DEFAULT_MINT],
  metric: 'holdings',
  unit: 'native',
  granularity: 'day',
  customFrom: null,
  customTo: null,
});

function load(): DashboardFilters {
  try {
    const raw = localStorage.getItem(DASHBOARD_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DashboardFilters>;
      const base = defaultFilters();
      const mints = Array.isArray(parsed.mints) && parsed.mints.length > 0
        ? parsed.mints.slice(0, 2)
        : base.mints;
      return {
        ...base,
        ...parsed,
        mints,
        walletIds: Array.isArray(parsed.walletIds) || parsed.walletIds === null
          ? (parsed.walletIds as string[] | null)
          : base.walletIds,
      };
    }
    // Migrate from v2: { mint: string, ... } → v3 { mints: [mint], ... }.
    const rawV2 = localStorage.getItem(DASHBOARD_STORAGE_KEY_V2);
    if (rawV2) {
      const parsed = JSON.parse(rawV2) as Partial<DashboardFilters> & { mint?: string; mints?: string[] };
      const base = defaultFilters();
      const mints = typeof parsed.mint === 'string' && parsed.mint.length > 0
        ? [parsed.mint]
        : Array.isArray(parsed.mints) && parsed.mints.length > 0
          ? parsed.mints.slice(0, 2)
          : base.mints;
      return {
        ...base,
        ...parsed,
        mints,
        walletIds: Array.isArray(parsed.walletIds) || parsed.walletIds === null
          ? (parsed.walletIds as string[] | null)
          : base.walletIds,
      };
    }
    return defaultFilters();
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

/** `true` when the user explicitly selected zero wallets (empty array,
 *  not `null` which means "all"). All scoped dashboard endpoints
 *  short-circuit to empty payloads in this case — no backend round-trip,
 *  no "all wallets" fallback. */
function isEmptySelection(arr?: string[] | null): boolean {
  return Array.isArray(arr) && arr.length === 0;
}

export const useDashboardStore = defineStore('dashboard', () => {
  const filters = ref<DashboardFilters>(load());
  const holdings = ref<HoldingsResponse | null>(null);
  const timeseries = ref<TimeseriesResponse | null>(null);
  const stake = ref<StakeResponse | null>(null);
  const counterparties = ref<CounterpartiesResponse | null>(null);
  const activity = ref<Transfer[] | null>(null);
  const defi = ref<DefiResponse | null>(null);
  const loading = ref({
    holdings: false, timeseries: false, stake: false,
    counterparties: false, activity: false, defi: false,
  });
  const errorState = ref<{
    holdings: string | null; timeseries: string | null;
    stake: string | null; counterparties: string | null;
    activity: string | null; defi: string | null;
  }>({
    holdings: null, timeseries: null, stake: null,
    counterparties: null, activity: null, defi: null,
  });

  let holdingsAbort: AbortController | null = null;
  let timeseriesAbort: AbortController | null = null;
  let stakeAbort: AbortController | null = null;
  let cpAbort: AbortController | null = null;
  let activityAbort: AbortController | null = null;
  let defiAbort: AbortController | null = null;

  // We deliberately DO NOT null-out cached data on scope change. Doing that
  // makes every dashboard card flip into its skeleton state while the new
  // fetch is in flight, which thrashes the layout (different cards have
  // different empty heights). Instead, loaders keep the previous payload
  // visible and rely on each card to render a small loading overlay on top
  // when `loading.<endpoint> === true`. The shown values are momentarily
  // stale (≤ 1–2 RTT), which is acceptable since the layout stays still.
  watch(filters, (f) => persist(f), { deep: true });

  // ─── Loaders ──────────────────────────────────────────────────────────────
  // Each loader is parameterised by walletIds so the active tab can scope its
  // dataset to the wallets it cares about. Performance also scopes by date /
  // mint / metric via dashboard.filters → loadTimeseries. DashboardView is
  // responsible for picking the right walletIds per tab and refetching on
  // tab/filter change.

  async function loadHoldings(walletIds?: string[] | null): Promise<void> {
    holdingsAbort?.abort();
    if (isEmptySelection(walletIds)) {
      holdings.value = {
        holdings: [], totals: { totalUsd: 0, holdingsCount: 0 },
        priceErrors: [], pricedAt: new Date().toISOString(), historicalMints: [],
      };
      loading.value.holdings = false;
      errorState.value.holdings = null;
      return;
    }
    holdingsAbort = new AbortController();
    loading.value.holdings = true;
    errorState.value.holdings = null;
    try {
      holdings.value = await api.get<HoldingsResponse>('/api/dashboard/holdings', {
        query: { walletIds: csv(walletIds) },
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

  async function loadCounterparties(walletIds?: string[] | null): Promise<void> {
    cpAbort?.abort();
    if (isEmptySelection(walletIds)) {
      counterparties.value = {
        counterparties: [], routers: [], totals: { inflowUsd: 0, outflowUsd: 0 },
      };
      loading.value.counterparties = false;
      errorState.value.counterparties = null;
      return;
    }
    cpAbort = new AbortController();
    loading.value.counterparties = true;
    errorState.value.counterparties = null;
    try {
      counterparties.value = await api.get<CounterpartiesResponse>('/api/dashboard/counterparties', {
        query: { limit: 25, walletIds: csv(walletIds) },
        signal: cpAbort.signal,
      });
    } catch (err) {
      if ((err as { name?: string }).name === 'AbortError') return;
      errorState.value.counterparties =
        err instanceof ApiHttpError ? err.message : 'Failed to load counterparties';
    } finally {
      loading.value.counterparties = false;
    }
  }

  async function loadActivity(
    walletIds?: string[] | null,
    contactAddress?: string,
  ): Promise<void> {
    activityAbort?.abort();
    if (isEmptySelection(walletIds)) {
      activity.value = [];
      loading.value.activity = false;
      errorState.value.activity = null;
      return;
    }
    activityAbort = new AbortController();
    loading.value.activity = true;
    errorState.value.activity = null;
    try {
      // /transfers takes a single walletId — pass through only when the
      // tab filter narrows to exactly one wallet; otherwise show the
      // full account's recent activity.
      const wid = walletIds && walletIds.length === 1 ? walletIds[0] : undefined;
      // When a contact is selected the user is investigating that single
      // counterparty — show as much of their history as the backend will
      // give us, not just the recent 12. Without contact filter we keep
      // the snapshot view (12 recent legs).
      const limit = contactAddress ? 100 : 12;
      const r = await api.get<PaginatedTransfers>('/api/transfers', {
        query: {
          page: 1,
          limit,
          walletId: wid,
          contactAddress: contactAddress || undefined,
          antiSpam: 'true',
          hideRentOverhead: 'true',
          hideFee: 'true',
        },
        signal: activityAbort.signal,
      });
      activity.value = r.data;
    } catch (err) {
      if ((err as { name?: string }).name === 'AbortError') return;
      errorState.value.activity =
        err instanceof ApiHttpError ? err.message : 'Failed to load activity';
    } finally {
      loading.value.activity = false;
    }
  }

  async function loadDefi(walletIds?: string[] | null): Promise<void> {
    defiAbort?.abort();
    if (isEmptySelection(walletIds)) {
      defi.value = {
        positions: [],
        totals: { totalUsd: 0, positionsCount: 0 },
        fetchedAt: new Date().toISOString(),
      };
      loading.value.defi = false;
      errorState.value.defi = null;
      return;
    }
    defiAbort = new AbortController();
    loading.value.defi = true;
    errorState.value.defi = null;
    try {
      defi.value = await api.get<DefiResponse>('/api/dashboard/defi', {
        query: { walletIds: csv(walletIds) },
        signal: defiAbort.signal,
      });
    } catch (err) {
      if ((err as { name?: string }).name === 'AbortError') return;
      errorState.value.defi =
        err instanceof ApiHttpError ? err.message : 'Failed to load DeFi positions';
    } finally {
      loading.value.defi = false;
    }
  }

  async function loadStake(walletIds?: string[] | null): Promise<void> {
    stakeAbort?.abort();
    if (isEmptySelection(walletIds)) {
      stake.value = {
        accounts: [],
        totals: { activeSol: 0, activatingSol: 0, deactivatingSol: 0, inactiveSol: 0, undelegatedSol: 0 },
        byValidator: [],
      };
      loading.value.stake = false;
      errorState.value.stake = null;
      return;
    }
    stakeAbort = new AbortController();
    loading.value.stake = true;
    errorState.value.stake = null;
    try {
      stake.value = await api.get<StakeResponse>('/api/dashboard/stake', {
        query: { walletIds: csv(walletIds) },
        signal: stakeAbort.signal,
      });
    } catch (err) {
      if ((err as { name?: string }).name === 'AbortError') return;
      errorState.value.stake =
        err instanceof ApiHttpError ? err.message : 'Failed to load stake';
    } finally {
      loading.value.stake = false;
    }
  }

  async function loadTimeseries(): Promise<void> {
    timeseriesAbort?.abort();
    if (isEmptySelection(filters.value.walletIds)) {
      const nowIso = new Date().toISOString();
      timeseries.value = {
        metric: filters.value.metric,
        granularity: filters.value.granularity,
        range: { from: nowIso, to: nowIso },
        series: [],
        totals: { startUsd: 0, endUsd: 0, deltaUsd: 0, deltaPct: 0 },
      };
      loading.value.timeseries = false;
      errorState.value.timeseries = null;
      return;
    }
    timeseriesAbort = new AbortController();
    loading.value.timeseries = true;
    errorState.value.timeseries = null;
    try {
      timeseries.value = await api.get<TimeseriesResponse>('/api/dashboard/timeseries', {
        query: {
          metric: filters.value.metric,
          // range stays ALL on the wire — the frontend lets the user pick
          // a custom window via the DateRangePicker; presets like "Last
          // 30 days" set dateFrom/dateTo concretely. "All time" leaves
          // both empty so the backend uses the unbounded ALL behaviour.
          range: 'ALL',
          granularity: filters.value.granularity,
          dateFrom: filters.value.customFrom
            ? `${filters.value.customFrom}T00:00:00.000Z`
            : undefined,
          dateTo: filters.value.customTo
            ? `${filters.value.customTo}T23:59:59.999Z`
            : undefined,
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

  function setWallets(ids: string[] | null): void { filters.value.walletIds = ids; }

  /**
   * Prune `filters.walletIds` against the actual wallets the user owns.
   *
   * Persisted filter state from localStorage outlives backup-restores and
   * cross-account switches — both regenerate wallet UUIDs. Without this
   * pruning the dashboard sends ghost IDs to the backend (403 "walletIds
   * include wallets you do not own") and the selector trigger still says
   * "1 wallet" while no row in the dropdown is checked. Call this once
   * the wallets list is known to converge UI state to reality.
   *
   * - `walletIds === null` → no-op (means "All wallets", always valid).
   * - All persisted IDs valid → no-op.
   * - Some valid → keep the valid subset.
   * - None valid → reset to `null` (defaults to all wallets).
   */
  function reconcileWalletIds(availableIds: readonly string[]): void {
    if (filters.value.walletIds === null) return;
    const valid = new Set(availableIds);
    const kept = filters.value.walletIds.filter((id) => valid.has(id));
    if (kept.length === filters.value.walletIds.length) return; // no change
    filters.value.walletIds = kept.length > 0 ? kept : null;
  }
  function setMints(mints: string[]): void {
    // Always at least one. Cap at 2 — the chart only handles dual axes.
    if (mints.length === 0) return;
    filters.value.mints = mints.slice(0, 2);
  }
  function setMetric(m: DashboardMetric): void { filters.value.metric = m; }
  function setUnit(u: DashboardUnit): void { filters.value.unit = u; }
  function setGranularity(g: DashboardGranularityChoice): void { filters.value.granularity = g; }
  function setCustomFrom(v: string | null): void { filters.value.customFrom = v || null; }
  function setCustomTo(v: string | null): void { filters.value.customTo = v || null; }

  function reset(): void {
    holdingsAbort?.abort();
    timeseriesAbort?.abort();
    stakeAbort?.abort();
    cpAbort?.abort();
    activityAbort?.abort();
    defiAbort?.abort();
    holdings.value = null;
    timeseries.value = null;
    stake.value = null;
    counterparties.value = null;
    activity.value = null;
    defi.value = null;
    errorState.value = {
      holdings: null, timeseries: null, stake: null,
      counterparties: null, activity: null, defi: null,
    };
    loading.value = {
      holdings: false, timeseries: false, stake: false,
      counterparties: false, activity: false, defi: false,
    };
    filters.value = defaultFilters();
    try { localStorage.removeItem(DASHBOARD_STORAGE_KEY); } catch { /* noop */ }
  }

  return {
    filters, holdings, timeseries, stake, counterparties, activity, defi,
    loading, error: errorState,
    loadHoldings, loadTimeseries, loadStake, loadCounterparties, loadActivity, loadDefi,
    setWallets, reconcileWalletIds, setMints, setMetric, setUnit, setGranularity,
    setCustomFrom, setCustomTo,
    reset,
  };
});
