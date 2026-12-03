<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import { ApiHttpError } from '@/api/client';
import { useWallets } from '@/composables/useWallets';
import { useSyncStatus } from '@/composables/useSyncStatus';
import { useLabelCrypto } from '@/composables/useLabelCrypto';
import WalletAddress from '@/components/common/WalletAddress.vue';
import ColorPickerButton from '@/components/common/ColorPickerButton.vue';
import TabBlock from '@/components/common/TabBlock.vue';
import { getErrorMessage, getWalletImportErrorMessage } from '@/lib/errors';
import { colorFor } from '@/lib/wallet-colors';
import { walletRole, walletRoleChip } from '@/lib/wallet-roles';
import type { WalletDrift } from '@/types/api';

const { wallets, loading, error, fetchAll, create, createValidator, update, remove, syncOne, resyncOne, fullResyncOne, backfillPricesOne, fetchDrift } = useWallets();
const { byWallet, anySyncing, start: startPolling, refreshOnce } = useSyncStatus();
const lc = useLabelCrypto();

const ValidatorConfirmDialog = defineAsyncComponent(() => import('@/modules/validators/ValidatorConfirmDialog.vue'));
const ValidatorEpochsNote = defineAsyncComponent(() => import('@/modules/validators/ValidatorEpochsNote.vue'));

const pendingValidator = ref<{ vote: string; identity: string } | null>(null);
const addingValidator = ref(false);
const validatorWallets = computed(() => wallets.value.filter((w) => w.validatorId));

const driftByWallet = ref<Map<string, WalletDrift>>(new Map());

async function refreshDrift(): Promise<void> {
  try {
    const list = await fetchDrift();
    driftByWallet.value = new Map(list.map((d) => [d.walletId, d]));
  } catch { /* silent — drift signal is advisory */ }
}

function driftFor(walletId: string): WalletDrift | undefined {
  return driftByWallet.value.get(walletId);
}

function fmtSol(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1) return n.toFixed(2);
  if (abs >= 0.01) return n.toFixed(3);
  return n.toFixed(4);
}

function statusFor(walletId: string): 'idle' | 'syncing' | 'synced' | 'error' {
  return byWallet.value.get(walletId)?.status ?? 'idle';
}

function statusLabel(walletId: string): string {
  const s = byWallet.value.get(walletId);
  if (!s) return '';
  if (s.status === 'syncing') return 'Syncing…';
  if (s.status === 'error') return s.errorMessage ?? 'Sync failed';
  return '';
}

const startedSyncFor = ref<Set<string>>(new Set());

async function syncWalletWithStatus(id: string): Promise<void> {
  startedSyncFor.value.add(id);
  await syncOne(id);
  await startPolling();
}

// Sync-all: hits every wallet's `/sync` endpoint sequentially. Backend's
// per-user p-queue (concurrency=1) serialises them anyway, so firing them
// in parallel doesn't speed anything up — sequential keeps the UI's
// "starting sync N/9" badge accurate. Used right after a settings-only
// backup restore when every wallet shows "never synced" and the user
// would otherwise click Sync 9 times.
const syncingAll = ref(false);
async function syncAll(): Promise<void> {
  if (syncingAll.value) return;
  syncingAll.value = true;
  try {
    for (const w of wallets.value) {
      startedSyncFor.value.add(w.id);
      // Don't `await` startPolling between calls — one polling cycle
      // covers all wallet states. Trigger it once at the end.
      await syncOne(w.id).catch(() => { /* per-wallet failure surfaces in the row's status */ });
    }
    await startPolling();
  } finally {
    syncingAll.value = false;
  }
}

// Wallet-list refetch on sync completion is handled at the singleton
// level in useWallets (subscribes to useSyncStatus.onSyncCompleted), so
// the UI updates even after HMR/page navigation. We still refresh drift
// here because that signal is WalletsTab-specific — freshly-synced data
// may have closed an existing gap or opened a new one.
watch(anySyncing, async (now, prev) => {
  if (prev === true && now === false && startedSyncFor.value.size > 0) {
    startedSyncFor.value.clear();
    await refreshDrift();
  }
});

const newAddress = ref('');
const newLabel = ref('');
const newColor = ref<string>('slate');

const editing = ref<string | null>(null);
const editLabel = ref('');
const editColor = ref<string>('slate');

const formError = ref('');

