import { defineStore } from 'pinia';
import { ref, computed, watch } from 'vue';
import { api } from '@/api/client';
import type { PaginatedTransfers, Transfer, TransferDirection } from '@/types/api';
import { walletFilterQuery } from '@/lib/wallet-roles';

const STORAGE_KEY = 'chainbook.transfers.filters.v2';

export interface TransferFilters {
  dateFrom: string;
  dateTo: string;
  direction: TransferDirection | '';
  walletId: string;
  /** Multi-select transfer types — backend accepts CSV via `types`. */
  types: string[];
  /** Multi-select category ids (leaves) — CSV via `categoryIds`. */
  categoryIds: string[];
  contactAddress: string;
  /** Single-asset filter (mint address). Empty = no filter. */
  mint: string;
  amountFrom: string;
  amountTo: string;
  search: string;
  visible: '' | 'true' | 'false';
  antiSpam: boolean;
  hideBlocked: boolean;
  hideRentOverhead: boolean;
  hideFee: boolean;
  hideSwap: boolean;
}

export const emptyFilters = (): TransferFilters => ({
  dateFrom: '',
  dateTo: '',
  direction: '',
  walletId: '',
  types: [],
  categoryIds: [],
  contactAddress: '',
  mint: '',
  amountFrom: '',
  amountTo: '',
  search: '',
  visible: '',
  antiSpam: true,
  hideBlocked: true,
  hideRentOverhead: true,
  hideFee: true,
  hideSwap: false,
});

/**
 * Hydrate filters from localStorage. Anything missing or shape-mismatched
 * falls back to defaults — the storage key is versioned so adding new
 * fields doesn't poison old saved state.
 */
function loadPersistedFilters(): TransferFilters {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return emptyFilters();
    const parsed = JSON.parse(raw) as Partial<TransferFilters>;
    const empty = emptyFilters();
    return {
      ...empty,
      ...parsed,
      types: Array.isArray(parsed.types) ? parsed.types : empty.types,
      categoryIds: Array.isArray(parsed.categoryIds) ? parsed.categoryIds : empty.categoryIds,
    };
  } catch {
    return emptyFilters();
  }
}

function persistFilters(f: TransferFilters): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(f));
  } catch {
    /* quota exceeded / private mode — silent */
  }
}

