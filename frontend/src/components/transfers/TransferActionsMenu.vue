<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from 'vue';
import type { Transfer } from '@/types/api';
import { useTransfersStore } from '@/stores/transfers';
import ContactDialog from '@/components/contacts/ContactDialog.vue';
import TransferNoteDialog from '@/components/transfers/TransferNoteDialog.vue';
import { api } from '@/api/client';
import { isSyntheticSignature } from '@/lib/synthetic';
import { useAuthStore } from '@/stores/auth';
import { useLabelCrypto } from '@/composables/useLabelCrypto';

const lc = useLabelCrypto();
const FindTransactionsItem = defineAsyncComponent(() => import('@/modules/validators/FindTransactionsItem.vue'));
const auth = useAuthStore();

const props = defineProps<{ transfer: Transfer }>();
const emit = defineEmits<{
  (e: 'toggleVisible', id: string, visible: boolean): void;
}>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);
const showContactDialog = ref(false);
const showNoteDialog = ref(false);
const store = useTransfersStore();
const blocking = ref(false);

const counterparty = computed(() =>
  props.transfer.direction === 'out' ? props.transfer.toAddress : props.transfer.fromAddress,
);
const hasContactLabel = computed(() => Boolean(props.transfer.counterpartyLabel));
// Prefill for a new contact: decrypt own-wallet / contact labels (ciphertext
// when encryption is on) so the dialog shows plaintext and re-encrypts on save.
// `known` / `identity` / `tx_source` are public names — keep them verbatim.
const initialContactLabel = computed(() => {
  const raw = props.transfer.counterpartyLabel;
  if (!raw) return raw;
  const kind = props.transfer.counterpartyLabelKind;
  return kind === 'wallet' || kind === 'contact' ? lc.displayLabel(raw, counterparty.value) : raw;
});
const showFind = computed(() => props.transfer.type === 'VALIDATOR_UNRECONCILED' && auth.hasFeature('validators'));
const synthetic = computed(() => isSyntheticSignature(props.transfer.signature));
// Epoch rows (and app-name fallbacks) have no counterparty address to view, copy, save or block.
const hasCounterparty = computed(() => Boolean(counterparty.value));
const explorerUrl = computed(() => `https://solscan.io/tx/${props.transfer.signature}`);
const cpExplorerUrl = computed(() => `https://solscan.io/account/${counterparty.value}`);

function toggle(): void {
  open.value = !open.value;
}
function close(): void {
  open.value = false;
}
async function copy(text: string): Promise<void> {
  close();
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    /* clipboard may be unavailable */
  }
}
function viewTx(): void {
  close();
  window.open(explorerUrl.value, '_blank', 'noopener,noreferrer');
}
function viewCp(): void {
  close();
  window.open(cpExplorerUrl.value, '_blank', 'noopener,noreferrer');
}
function toggleVisible(): void {
  emit('toggleVisible', props.transfer.id, !props.transfer.visible);
  close();
}
function openContactDialog(): void {
  close();
  showContactDialog.value = true;
}
function openNoteDialog(): void {
  close();
  showNoteDialog.value = true;
}
async function onNoteSaved(): Promise<void> {
  await store.fetchPage();
}
async function onContactSaved(): Promise<void> {
  // Refresh the listing so the new label appears in every row this address
  // shows up in.
  await store.fetchPage();
}

async function blockCounterparty(): Promise<void> {
  if (blocking.value) return;
  close();
  blocking.value = true;
  try {
    await api.post('/api/blocklist', { address: counterparty.value });
    await store.fetchPage();
  } catch {
    /* swallow — UI will simply not change */
  } finally {
    blocking.value = false;
  }
}

async function unblockCounterparty(): Promise<void> {
  if (blocking.value) return;
  close();
  blocking.value = true;
  try {
    await api.delete(`/api/blocklist/${encodeURIComponent(counterparty.value)}`);
    await store.fetchPage();
  } catch {
    /* swallow */
  } finally {
    blocking.value = false;
  }
}
function handleClickOutside(e: MouseEvent): void {
  if (!root.value) return;
  if (!root.value.contains(e.target as Node)) close();
}

// Attach the document listener ONLY while the menu is open. With a menu per
// row, an always-on listener meant 1000 listeners (all fired on every page
// click) at the 1000-row page size. Now at most one is registered.
watch(open, (isOpen) => {
  if (isOpen) document.addEventListener('click', handleClickOutside);
  else document.removeEventListener('click', handleClickOutside);
});
onBeforeUnmount(() => document.removeEventListener('click', handleClickOutside));
</script>