onMounted(async () => {
  await fetchAll();
  await refreshOnce();
  // Drift fetch is best-effort and depends on Helius RPC — don't gate
  // the page render on it.
  void refreshDrift();
});

const queueDepth = computed(() => {
  let n = 0;
  for (const s of byWallet.value.values()) if (s.status === 'syncing') n++;
  return n;
});

async function add(): Promise<void> {
  formError.value = '';
  try {
    await create(newAddress.value.trim(), newLabel.value.trim(), newColor.value);
    newAddress.value = '';
    newLabel.value = '';
    newColor.value = 'slate';
  } catch (err) {
    if (err instanceof ApiHttpError && err.status === 422 && err.body?.error === 'wallet_is_validator') {
      pendingValidator.value = (err.body as unknown as { validator: { vote: string; identity: string } }).validator;
      return;
    }
    formError.value =
      getWalletImportErrorMessage(err) ??
      getErrorMessage(err, 'Failed to add wallet');
  }
}

async function confirmValidator(): Promise<void> {
  addingValidator.value = true;
  try {
    await createValidator(newAddress.value.trim(), newLabel.value.trim(), newColor.value);
    pendingValidator.value = null;
    newAddress.value = '';
    newLabel.value = '';
    newColor.value = 'slate';
  } catch (err) {
    pendingValidator.value = null;
    formError.value = getWalletImportErrorMessage(err) ?? getErrorMessage(err, 'Failed to add validator');
  } finally {
    addingValidator.value = false;
  }
}

function startEdit(id: string, label: string, color: string): void {
  editing.value = id;
  editLabel.value = label;
  editColor.value = color;
}

async function saveEdit(id: string): Promise<void> {
  await update(id, { label: editLabel.value.trim(), color: editColor.value });
  editing.value = null;
}

// Internal flag marks a company/owner-owned wallet (defaults true). Used by
// a later phase for tax self-transfer detection.
async function toggleInternal(id: string, value: boolean): Promise<void> {
  await update(id, { internal: value });
}

async function confirmDelete(id: string, label: string): Promise<void> {
  closeMenu();
  // A validator is one unit on the backend: deleting either wallet drops both.
  const msg = walletRole(wallets.value.find((w) => w.id === id)?.kind)
    ? `Delete validator "${label}"? This removes both its vote and identity wallets, all booked epochs and their transfers.`
    : `Delete wallet "${label}"? This removes its transfers too.`;
  if (!window.confirm(msg)) return;
  await remove(id);
}

// Rebuild from chain is irreversible — it wipes manual notes and category
// assignments that the user may have accumulated over months. A native
// confirm() gets click-throughed on autopilot, so we surface a real modal
// with a required acknowledgement checkbox before the destructive action.
type RebuildMode = 'rebuild' | 'force-collect';
const rebuildTarget = ref<{ id: string; label: string } | null>(null);
const rebuildMode = ref<RebuildMode>('rebuild');
const rebuildAcknowledged = ref(false);
const rebuildSubmitting = ref(false);

function openRebuild(id: string, label: string): void {
  closeMenu();
  closeDrift();
  rebuildTarget.value = { id, label };
  rebuildMode.value = 'rebuild';
  rebuildAcknowledged.value = false;
}

function openForceCollect(id: string, label: string): void {
  closeMenu();
  closeDrift();
  rebuildTarget.value = { id, label };
  rebuildMode.value = 'force-collect';
  rebuildAcknowledged.value = false;
}

function closeRebuild(): void {
  if (rebuildSubmitting.value) return;
  rebuildTarget.value = null;
  rebuildAcknowledged.value = false;
}

async function performRebuild(): Promise<void> {
  const target = rebuildTarget.value;
  if (!target || !rebuildAcknowledged.value) return;
  rebuildSubmitting.value = true;
  try {
    startedSyncFor.value.add(target.id);
    if (rebuildMode.value === 'force-collect') {
      await fullResyncOne(target.id);
    } else {
      await resyncOne(target.id);
    }
    await startPolling();
    await fetchAll();
    rebuildTarget.value = null;
    rebuildAcknowledged.value = false;
  } finally {
    rebuildSubmitting.value = false;
  }
}

