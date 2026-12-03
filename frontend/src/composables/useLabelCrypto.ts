import { ref, shallowRef, computed } from 'vue';
import {
  importDek, exportDek, decryptLabel, encryptLabel, isEnvelope, generateDek,
  wrapDek, unwrapDek, makeVerifier, checkVerifier, generateRecoveryCode, toB64, fromB64,
} from '@/lib/label-crypto';
import { labelEncryptionApi, type LabelEncryptionState } from '@/api/labelEncryption';

type State = 'off' | 'locked' | 'unlocked';

const keyStorageKey = (userId: string) => `chainbook.labelKey.${userId}`;

// Module-level singleton state (shared across all components, like useWallets).
const state = ref<State>('off');
const dek = shallowRef<CryptoKey | null>(null);
const currentUserId = ref<string | null>(null);
const remote = shallowRef<LabelEncryptionState | null>(null);
// Reactive plaintext cache keyed by ciphertext, filled by primeLabels().
const cache = ref<Map<string, string>>(new Map());

// Module-level subscription (same shape as useSyncStatus.onSyncCompleted): fired
// when the DEK becomes available (unlock / adoptDek). Label-holding singletons
// (useWallets / useContacts) subscribe so they can re-prime their already-loaded
// labels — otherwise a list fetched while locked (dek=null → primeLabels no-op)
// stays "🔒 Encrypted" after the user unlocks, since unlock doesn't re-walk it.
type UnlockedHandler = () => void;
const unlockedHandlers = new Set<UnlockedHandler>();
/** Subscribe to the unlocked event. Returns an unsubscribe fn — callers in a
 *  component scope (e.g. the factory-shaped useContacts) MUST call it on dispose
 *  so handlers don't accumulate across re-mounts. */
export function onLabelsUnlocked(handler: UnlockedHandler): () => void {
  unlockedHandlers.add(handler);
  return () => unlockedHandlers.delete(handler);
}
function fireUnlocked(): void {
  for (const h of unlockedHandlers) {
    try { h(); } catch { /* a handler must never break the unlock flow */ }
  }
}

function shortAddr(addr: string): string {
  return addr.length > 8 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr;
}

// The raw DEK is persisted in localStorage in plaintext — intentional under the
// threat model (the client device is out of scope; only the server must stay
// blind). Reuses label-crypto's base64url helpers so the encoding matches the
// wrapped-key blobs and there's one base64 implementation.
async function persistKey(userId: string, key: CryptoKey): Promise<void> {
  localStorage.setItem(keyStorageKey(userId), toB64(await exportDek(key)));
}
async function loadKey(userId: string): Promise<CryptoKey | null> {
  const stored = localStorage.getItem(keyStorageKey(userId));
  if (!stored) return null;
  return importDek(fromB64(stored));
}

export function useLabelCrypto() {
  async function init(userId: string): Promise<void> {
    currentUserId.value = userId;
    remote.value = await labelEncryptionApi.get();
    if (!remote.value.enabled) { state.value = 'off'; dek.value = null; return; }
    const key = await loadKey(userId);
    if (key) { dek.value = key; state.value = 'unlocked'; }
    else { dek.value = null; state.value = 'locked'; }
  }

  async function unlock(secret: string, which: 'pass' | 'recovery'): Promise<boolean> {
    const r = remote.value;
    if (!r?.enabled || !r.verifier || !r.kdfParams) return false;
    const wrapped = which === 'pass' ? r.wrappedPass! : r.wrappedRecovery!;
    const salt = which === 'pass' ? r.saltPass! : r.saltRecovery!;
    try {
      const key = await unwrapDek(wrapped, secret, salt, r.kdfParams);
      if (!(await checkVerifier(r.verifier, key))) return false;
      dek.value = key;
      await persistKey(currentUserId.value!, key);
      state.value = 'unlocked';
      fireUnlocked(); // re-prime labels loaded while we were locked
      return true;
    } catch {
      return false;
    }
  }

  /** Adopt a DEK we already hold (enable flow generated it): persist + go unlocked. */
  async function adoptDek(userId: string, key: CryptoKey): Promise<void> {
    currentUserId.value = userId;
    dek.value = key;
    await persistKey(userId, key);
    remote.value = await labelEncryptionApi.get();
    state.value = 'unlocked';
    fireUnlocked();
  }

  /** Batch-decrypt ciphertext labels into the reactive cache. Components MUST
   *  call this after loading wallets/contacts — until then displayLabel returns
   *  "🔒 Encrypted" for an un-primed envelope (the sync template can't decrypt). */
  async function primeLabels(values: string[]): Promise<void> {
    if (!dek.value) return;
    const next = new Map(cache.value);
    for (const v of values) {
      if (isEnvelope(v) && !next.has(v)) next.set(v, await decryptLabel(v, dek.value));
    }
    cache.value = next;
  }

  function displayLabel(raw: string, address?: string): string {
    if (state.value === 'off') return raw;
    if (state.value === 'locked') return address ? `🔒 ${shortAddr(address)}` : '🔒 Encrypted';
    if (!isEnvelope(raw)) return raw;
    return cache.value.get(raw) ?? '🔒 Encrypted';
  }

  async function encryptForWrite(plaintext: string): Promise<string> {
    if (state.value === 'off' || !dek.value) return plaintext;
    return encryptLabel(plaintext, dek.value);
  }

  function clear(): void {
    if (currentUserId.value) localStorage.removeItem(keyStorageKey(currentUserId.value));
    dek.value = null; state.value = 'off'; remote.value = null;
    currentUserId.value = null; cache.value = new Map();
  }

  /** The live DEK held in memory, or null when off/locked. The disable +
   *  change-passphrase flows need the actual key to re-wrap / decrypt; this is
   *  the clean public accessor (rather than reaching into the `_dek` test seam). */
  function currentDek(): CryptoKey | null {
    return dek.value;
  }

  /** Decrypt a label with the live DEK. Returns the value untouched when there's
   *  no key (off/locked) — callers in the disable flow always unlock first. */
  async function decryptCurrent(value: string): Promise<string> {
    return dek.value ? decryptLabel(value, dek.value) : value;
  }

  // Test seam.
  async function _setForTest(o: { userId: string; dek: CryptoKey | null; enabled: boolean; persist?: boolean }): Promise<void> {
    currentUserId.value = o.userId;
    dek.value = o.dek;
    remote.value = { enabled: o.enabled };
    state.value = !o.enabled ? 'off' : o.dek ? 'unlocked' : 'locked';
    if (o.persist && o.dek) await persistKey(o.userId, o.dek);
  }

  return {
    state: computed(() => state.value),
    isEnabled: computed(() => remote.value?.enabled ?? false),
    init, unlock, adoptDek, primeLabels, displayLabel, encryptForWrite, clear,
    currentDek, decryptCurrent,
    // re-export crypto helpers the enable/disable UI needs:
    generateDek, wrapDek, makeVerifier, generateRecoveryCode, decryptLabel, encryptLabel, exportDek,
    _setForTest,
    _dek: dek, _remote: remote,
  };
}
