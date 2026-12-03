import { computed, ref, watch, type WatchStopHandle } from 'vue';
import { useSyncStatus } from '@/composables/useSyncStatus';
import { fetchProgress, type ValidatorProgress } from './api';

export const PROGRESS_POLL_MS = 3000;

export interface ProgressTarget {
  id: string;
  walletIds: string[];
}

/** One line under a validator pair: live progress while its bundle syncs, the processed range otherwise. */
const PHASE_TEXT: Record<string, string> = {
  'mev-backfill': 'MEV claims',
  'first-epoch': 'finding the first epoch',
  'cross-reference': 'cross-referencing wallets',
  withdrawals: 'withdrawals',
  'token-accounts': 'token accounts',
};

export function progressLabel(p: ValidatorProgress, syncing: boolean): string {
  if (syncing) {
    // The step the sync is on; an epoch step names the epoch, the discovery steps before the epoch walk name themselves.
    const epoch = p.phase?.startsWith('epoch:') ? p.phase.slice('epoch:'.length) : null;
    const step = epoch != null ? `epoch ${epoch} / ${p.lastClosed}` : (p.phase && PHASE_TEXT[p.phase]) ?? 'queued';
    if (p.total == null) return `syncing · ${step}`;
    const pct = p.total === 0 ? 100 : Math.min(100, Math.round((p.terminal / p.total) * 100));
    return `syncing · ${step} · ${pct} %`;
  }
  if (p.terminal === 0) return 'no epochs yet';
  const partial = p.partial ? `, ${p.partial} partial` : '';
  const pending = p.pending ? `, ${p.pending} pending` : '';
  return `epochs ${p.lowestTerminal}–${p.highestTerminal}${partial}${pending}`;
}

/**
 * Fetches each validator's progress once, then every PROGRESS_POLL_MS while one of its wallets is `syncing`,
 * and once more when the sync ends so the idle line shows the final counts. Component-scoped: call stop() on unmount.
 */
export function useValidatorProgress(targets: () => ProgressTarget[]) {
  const { byWallet } = useSyncStatus();
  const progressById = ref(new Map<string, ValidatorProgress>());
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unwatch: WatchStopHandle | null = null;
  // A poll that is mid-fetch when stop() runs must not re-arm itself afterwards.
  let active = false;

  const isSyncing = (t: ProgressTarget): boolean => t.walletIds.some((id) => byWallet.value.get(id)?.status === 'syncing');
  const anySyncing = computed(() => targets().some(isSyncing));

  async function refresh(): Promise<void> {
    const next = new Map(progressById.value);
    for (const t of targets()) {
      try { next.set(t.id, await fetchProgress(t.id)); } catch { /* keep the last known line */ }
    }
    progressById.value = next;
  }

  function clearTimer(): void {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function schedule(): void {
    clearTimer();
    timer = setTimeout(async () => {
      timer = null;
      await refresh();
      if (active && anySyncing.value) schedule();
    }, PROGRESS_POLL_MS);
  }

  function start(): void {
    active = true;
    // Immediate: one fetch now. On every flip: a fetch (fresh counts the moment a sync starts or ends) and, while
    // syncing, the poll chain.
    unwatch = watch(anySyncing, (now) => {
      void refresh();
      if (now) schedule();
      else clearTimer();
    }, { immediate: true });
  }

  function stop(): void {
    active = false;
    clearTimer();
    unwatch?.();
    unwatch = null;
  }

  function labelFor(validatorId: string): string {
    const p = progressById.value.get(validatorId);
    if (!p) return '…';
    const t = targets().find((x) => x.id === validatorId);
    return progressLabel(p, t ? isSyncing(t) : false);
  }

  return { start, stop, labelFor, progressById };
}