// Per-wallet price backfill — re-fetches DefiLlama for rows that landed
// with priceUsd=NULL. Non-destructive, no modal needed. Inline status:
// per-wallet pending flag + result toast that auto-hides after 6s.
const backfillingFor = ref<string | null>(null);
const backfillToast = ref<{ label: string; scanned: number; updated: number; rateLimited?: boolean } | null>(null);
let backfillToastTimer: ReturnType<typeof setTimeout> | null = null;

async function backfillPrices(id: string, label: string): Promise<void> {
  if (backfillingFor.value) return;
  backfillingFor.value = id;
  try {
    const result = await backfillPricesOne(id);
    backfillToast.value = { label, ...result };
    if (backfillToastTimer) clearTimeout(backfillToastTimer);
    backfillToastTimer = setTimeout(() => {
      backfillToast.value = null;
    }, 6000);
  } catch (err) {
    backfillToast.value = {
      label,
      scanned: -1,
      updated: -1,
    };
    console.error('Backfill failed:', err);
  } finally {
    backfillingFor.value = null;
  }
}

// Per-wallet overflow menu — only one open at a time. Stored as
// walletId or null. Click-outside closes it. Drift popover follows
// the same single-open-at-a-time convention so they don't overlap.
const openMenuFor = ref<string | null>(null);
const openDriftFor = ref<string | null>(null);
// The menu is Teleported to <body> with position:fixed so it can never be
// clipped by a scroll/overflow container or out-stacked by sibling rows. We
// anchor it to the kebab button's viewport rect; flip upward when it would
// overflow the bottom edge. Width is fixed (see .menu CSS) so we right-align.
const MENU_WIDTH = 240;
const menuPos = ref<{ top: number; left: number } | null>(null);
function toggleMenu(id: string, e: MouseEvent): void {
  openDriftFor.value = null;
  if (openMenuFor.value === id) { openMenuFor.value = null; return; }
  const btn = (e.currentTarget as HTMLElement).getBoundingClientRect();
  // Right-align the menu to the button; estimate height to decide flip.
  const EST_H = 200;
  const left = Math.max(8, btn.right - MENU_WIDTH);
  const below = btn.bottom + 6;
  const flipUp = below + EST_H > window.innerHeight && btn.top - EST_H > 0;
  menuPos.value = { top: flipUp ? btn.top - 6 - EST_H : below, left };
  openMenuFor.value = id;
}
function toggleDrift(id: string): void {
  openMenuFor.value = null;
  openDriftFor.value = openDriftFor.value === id ? null : id;
}
function closeMenu(): void {
  openMenuFor.value = null;
}
function closeDrift(): void {
  openDriftFor.value = null;
}
function onDocClick(e: MouseEvent): void {
  const target = e.target as HTMLElement | null;
  if (!target) return;
  // Clicks inside a popover root (or the Teleported menu itself) leave its own
  // state alone — the menu lives in <body>, so guard on its class too.
  if (target.closest('.menu-root')) return;
  if (target.closest('.wallet-menu')) return;
  if (target.closest('.drift-root')) return;
  closeMenu();
  closeDrift();
}
// The menu is position:fixed at fixed coords, so a scroll/resize would leave it
// floating away from its button — close it instead of trying to re-track.
function onViewportChange(): void {
  if (openMenuFor.value) closeMenu();
}
onMounted(() => {
  document.addEventListener('click', onDocClick);
  window.addEventListener('scroll', onViewportChange, true);
  window.addEventListener('resize', onViewportChange);
});
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocClick);
  window.removeEventListener('scroll', onViewportChange, true);
  window.removeEventListener('resize', onViewportChange);
});

</script>

