import { ref } from 'vue';
import { api, ApiHttpError } from '@/api/client';

export interface PerWalletStatus {
  walletId: string;
  status: 'syncing' | 'synced' | 'error';
  lastSyncedAt: string | null;
  errorMessage: string | null;
}

export interface SyncStatusResponse {
  status: 'syncing' | 'synced';
  lastSyncedAt: string | null;
  wallets: PerWalletStatus[];
}

// Module-level singleton state. A previous factory-shaped composable gave
// every caller (AppHeader, WalletsTab, …) its own poll loop and its own
// anySyncing. When the WalletsTab unmounted the loop died and the header
// never picked it up — backend sync would finish but the UI loader stayed
// stuck until something forced a fresh refreshOnce(). One shared loop fixes
// both the orphaned-poll problem and the per-instance state drift.
const byWallet = ref<Map<string, PerWalletStatus>>(new Map());
const anySyncing = ref(false);

let pollTimer: ReturnType<typeof setTimeout> | null = null;
let inFlight = false;
// Set by the 401 path: the session is gone, so the loop must not outlive it.
let unauthorized = false;

const ACTIVE_POLL_MS = 1500;
// Idle heartbeat: a sync kicked off outside this tab (module timer, admin rebuild, another tab) has no local
// start() call, so without it the pill only lit up on the next remount.
const IDLE_POLL_MS = 30_000;

// Subscribers fired exactly when a wallet flips out of `syncing` (to
// `synced` or `error`). Used by useWallets to refetch wallet metadata
// (lastSyncedAt, transferCount) without each consumer-component having
// to watch anySyncing on its own — which fails after Vite HMR or any
// remount, since per-component watchers don't see the singleton's
// pre-HMR transition.
type SyncCompletionHandler = (walletId: string, finalStatus: 'synced' | 'error') => void;
const completionHandlers: SyncCompletionHandler[] = [];

export function onSyncCompleted(handler: SyncCompletionHandler): void {
  completionHandlers.push(handler);
}

async function refresh(): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    const r = await api.get<SyncStatusResponse>('/api/sync/status');
    unauthorized = false;
    const next = new Map<string, PerWalletStatus>();
    for (const w of r.wallets) next.set(w.walletId, w);
    const prev = byWallet.value;
    byWallet.value = next;
    anySyncing.value = r.status === 'syncing';
    // Detect per-wallet transitions out of `syncing` and notify subscribers.
    // First-poll case (wallet absent from prev) is intentionally skipped —
    // we only fire when the singleton actually observed the syncing state.
    // A sync shorter than one poll interval (a validator bundle with nothing new, a wallet with no new
    // signatures) is never observed as `syncing`; its advanced lastSyncedAt is the only trace it leaves.
    for (const [walletId, p] of prev) {
      const cur = next.get(walletId);
      if (!cur || cur.status === 'syncing') continue;
      const ended = p.status === 'syncing';
      const finishedUnseen = !ended && cur.lastSyncedAt != null && cur.lastSyncedAt !== p.lastSyncedAt;
      if (!ended && !finishedUnseen) continue;
      for (const handler of completionHandlers) {
        try {
          handler(walletId, cur.status);
        } catch {
          // A bad handler shouldn't break the polling loop.
        }
      }
    }
  } catch (err) {
    if (err instanceof ApiHttpError && err.status === 401) unauthorized = true;
    // Otherwise silent — UI still shows last good state.
  } finally {
    inFlight = false;
  }
}

function isHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden;
}

function scheduleNext(): void {
  if (pollTimer) clearTimeout(pollTimer);
  if (unauthorized) return;
  pollTimer = setTimeout(async () => {
    pollTimer = null;
    // Don't poll a backgrounded tab — the loop resumes on visibilitychange.
    // Keep the loop "alive" by rescheduling so it picks back up when visible.
    if (isHidden()) {
      scheduleNext();
      return;
    }
    await refresh();
    scheduleNext();
  }, anySyncing.value ? ACTIVE_POLL_MS : IDLE_POLL_MS);
}

// When the tab comes back to the foreground, refresh immediately rather than
// waiting out the (skipped-while-hidden) interval.
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && pollTimer) {
      void refresh().then(() => scheduleNext());
    }
  });
}

/** Call once after kicking off a sync: refreshes now and keeps the loop running (fast while syncing, heartbeat when idle). */
async function start(): Promise<void> {
  await refresh();
  // Always reschedule: a pending idle heartbeat (30 s) would otherwise keep its slot although the refresh just saw
  // `syncing`, and a fast sync's end would only be noticed when that heartbeat fires.
  scheduleNext();
}

/** Force a one-shot refresh even when idle (e.g. on mount); also ensures the loop is running. */
async function refreshOnce(): Promise<void> {
  await start();
}

function stop(): void {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function reset(): void {
  stop();
  byWallet.value = new Map();
  anySyncing.value = false;
  inFlight = false;
  unauthorized = false;
}

export function useSyncStatus() {
  return { byWallet, anySyncing, start, refreshOnce, stop, reset };
}
