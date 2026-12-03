import { ref } from 'vue';
import { api } from '@/api/client';

// Shared price-enrichment primitive: backfill the missing USD price of a
// (signature, mint) via POST /api/reports/resolve-price (writes
// transfers.price_usd). Used by both the Koinly transaction export and the
// capital-gains detail tables — the missing price is the same underlying
// `transfers` gap, so the same fix applies to both views.

export interface ResolveState { loading: boolean; result?: string; error?: string }
interface ResolveResponse { resolved: number; priceUsd?: string; reason?: 'already_priced' | 'no_price' }
export interface PriceTarget { signature: string; mint: string }
// Outcome of a bulk pull, so callers can show an honest "X of N priced" summary.
// `priced` counts targets that got a USD price (or were already priced);
// `noPrice` counts targets DefiLlama had no datapoint for; `cancelled` is true
// if the run was aborted (manual Cancel or the no_price auto-stop).
export interface PullAllResult { total: number; priced: number; noPrice: number; cancelled: boolean }

export function usePriceBackfill() {
  // Keyed by `${signature}|${mint}`.
  const resolveStates = ref<Record<string, ResolveState>>({});
  const pullingAll = ref(false);
  // Live progress of the current bulk pull so the UI can show "X/N priced"
  // moving in real time (re-probe is debounced + waits for the run to end, so
  // the headline count is frozen mid-run — this drives the inline ticker).
  const pullProgress = ref<{ done: number; total: number; priced: number }>({ done: 0, total: 0, priced: 0 });
  // Surfaces WHY a bulk pull ended (manual cancel vs DefiLlama rate-limit).
  const pullStatus = ref<string | null>(null);
  const pullAbort = ref<AbortController | null>(null);

  function rowKey(signature: string, mint: string): string { return `${signature}|${mint}`; }

  // Resolve one price. `onResolved(key)` fires on success (or already-priced)
  // so the caller can update its own view (decrement a counter, re-probe…).
  // `track` writes per-row state into resolveStates for the row UI. Bulk pulls
  // pass track=false: spreading a Record of thousands of keys on every resolve
  // is O(n²) and froze the whole tab (no Cancel could render). Bulk progress
  // rides the onResolved counter instead, which is O(1) per resolve.
  async function resolveOne(
    signature: string,
    mint: string,
    onResolved?: (key: string) => void,
    track = true,
  ): Promise<ResolveResponse | null> {
    const key = rowKey(signature, mint);
    const set = (s: ResolveState): void => { if (track) resolveStates.value = { ...resolveStates.value, [key]: s }; };
    set({ loading: true });
    try {
      const res = await api.post<ResolveResponse>('/api/reports/resolve-price', { signature, mint });
      if (res.resolved > 0) {
        set({ loading: false, result: `✓ $${res.priceUsd}` });
        onResolved?.(key);
      } else if (res.reason === 'already_priced') {
        set({ loading: false, result: '✓ already priced' });
        onResolved?.(key);
      } else {
        set({ loading: false, error: 'no price available' });
      }
      return res;
    } catch (err) {
      set({ loading: false, error: err instanceof Error ? err.message : 'failed' });
      return null;
    }
  }

  interface BulkResolveResponse { priced: number; noPrice: number; total: number; rateLimited: boolean }

  // Chunked bulk resolve. Each chunk is ONE request to the batch endpoint
  // (POST /api/reports/resolve-prices), which does a single DefiLlama sweep +
  // grouped UPDATEs server-side — vastly fewer HTTP round-trips and DB writes
  // than the old per-(signature,mint) worker pool. We still chunk so the live
  // ticker advances and Cancel works between chunks; a chunk reporting
  // rateLimited stops the run (DefiLlama is throttling). `onResolved` fires
  // once per priced target so callers' live counters stay accurate.
  async function pullAll(targets: PriceTarget[], onResolved?: (key: string) => void): Promise<PullAllResult> {
    if (targets.length === 0) return { total: 0, priced: 0, noPrice: 0, cancelled: false };
    pullStatus.value = null;
    pullingAll.value = true;
    pullProgress.value = { done: 0, total: targets.length, priced: 0 };
    pullAbort.value = new AbortController();
    const { signal } = pullAbort.value;
    const CHUNK = 500;
    let priced = 0;
    let noPrice = 0;
    try {
      for (let i = 0; i < targets.length; i += CHUNK) {
        if (signal.aborted) break;
        const slice = targets.slice(i, i + CHUNK);
        let res: BulkResolveResponse | null = null;
        try {
          res = await api.post<BulkResolveResponse>('/api/reports/resolve-prices', { targets: slice });
        } catch {
          // Network/server error on this chunk — surface as no-price for the
          // slice and keep going (a transient failure shouldn't kill the run).
          res = null;
        }
        const chunkPriced = res?.priced ?? 0;
        const chunkNoPrice = res ? res.noPrice : slice.length;
        priced += chunkPriced;
        noPrice += chunkNoPrice;
        // Fire onResolved per newly-priced target so callers' counters move.
        for (let k = 0; k < chunkPriced && onResolved; k += 1) onResolved(`${i}:${k}`);
        pullProgress.value = { done: Math.min(targets.length, i + slice.length), total: targets.length, priced };
        if (res?.rateLimited && !signal.aborted) {
          pullStatus.value = 'Stopped: DefiLlama is rate-limiting — try again in a few minutes.';
          pullAbort.value?.abort();
          break;
        }
      }
      const cancelled = signal.aborted;
      if (cancelled && !pullStatus.value) pullStatus.value = 'Cancelled.';
      return { total: targets.length, priced, noPrice, cancelled };
    } finally {
      pullingAll.value = false;
      pullAbort.value = null;
    }
  }

  function cancelPullAll(): void { pullAbort.value?.abort(); }

  return { resolveStates, pullingAll, pullProgress, pullStatus, rowKey, resolveOne, pullAll, cancelPullAll };
}