<template>
  <section class="tab">
    <header class="page-head">
      <h2>Wallets</h2>
      <p class="hint">Solana addresses Chainbook tracks for this account. Each one syncs its own transfer history.</p>
    </header>

    <TabBlock
      title="Add wallet"
      description="Paste an address, give it a label and a colour to recognise it across the app."
    >
      <form class="add" @submit.prevent="add">
        <input v-model="newAddress" placeholder="Wallet address" required />
        <input v-model="newLabel" placeholder="Label (required)" required maxlength="40" />
        <ColorPickerButton v-model="newColor" />
        <button type="submit" class="primary">+ Add wallet</button>
      </form>
      <p class="col-legend">
        <span><strong>Label</strong> — your own name for the wallet; shown wherever this address appears across the app.</span>
      </p>
      <p v-if="formError" class="error">{{ formError }}</p>
      <ValidatorConfirmDialog
        v-if="pendingValidator"
        :vote="pendingValidator.vote"
        :identity="pendingValidator.identity"
        :busy="addingValidator"
        @confirm="confirmValidator"
        @cancel="pendingValidator = null"
      />
    </TabBlock>

    <TabBlock
      title="Tracked wallets"
      :description="`${wallets.length} ${wallets.length === 1 ? 'wallet' : 'wallets'}.`"
    >
      <template v-if="wallets.length > 0" #actions>
        <button
          type="button"
          class="secondary"
          :disabled="syncingAll || anySyncing || loading"
          @click="syncAll"
          :title="`Queue a sync for every wallet (${wallets.length}). Useful right after restoring a settings backup.`"
        >{{ syncingAll || anySyncing ? '↻ Syncing all…' : `↻ Sync all (${wallets.length})` }}</button>
      </template>
      <div v-if="queueDepth > 0" class="banner">
        <span class="spinner" aria-hidden="true"></span>
        Syncing {{ queueDepth }} wallet{{ queueDepth === 1 ? '' : 's' }}…
      </div>
      <p v-if="loading" class="hint">Loading…</p>
      <p v-else-if="error" class="error">{{ error }}</p>
      <p v-else-if="wallets.length === 0" class="hint">No wallets yet.</p>

      <div v-if="!loading && !error && wallets.length > 0" class="wlist">
        <p class="col-legend">
          <span><strong>Internal</strong> — a wallet you own (company or personal). Transfers between internal wallets count as moving your own funds, not taxable sales, in tax reports.</span>
        </p>
        <table class="wtable">
          <thead>
            <tr>
              <th class="th-wallet">Wallet</th>
              <th class="th-addr">Address</th>
              <th class="th-internal">Internal</th>
              <th class="th-status">Synced</th>
              <th class="th-drift">Drift</th>
              <th class="th-actions"><span class="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="w in wallets" :key="w.id">
              <td class="cell-wallet">
                <div>
                  <template v-if="editing === w.id">
                    <input class="edit-input" v-model="editLabel" maxlength="40" @keyup.enter="saveEdit(w.id)" />
                    <ColorPickerButton v-model="editColor" size="sm" />
                    <button class="ghost mini" @click="saveEdit(w.id)">Save</button>
                    <button class="ghost mini" @click="editing = null">Cancel</button>
                  </template>
                  <template v-else>
                    <span class="dot" :style="{ '--swatch': colorFor(w.color).fg }"></span>
                    <strong>{{ lc.displayLabel(w.label, w.address) }}</strong>
                    <span v-if="walletRoleChip(w.kind)" class="role-chip" :title="walletRole(w.kind) === 'vote' ? 'Validator vote account' : 'Validator identity account'">{{ walletRoleChip(w.kind) }}</span>
                    <button class="ghost mini" @click="startEdit(w.id, lc.displayLabel(w.label, w.address), w.color)">edit</button>
                  </template>
                </div>
              </td>
              <td class="cell-addr"><div><WalletAddress :address="w.address" /></div></td>
              <td class="cell-internal">
                <div>
                  <label class="check" title="Mark this as a company/owner-owned wallet. Used for self-transfer detection in tax reports.">
                    <input
                      :checked="w.internal"
                      type="checkbox"
                      @change="(e) => toggleInternal(w.id, (e.target as HTMLInputElement).checked)"
                    />
                  </label>
                </div>
              </td>
              <td class="cell-status">
                <div>
                  <span class="meta" :class="{ syncing: statusFor(w.id) === 'syncing', err: statusFor(w.id) === 'error' }">
                    <span v-if="statusFor(w.id) === 'syncing'" class="spinner" aria-hidden="true"></span>
                    <span v-if="statusFor(w.id) === 'syncing'">{{ statusLabel(w.id) }}</span>
                    <span v-else-if="statusFor(w.id) === 'error'" :title="statusLabel(w.id)">⚠ Sync failed</span>
                    <template v-else>
                      <span class="sync-date">{{
                        w.lastSyncedAt
                          ? w.lastSyncedAt.slice(0, 16).replace('T', ' ')
                          : 'never'
                      }}</span>
                      <span
                        v-if="w.earliestTransferTime"
                        class="coverage"
                        :title="`${w.transferCount?.toLocaleString('en-US') ?? '?'} transfers since ${w.earliestTransferTime.slice(0, 10)}. Earliest = oldest transfer Chainbook has for this wallet. If you expect deeper history, Force collect all in the menu.`"
                      >· data from {{ w.earliestTransferTime.slice(0, 10) }}</span>
                    </template>
                  </span>
                </div>
              </td>
              <td class="cell-drift">
                <div>
                  <div v-if="driftFor(w.id)?.hasDrift && statusFor(w.id) !== 'syncing'" class="drift-root">
                    <button
                      class="drift"
                      type="button"
                      :aria-expanded="openDriftFor === w.id"
                      aria-haspopup="dialog"
                      :title="`Reconstructed SOL balance differs from on-chain by ${fmtSol(Math.abs(driftFor(w.id)!.driftSol))} SOL. Click for details.`"
                      @click="toggleDrift(w.id)"
                    >⚠ {{ fmtSol(Math.abs(driftFor(w.id)!.driftSol)) }} SOL</button>
                    <transition name="fade">
                      <div v-if="openDriftFor === w.id" class="drift-pop" role="dialog">
                        <p class="drift-pop-line">
                          <span class="lbl">Our records</span>
                          <span class="val mono">{{ fmtSol(driftFor(w.id)!.reconstructedSol) }} SOL</span>
                        </p>
                        <p class="drift-pop-line">
                          <span class="lbl">On-chain</span>
                          <span class="val mono">{{ fmtSol(driftFor(w.id)!.onchainSol) }} SOL</span>
                        </p>
                        <div class="divider"></div>
                        <p class="drift-pop-line drift-pop-delta">
                          <span class="lbl">Difference</span>
                          <span class="val mono">{{ fmtSol(Math.abs(driftFor(w.id)!.driftSol)) }} SOL</span>
                        </p>
                        <p class="drift-pop-hint">
                          Some transfers are missing. Rebuild re-imports everything from chain —
                          <strong>but deletes notes and category assignments on this wallet's transfers</strong>.
                        </p>
                        <button
                          class="drift-pop-action"
                          type="button"
                          @click="openRebuild(w.id, lc.displayLabel(w.label, w.address))"
                        >⟳ Rebuild from chain…</button>
                      </div>
                    </transition>
                  </div>
                  <span v-else class="drift-ok">—</span>
                </div>
              </td>
              <td class="cell-actions">
                <div class="actions">
                  <button
                    class="ghost"
                    :disabled="statusFor(w.id) === 'syncing'"
                    @click="syncWalletWithStatus(w.id)"
                  >{{ statusFor(w.id) === 'syncing' ? 'Syncing…' : '↻ Sync' }}</button>
                  <button
                    class="ghost"
                    :disabled="backfillingFor === w.id || statusFor(w.id) === 'syncing'"
                    :title="'Refetch USD prices for transfers that landed without one (DefiLlama indexing lag, low-liquidity LSTs). Non-destructive.'"
                    @click="backfillPrices(w.id, lc.displayLabel(w.label, w.address))"
                  >{{ backfillingFor === w.id ? 'Backfilling…' : '$ Backfill' }}</button>
                  <div class="menu-root">
                    <button
                      class="ghost kebab"
                      type="button"
                      :disabled="statusFor(w.id) === 'syncing'"
                      :aria-expanded="openMenuFor === w.id"
                      aria-haspopup="menu"
                      title="More actions"
                      @click="toggleMenu(w.id, $event)"
                    >⋮</button>
                    <!-- Menu is Teleported to body (position:fixed) so a scroll
                         container or sibling row can't clip / out-stack it. -->
                    <Teleport to="body">
                      <transition name="fade">
                        <div
                          v-if="openMenuFor === w.id && menuPos"
                          class="wallet-menu"
                          role="menu"
                          :style="{ top: `${menuPos.top}px`, left: `${menuPos.left}px` }"
                        >
                          <button
                            class="item rebuild-item"
                            type="button"
                            role="menuitem"
                            @click="openRebuild(w.id, lc.displayLabel(w.label, w.address))"
                          >
                            ⟳ Rebuild from chain…
                            <span class="item-hint">Wipe and re-import. Deletes notes &amp; categories.</span>
                          </button>
                          <button
                            class="item rebuild-item"
                            type="button"
                            role="menuitem"
                            @click="openForceCollect(w.id, lc.displayLabel(w.label, w.address))"
                          >
                            ⟳ Force collect all…
                            <span class="item-hint">Like Rebuild but with deep history (up to ~500k transfers). Takes minutes to tens of minutes per wallet.</span>
                          </button>
                          <div class="divider"></div>
                          <button
                            class="item danger-item"
                            type="button"
                            role="menuitem"
                            @click="confirmDelete(w.id, lc.displayLabel(w.label, w.address))"
                          >Delete wallet</button>
                        </div>
                      </transition>
                    </Teleport>
                  </div>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
        <ValidatorEpochsNote v-if="validatorWallets.length > 0" :wallets="validatorWallets" />
      </div>
    </TabBlock>
  </section>

  <Teleport to="body">
    <transition name="fade">
      <div v-if="backfillToast" class="backfill-toast" role="status">
        <template v-if="backfillToast.scanned < 0">
          <strong>Backfill failed</strong> for "{{ backfillToast.label }}". See console.
        </template>
        <template v-else-if="backfillToast.scanned === 0">
          <strong>"{{ backfillToast.label }}"</strong> — no rows need backfilling.
        </template>
        <template v-else>
          <strong>"{{ backfillToast.label }}"</strong> — updated {{ backfillToast.updated }} / {{ backfillToast.scanned }} rows.
          <span v-if="backfillToast.rateLimited"> Stopped early — DefiLlama rate-limited; retry in a few minutes for the rest.</span>
        </template>
      </div>
    </transition>
    <transition name="fade">
      <div
        v-if="rebuildTarget"
        class="rebuild-overlay"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rebuild-title"
        @click.self="closeRebuild"
      >
        <section class="rebuild-card">
          <header class="rebuild-head">
            <h3 id="rebuild-title">{{ rebuildMode === 'force-collect' ? 'Force collect all' : 'Rebuild' }} "{{ rebuildTarget.label }}" from chain?</h3>
          </header>
          <p class="rebuild-body">
            <template v-if="rebuildMode === 'force-collect'">
              Force collect all wipes every synced transfer for this wallet and
              re-imports the full history — up to ~500k transfers. For an
              active whale wallet this can take 10-30 minutes. Use it when a
              normal Rebuild leaves drift because the wallet's history is
              deeper than our routine page cap.
            </template>
            <template v-else>
              This wipes every synced transfer for this wallet and re-imports
              them from on-chain history. Use it to recover when our records
              have drifted from the chain.
            </template>
          </p>
          <p class="rebuild-warn">
            ⚠ Manual notes, category assignments and visibility tweaks on this
            wallet's transfers will be deleted. Notes on other wallets stay put.
          </p>
          <label class="rebuild-ack">
            <input
              v-model="rebuildAcknowledged"
              type="checkbox"
              :disabled="rebuildSubmitting"
            />
            <span>I understand my notes and category assignments on this wallet will be deleted.</span>
          </label>
          <div class="rebuild-actions">
            <button
              type="button"
              class="ghost"
              :disabled="rebuildSubmitting"
              @click="closeRebuild"
            >Cancel</button>
            <button
              type="button"
              class="rebuild-confirm"
              :disabled="!rebuildAcknowledged || rebuildSubmitting"
              @click="performRebuild"
            >{{
              rebuildSubmitting
                ? (rebuildMode === 'force-collect' ? 'Collecting…' : 'Rebuilding…')
                : (rebuildMode === 'force-collect' ? 'Force collect all' : 'Rebuild from chain')
            }}</button>
          </div>
        </section>
      </div>
    </transition>
  </Teleport>