<template>
  <div ref="root" class="menu-root">
    <button
      class="trigger"
      type="button"
      :aria-expanded="open"
      aria-haspopup="menu"
      title="More actions"
      @click="toggle"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
        <circle cx="12" cy="5" r="1.6" />
        <circle cx="12" cy="12" r="1.6" />
        <circle cx="12" cy="19" r="1.6" />
      </svg>
    </button>

    <transition name="fade">
      <div v-if="open" class="menu" role="menu">
        <button v-if="!synthetic" class="item" type="button" role="menuitem" @click="viewTx">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
            <polyline points="15 3 21 3 21 9" />
            <line x1="10" y1="14" x2="21" y2="3" />
          </svg>
          View transaction on Solscan
        </button>
        <button v-if="hasCounterparty" class="item" type="button" role="menuitem" @click="viewCp">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
            <polyline points="15 3 21 3 21 9" />
            <line x1="10" y1="14" x2="21" y2="3" />
          </svg>
          View counterparty on Solscan
        </button>
        <div v-if="!synthetic || hasCounterparty" class="divider"></div>
        <button v-if="!synthetic" class="item" type="button" role="menuitem" @click="copy(transfer.signature)">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
          Copy signature
        </button>
        <button v-if="hasCounterparty" class="item" type="button" role="menuitem" @click="copy(counterparty)">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
          Copy counterparty address
        </button>
        <FindTransactionsItem v-if="showFind" :transfer="transfer" />
        <div v-if="!synthetic || hasCounterparty || showFind" class="divider"></div>
        <button v-if="hasCounterparty" class="item" type="button" role="menuitem" @click="openContactDialog">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
            <circle cx="9" cy="7" r="4" />
            <line x1="20" y1="8" x2="20" y2="14" />
            <line x1="23" y1="11" x2="17" y2="11" />
          </svg>
          {{ hasContactLabel ? 'Edit counterparty label' : 'Save counterparty as contact' }}
        </button>
        <button
          v-if="hasCounterparty && !transfer.isBlocked"
          class="item"
          type="button"
          role="menuitem"
          :disabled="blocking"
          @click="blockCounterparty"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="10" />
            <line x1="4.93" y1="4.93" x2="19.07" y2="19.07" />
          </svg>
          Block this counterparty
        </button>
        <button
          v-else-if="hasCounterparty"
          class="item"
          type="button"
          role="menuitem"
          :disabled="blocking"
          @click="unblockCounterparty"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="10" />
            <polyline points="9 12 11 14 16 9" />
          </svg>
          Unblock this counterparty
        </button>
        <button class="item" type="button" role="menuitem" @click="openNoteDialog">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
            <line x1="9" y1="13" x2="15" y2="13" />
            <line x1="9" y1="17" x2="13" y2="17" />
          </svg>
          {{ transfer.note ? 'Edit note' : 'Add note' }}
        </button>
        <div class="divider"></div>
        <button class="item" type="button" role="menuitem" @click="toggleVisible">
          <svg v-if="transfer.visible" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
            <line x1="1" y1="1" x2="23" y2="23" />
          </svg>
          <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
          {{ transfer.visible ? 'Hide row' : 'Show row' }}
        </button>
      </div>
    </transition>

    <ContactDialog
      :open="showContactDialog"
      :address="counterparty"
      :initial-label="initialContactLabel"
      @close="showContactDialog = false"
      @saved="onContactSaved"
    />
    <TransferNoteDialog
      :open="showNoteDialog"
      :transfer="transfer"
      @close="showNoteDialog = false"
      @saved="onNoteSaved"
    />
  </div>
</template>

<style scoped>
.menu-root {
  position: relative;
  display: inline-flex;
}
.trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--color-fg-faint);
  cursor: pointer;
  transition: color 120ms, background-color 120ms, border-color 120ms;
}
.trigger:hover,
.trigger[aria-expanded='true'] {
  color: var(--color-fg);
  background: var(--color-surface);
  border-color: var(--color-border);
}

.menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 60;
  min-width: 240px;
  padding: 5px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  box-shadow: var(--shadow-pop);
}
.item {
  display: flex;
  align-items: center;
  gap: 9px;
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
.item:hover {
  background: var(--color-surface);
}
.item svg {
  flex-shrink: 0;
  color: var(--color-fg-muted);
}
.divider {
  height: 1px;
  background: var(--color-border);
  margin: 4px 2px;
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 120ms, transform 120ms;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}
</style>
