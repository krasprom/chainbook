import { ref } from 'vue';
import { api } from '@/api/client';
import { useSyncStatus, onSyncCompleted } from './useSyncStatus';
import { useLabelCrypto, onLabelsUnlocked } from './useLabelCrypto';
import type { Wallet, WalletDrift } from '@/types/api';

// Module-level singleton — wallets are shared state across the app.
// A previous factory-shaped composable handed every caller its own ref,
// which made AppLayout's onboarding gate disagree with what the
// OnboardingWizard had just inserted (wizard's local list had the new
// wallet, AppLayout's was still empty) and the wizard could remount
// with empty fields between the unawaited fetch and the route change.
const wallets = ref<Wallet[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);

async function fetchAll(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    wallets.value = await api.get<Wallet[]>('/api/wallets');
    // Decrypt any ciphertext labels into the shared cache so displayLabel()
    // renders synchronously everywhere downstream. No-op when encryption is off.
    await useLabelCrypto().primeLabels(wallets.value.map((w) => w.label));
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Failed to load wallets';
  } finally {
    loading.value = false;
  }
}

// Singleton-level subscription: any time a wallet finishes syncing (or
// errors out), refetch the wallet list so freshly-written lastSyncedAt /
// transferCount values land in the UI without depending on a particular
// view being mounted. Survives HMR / page navigation in a way that a
// component-scoped `watch(anySyncing, ...)` cannot.
onSyncCompleted(() => {
  void fetchAll();
});

// When labels are unlocked (e.g. user logs in on a fresh device, then Unlocks),
// the already-loaded wallet list was primed while the DEK was null (a no-op), so
// it shows "🔒 Encrypted". Re-prime now that the key is available.
onLabelsUnlocked(() => {
  void useLabelCrypto().primeLabels(wallets.value.map((w) => w.label));
});

async function create(address: string, label: string, color: string, internal = true): Promise<Wallet> {
  // Encrypt the label before it leaves the client when encryption is on;
  // returns the plaintext unchanged when off (zero behavior change).
  const labelToSend = await useLabelCrypto().encryptForWrite(label);
  const wallet = await api.post<Wallet>('/api/wallets', { address, label: labelToSend, color, internal });
  await useLabelCrypto().primeLabels([wallet.label]);
  wallets.value = [wallet, ...wallets.value];
  // Backend enqueues a sync immediately on wallet creation. Kick the
  // polling loop so the header pill flips to SYNCING right away rather
  // than waiting for some other view to mount and notice.
  void useSyncStatus().start();
  return wallet;
}

async function createValidator(address: string, label: string, color: string): Promise<Wallet[]> {
  const labelToSend = await useLabelCrypto().encryptForWrite(label);
  const res = await api.post<{ wallets: Wallet[] }>('/api/wallets', { address, label: labelToSend, color, asValidator: true });
  await useLabelCrypto().primeLabels(res.wallets.map((w) => w.label));
  wallets.value = [...res.wallets, ...wallets.value];
  void useSyncStatus().start();
  return res.wallets;
}

async function syncOne(id: string): Promise<void> {
  await api.post(`/api/wallets/${id}/sync`);
  // Make sure the shared polling loop is alive — kicking sync also makes
  // the header pill go live, regardless of which view triggered it.
  void useSyncStatus().start();
}

async function resyncOne(id: string): Promise<{ deletedTransfers: number }> {
  const result = await api.post<{ deletedTransfers: number }>(`/api/wallets/${id}/resync`);
  void useSyncStatus().start();
  return result;
}

/** Force-collect-all: wipes transfers + re-syncs with a much higher page
 *  cap than the routine SYNC_MAX_PAGES (5k pages = 500k tx). Slow but
 *  digs past the routine ceiling — used when the regular Rebuild leaves
 *  ledger drift because the wallet's history is too deep. */
async function fullResyncOne(id: string): Promise<{ deletedTransfers: number }> {
  const result = await api.post<{ deletedTransfers: number }>(`/api/wallets/${id}/full-resync`);
  void useSyncStatus().start();
  return result;
}

interface BackfillResult { scanned: number; updated: number; rateLimited?: boolean }
interface BackfillStatus {
  status: 'idle' | 'running' | 'done' | 'error';
  result?: BackfillResult;
  error?: string;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Backfill `priceUsd` for transfers that landed with NULL. Non-destructive —
 *  only fills empty cells, never overwrites a price that already exists.
 *  Useful after a DefiLlama indexing hiccup or for legacy rows that
 *  predate the price_history shared cache.
 *
 *  The server runs this as a background job (the full sweep can take minutes),
 *  so we kick it off (202) and poll the status endpoint until it settles. */
async function backfillPricesOne(id: string): Promise<BackfillResult> {
  await api.post(`/api/wallets/${id}/backfill-prices`);
  // Poll until the job finishes. Cap the wait so a stuck job can't hang the UI
  // forever; the sweep itself is bounded server-side (429 abort), so this is a
  // generous ceiling, not the expected duration.
  const MAX_POLLS = 240; // ~6 min at 1.5s
  for (let i = 0; i < MAX_POLLS; i++) {
    await sleep(1500);
    const s = await api.get<BackfillStatus>(`/api/wallets/${id}/backfill-prices/status`);
    if (s.status === 'done') return s.result ?? { scanned: 0, updated: 0 };
    if (s.status === 'error') throw new Error(s.error ?? 'Backfill failed');
    if (s.status === 'idle') return { scanned: 0, updated: 0 };
  }
  throw new Error('Backfill timed out');
}

async function update(id: string, patch: { label?: string; color?: string; internal?: boolean }): Promise<Wallet> {
  // Encrypt a label rename before it leaves the client (no-op when off).
  const body = patch.label !== undefined
    ? { ...patch, label: await useLabelCrypto().encryptForWrite(patch.label) }
    : patch;
  const wallet = await api.put<Wallet>(`/api/wallets/${id}`, body);
  await useLabelCrypto().primeLabels([wallet.label]);
  const idx = wallets.value.findIndex((w) => w.id === id);
  if (idx >= 0) wallets.value[idx] = wallet;
  return wallet;
}

async function remove(id: string): Promise<void> {
  await api.delete(`/api/wallets/${id}`);
  // The backend deletes a validator as a whole, so its sibling wallet goes too.
  const validatorId = wallets.value.find((w) => w.id === id)?.validatorId ?? null;
  wallets.value = wallets.value.filter((w) => w.id !== id && (validatorId === null || w.validatorId !== validatorId));
}

async function fetchDrift(): Promise<WalletDrift[]> {
  return api.get<WalletDrift[]>('/api/wallets/drift');
}

function reset(): void {
  wallets.value = [];
  loading.value = false;
  error.value = null;
}

export function useWallets() {
  return {
    wallets,
    loading,
    error,
    fetchAll,
    create,
    createValidator,
    update,
    remove,
    syncOne,
    resyncOne,
    fullResyncOne,
    backfillPricesOne,
    fetchDrift,
    reset,
  };
}