</template>

<style scoped>
.tab {
  display: grid;
  gap: 18px;
}
.page-head h2 {
  margin: 0;
  font-size: 16px;
}
.page-head .hint {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--color-fg-muted);
}

.add {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.add > input {
  padding: 7px 10px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-bg);
  color: var(--color-fg);
  font-size: 12px;
  flex: 1 1 180px;
  min-width: 0;
}
.add > input:first-child {
  flex: 2 1 280px;
}
.add .primary {
  padding: 7px 12px;
  border: 1px solid var(--color-button-bg);
  background: var(--color-button-bg);
  color: var(--color-button-fg);
  border-radius: 5px;
  font-size: 12px;
}

/* Short legend explaining the two non-obvious columns. */
.col-legend {
  display: grid;
  gap: 3px;
  margin: 0 0 10px;
  font-size: 11px;
  line-height: 1.45;
  color: var(--color-fg-muted);
}
.col-legend strong { color: var(--color-fg); font-weight: 600; }

.sr-only {
  position: absolute;
  /* Pin to 0,0 — the static position would sit at the table's off-screen
     actions column and count toward the page's scrollable overflow. */
  left: 0; top: 0;
  width: 1px; height: 1px;
  padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0 0 0 0);
  white-space: nowrap; border: 0;
}