export const useTransfersStore = defineStore('transfers', () => {
  const items = ref<Transfer[]>([]);
  const total = ref(0);
  const page = ref(1);
  const limit = ref(50);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const filters = ref<TransferFilters>(loadPersistedFilters());
  const totals = ref<PaginatedTransfers['totals']>(null);

  const totalPages = computed(() =>
    total.value === 0 ? 1 : Math.ceil(total.value / limit.value),
  );

  const activeFilterCount = computed(() => {
    let n = 0;
    const f = filters.value;
    if (f.dateFrom) n += 1;
    if (f.dateTo) n += 1;
    if (f.direction) n += 1;
    if (f.walletId) n += 1;
    if (f.types.length > 0) n += 1;
    if (f.categoryIds.length > 0) n += 1;
    if (f.contactAddress) n += 1;
    if (f.mint) n += 1;
    if (f.amountFrom) n += 1;
    if (f.amountTo) n += 1;
    if (f.search) n += 1;
    if (f.visible) n += 1;
    if (!f.antiSpam) n += 1;
    if (!f.hideBlocked) n += 1;
    if (!f.hideRentOverhead) n += 1;
    if (!f.hideFee) n += 1;
    if (f.hideSwap) n += 1;
    return n;
  });

  // Abort the in-flight request when a newer one starts, and guard against
  // out-of-order responses clobbering newer state (a slow earlier request
  // resolving after a faster later one). Without this, rapid filter changes
  // could leave the table showing stale results for a previous filter state.
  let inflightAbort: AbortController | null = null;
  let requestSeq = 0;
  // Signature of the filter the current `total` was counted for. While it
  // matches, paging sends skipCount=1 so the server skips the (page-invariant)
  // COUNT(*) and we keep the total we already hold.
  let countedFilterSig: string | null = null;

  async function fetchPage(): Promise<void> {
    inflightAbort?.abort();
    const abort = new AbortController();
    inflightAbort = abort;
    const seq = ++requestSeq;
    loading.value = true;
    error.value = null;
    try {
      const query: Record<string, string | number | undefined> = {
        page: page.value,
        limit: limit.value,
      };
      const f = filters.value;
      if (f.dateFrom) query['dateFrom'] = f.dateFrom;
      if (f.dateTo) query['dateTo'] = f.dateTo;
      if (f.direction) query['direction'] = f.direction;
      Object.assign(query, walletFilterQuery(f.walletId));
      if (f.types.length > 0) query['types'] = f.types.join(',');
      if (f.categoryIds.length > 0) query['categoryIds'] = f.categoryIds.join(',');
      if (f.contactAddress) query['contactAddress'] = f.contactAddress;
      if (f.mint) query['mint'] = f.mint;
      if (f.amountFrom) query['amountFrom'] = f.amountFrom;
      if (f.amountTo) query['amountTo'] = f.amountTo;
      if (f.search) query['search'] = f.search;
      if (f.visible) query['visible'] = f.visible;
      if (f.antiSpam) query['antiSpam'] = 'true';
      if (!f.hideBlocked) query['hideBlocked'] = 'false';
      if (f.hideRentOverhead) query['hideRentOverhead'] = 'true';
      if (f.hideFee) query['hideFee'] = 'true';
      if (f.hideSwap) query['hideSwap'] = 'true';

      // The COUNT(*) only depends on the filter, not the page. If this fetch
      // uses the same filter the current total was counted for, tell the server
      // to skip it and keep our cached total. Any filter change resets page to
      // 1 (resetFilters / the filters watcher), so a filter-change fetch never
      // carries skipCount.
      const { page: _p, limit: _l, ...filterOnly } = query;
      void _p; void _l;
      const filterSig = JSON.stringify(filterOnly);
      const canSkipCount = countedFilterSig === filterSig && total.value > 0;
      if (canSkipCount) query['skipCount'] = '1';

      const res = await api.get<PaginatedTransfers>('/api/transfers', { query, signal: abort.signal });
      // Ignore a response that a newer request has superseded.
      if (seq !== requestSeq) return;
      items.value = res.data;
      // null total ⇒ server skipped the COUNT; keep the cached value.
      if (res.total !== null && res.total !== undefined) {
        total.value = res.total;
        countedFilterSig = filterSig;
      }
      totals.value = res.totals ?? null;
    } catch (err) {
      if (abort.signal.aborted || (err as { name?: string })?.name === 'AbortError') return;
      if (seq !== requestSeq) return;
      error.value = err instanceof Error ? err.message : 'Failed to load transfers';
    } finally {
      // Only the latest request controls the loading flag.
      if (seq === requestSeq) loading.value = false;
    }
  }

  function resetFilters(): void {
    filters.value = emptyFilters();
    page.value = 1;
    persistFilters(filters.value);
  }

  function setPage(n: number): void {
    page.value = Math.max(1, Math.min(totalPages.value, n));
  }

  async function setVisibility(id: string, visible: boolean): Promise<void> {
    const updated = await api.put<Transfer>(`/api/transfers/${id}`, { visible });
    const idx = items.value.findIndex((t) => t.id === id);
    if (idx >= 0) items.value[idx] = updated;
  }

  async function addManual(payload: Record<string, unknown>): Promise<Transfer> {
    const created = await api.post<Transfer>('/api/transfers', payload);
    items.value.unshift(created);
    total.value += 1;
    return created;
  }

  // Debounce only the network call (not persistence) so typing in the search /
  // amount inputs doesn't fire a full /api/transfers query per keystroke. The
  // fetch is cheap to coalesce — the latest filter state is what matters.
  let fetchTimer: ReturnType<typeof setTimeout> | null = null;
  function debouncedFetch(delayMs: number): void {
    if (fetchTimer) clearTimeout(fetchTimer);
    fetchTimer = setTimeout(() => {
      fetchTimer = null;
      void fetchPage();
    }, delayMs);
  }

  // Free-text / numeric fields change per keystroke → debounce. Selects and
  // toggles are discrete → fetch immediately for snappy UI.
  const DEBOUNCED_FIELDS: Array<keyof TransferFilters> = ['search', 'amountFrom', 'amountTo'];

  // Auto-refetch + persist when filters change.
  watch(
    filters,
    (next, prev) => {
      persistFilters(next);
      const onlyDebouncedChanged =
        prev !== undefined &&
        DEBOUNCED_FIELDS.some((k) => next[k] !== prev[k]) &&
        (Object.keys(next) as Array<keyof TransferFilters>).every(
          (k) => DEBOUNCED_FIELDS.includes(k) || JSON.stringify(next[k]) === JSON.stringify(prev[k]),
        );
      if (onlyDebouncedChanged) debouncedFetch(300);
      else void fetchPage();
    },
    { deep: true },
  );
  watch([page, limit], () => {
    void fetchPage();
  });

  return {
    items,
    total,
    page,
    limit,
    loading,
    error,
    filters,
    totals,
    totalPages,
    activeFilterCount,
    fetchPage,
    resetFilters,
    setPage,
    setVisibility,
    addManual,
  };
});