/* Tracked-wallets table — fixed, aligned columns; actions hug the right. */
.wtable {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.wtable th {
  text-align: left;
  font-weight: 500;
  font-size: 11px;
  color: var(--color-fg-muted);
  padding: 6px 10px;
  border-bottom: 1px solid var(--color-border);
  white-space: nowrap;
}
.wtable td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--color-border);
  vertical-align: middle;
}
.wtable tbody tr:hover { background: var(--color-bg-elev); }
/* Never put display:flex/grid directly on <td> — wrap content in a <div>. */
.cell-wallet > div {
  display: flex;
  align-items: center;
  gap: 8px;
}
.cell-wallet strong { font-size: 13px; }
.role-chip { font-size: 10px; letter-spacing: 0.04em; padding: 0 5px; border: 1px solid var(--color-border); border-radius: 4px; color: var(--color-fg-muted); }
.cell-wallet .edit-input {
  padding: 4px 8px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: var(--color-bg);
  color: var(--color-fg);
  font-size: 12px;
}
.th-internal, .cell-internal { text-align: center; }
.cell-internal > div { display: inline-flex; }
.check { display: inline-flex; align-items: center; cursor: pointer; }
.check input { padding: 0; border: initial; background: initial; cursor: pointer; }
.cell-status > div {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
/* Fixed-width drift column so the "⚠ N SOL" chip lives in its own slot. */
.th-drift, .cell-drift { width: 116px; }
.cell-drift > div { display: flex; align-items: center; }
.drift-ok { color: var(--color-fg-faint); }
.cell-actions { width: 1%; white-space: nowrap; text-align: right; }
.cell-actions > .actions {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}
.dot {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--swatch);
  flex-shrink: 0;
}
.meta {
  font-size: 11px;
  color: var(--color-fg-muted);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.meta.syncing { color: var(--color-accent); }
.meta.err { color: var(--color-danger); }
.sync-date { white-space: nowrap; }
.coverage { color: var(--color-fg-faint); cursor: help; }
.drift-root { position: relative; display: inline-flex; }
.drift {
  font-size: 11px;
  color: var(--color-warning);
  cursor: pointer;
  white-space: nowrap;
  background: transparent;
  border: 1px dashed transparent;
  padding: 3px 6px;
  border-radius: 4px;
  font-weight: 500;
}
.drift:hover,
.drift[aria-expanded='true'] {
  border-color: var(--color-warning);
  background: rgba(181, 138, 58, 0.08);  /* tinted from --color-warning */
}
.drift-pop {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 60;
  width: 260px;
  padding: 12px 14px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  box-shadow: var(--shadow-pop);
  font-size: 12px;
  color: var(--color-fg);
}
.drift-pop-line {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  margin: 0 0 4px;
  gap: 12px;
}
.drift-pop-line .lbl { color: var(--color-fg-muted); }
.drift-pop-line .val { color: var(--color-fg); }
.drift-pop-delta .val { color: var(--color-warning); font-weight: 600; }
.drift-pop-hint {
  margin: 8px 0 10px;
  font-size: 11px;
  color: var(--color-fg-muted);
  line-height: 1.4;
}
.drift-pop-action {
  display: block;
  width: 100%;
  padding: 7px 10px;
  background: var(--color-warning);
  color: #fff;
  border: 0;
  border-radius: 5px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.drift-pop-action:hover { filter: brightness(0.95); }
.spinner {
  display: inline-block;
  width: 11px;
  height: 11px;
  border: 1.5px solid var(--color-border-strong);
  border-top-color: var(--color-accent);
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
}
@keyframes spin {
  to { transform: rotate(360deg); }
}
.banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  border-radius: 6px;
  font-size: 12px;
}
/* "Sync all" lives in the TabBlock header actions slot (top-right). */
.secondary {
  height: 28px;
  padding: 0 12px;
  border: 1px solid var(--color-border-strong);
  border-radius: 6px;
  background: var(--color-bg-elev);
  color: var(--color-fg);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.secondary:hover:not(:disabled) {
  background: var(--color-surface);
  border-color: var(--color-fg-muted);
}
.secondary:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.ghost:disabled, .danger:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.ghost {
  background: var(--color-bg);
  color: var(--color-fg);
  border: 1px solid var(--color-border);
  padding: 4px 8px;
  border-radius: 4px;
  font-size: 11px;
  cursor: pointer;
}
.ghost.mini {
  padding: 2px 6px;
  font-size: 10px;
}
.danger {
  background: transparent;
  color: var(--color-danger);
  border: 1px solid var(--color-danger);
  padding: 4px 8px;
  border-radius: 4px;
  font-size: 11px;
  cursor: pointer;
}

/* Overflow menu (kebab) — pattern lifted from TransferActionsMenu */
.menu-root { position: relative; display: inline-flex; }
.kebab {
  width: 26px;
  padding: 4px 0;
  font-size: 14px;
  line-height: 1;
}
/* Teleported to <body>: position:fixed at the JS-computed viewport coords, so
 * no ancestor overflow/stacking context can clip it. z-index sits above the
 * rebuild/force-collect overlays (300/400) in case both ever coexist. */
.wallet-menu {
  position: fixed;
  z-index: 500;
  width: 240px;
  padding: 5px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  box-shadow: var(--shadow-pop);
}
.item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  width: 100%;
  padding: 7px 10px;
  border: 0;
  background: transparent;
  color: var(--color-fg);
  border-radius: 5px;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}
.item:hover { background: var(--color-surface); }
.item-hint {
  font-size: 10.5px;
  color: var(--color-fg-faint);
}
.item.danger-item { color: var(--color-danger); }
.item.rebuild-item { color: var(--color-warning); }
.item.rebuild-item .item-hint { color: color-mix(in srgb, var(--color-warning) 60%, var(--color-fg-faint)); }

/* ── Rebuild confirm modal ───────────────────────────────────────────── */
.rebuild-overlay {
  position: fixed;
  inset: 0;
  z-index: 300;
  display: grid;
  place-items: center;
  background: rgba(31, 30, 27, 0.55);
  -webkit-backdrop-filter: blur(3px);
  backdrop-filter: blur(3px);
  padding: 24px;
}
.rebuild-card {
  width: min(460px, 100%);
  padding: 22px 22px 18px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 14px;
  box-shadow: var(--shadow-pop);
  display: grid;
  gap: 12px;
}
.rebuild-head h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.005em;
}
.rebuild-body {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--color-fg-muted);
}
.rebuild-warn {
  margin: 0;
  padding: 10px 12px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--color-warning);
  background: color-mix(in srgb, var(--color-warning) 8%, var(--color-bg-elev));
  border: 1px solid color-mix(in srgb, var(--color-warning) 30%, var(--color-border));
  border-radius: 8px;
}
.rebuild-ack {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--color-fg);
  padding: 6px 0;
}
.rebuild-ack input {
  margin-top: 2px;
  flex-shrink: 0;
}
.rebuild-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}
.rebuild-actions .ghost {
  padding: 8px 14px;
  font-size: 12.5px;
}
.rebuild-confirm {
  padding: 8px 14px;
  border: 1px solid var(--color-warning);
  background: var(--color-warning);
  color: #fff;
  border-radius: 6px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.rebuild-confirm:hover:not(:disabled) { filter: brightness(0.95); }
.rebuild-confirm:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.divider {
  height: 1px;
  background: var(--color-border);
  margin: 4px 2px;
}
.fade-enter-active, .fade-leave-active {
  transition: opacity 120ms, transform 120ms;
}
.fade-enter-from, .fade-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}
.backfill-toast {
  position: fixed;
  bottom: 20px;
  right: 20px;
  z-index: 400;
  padding: 10px 14px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border-strong);
  border-radius: 8px;
  box-shadow: var(--shadow-pop);
  font-size: 12.5px;
  color: var(--color-fg);
  max-width: 340px;
}
.backfill-toast strong { font-weight: 600; }
.item:disabled {
  opacity: 0.55;
  cursor: wait;
}
.error {
  margin: 0;
  color: var(--color-danger);
  font-size: 12px;
}
.hint {
  margin: 0;
  color: var(--color-fg-muted);
  font-size: 12px;
}
</style>
