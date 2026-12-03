<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { Wallet } from '@/types/api';
import { colorFor } from '@/lib/wallet-colors';
import { optionSuffix, walletOptions, type WalletOption } from '@/lib/wallet-roles';
import { useLabelCrypto } from '@/composables/useLabelCrypto';

const lc = useLabelCrypto();

const props = defineProps<{
  wallets: Wallet[];
  /** null = "All wallets" (no filter). string[] = explicit subset. */
  modelValue: string[] | null;
}>();
const emit = defineEmits<{
  (e: 'update:modelValue', v: string[] | null): void;
}>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);

const isAll = computed(() => props.modelValue === null);
const selectedSet = computed(() => new Set(props.modelValue ?? []));

const options = computed(() => walletOptions(props.wallets));
const isSelected = (o: WalletOption): boolean => isAll.value || o.walletIds.every((id) => selectedSet.value.has(id));
const optionText = (o: WalletOption): string => {
  const suffix = optionSuffix(o);
  return `${lc.displayLabel(o.label, o.address)}${suffix ? ` · ${suffix}` : ''}`;
};

const triggerLabel = computed(() => {
  if (isAll.value) return 'All wallets';
  // A fully selected validator pair reads as its virtual entry, not as two wallets.
  const sel = options.value.filter((o) => isSelected(o));
  const whole = sel.filter((o) => o.validatorId);
  const single = sel.filter((o) => !o.validatorId && !whole.some((v) => v.walletIds.includes(o.key)));
  const shown = [...whole, ...single];
  if (shown.length === 0) return 'No wallets';
  if (shown.length === 1) return optionText(shown[0]!);
  return `${sel.filter((o) => !o.validatorId).length} of ${props.wallets.length}`;
});

function toggleOpen(): void { open.value = !open.value; }
function close(): void { open.value = false; }

function pick(o: WalletOption): void {
  const all = props.wallets.map((x) => x.id);
  const set = new Set(isAll.value ? all : (props.modelValue ?? []));
  const on = o.walletIds.every((id) => set.has(id));
  for (const id of o.walletIds) { if (on) set.delete(id); else set.add(id); }
  emit('update:modelValue', set.size === all.length ? null : [...set]);
}

function selectAll(): void { emit('update:modelValue', null); }
function selectNone(): void { emit('update:modelValue', []); }

function handleClickOutside(e: MouseEvent): void {
  if (!root.value) return;
  if (!root.value.contains(e.target as Node)) close();
}

onMounted(() => document.addEventListener('click', handleClickOutside));
onBeforeUnmount(() => document.removeEventListener('click', handleClickOutside));
</script>

<template>
  <div ref="root" class="wms-root" :class="{ open }">
    <button class="trigger" type="button" :aria-expanded="open" @click="toggleOpen">
      <span class="label">{{ triggerLabel }}</span>
      <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
        <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>
    <transition name="fade">
      <div v-if="open" class="popover" role="listbox">
        <div class="actions">
          <button class="link" type="button" @click="selectAll">All</button>
          <button class="link" type="button" @click="selectNone">None</button>
        </div>
        <button
          v-for="o in options"
          :key="o.key"
          class="opt"
          :class="{ active: isSelected(o), sub: !!o.kind && o.kind !== 'wallet' }"
          type="button"
          role="option"
          :aria-selected="isSelected(o)"
          @click="pick(o)"
        >
          <span class="box" aria-hidden="true">
            <svg v-if="isSelected(o)" width="11" height="11" viewBox="0 0 12 12" fill="none">
              <path d="M2 6.5L5 9L10 3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </span>
          <span class="dot" :style="{ background: colorFor(o.color).fg }"></span>
          <span class="lbl">{{ lc.displayLabel(o.label, o.address) }}<span v-if="optionSuffix(o)" class="vbadge">{{ optionSuffix(o) }}</span></span>
          <span class="addr mono">{{ o.address.slice(0, 4) }}…{{ o.address.slice(-4) }}</span>
        </button>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.wms-root { position: relative; display: inline-block; }
.trigger {
  display: flex; align-items: center; gap: 8px;
  height: var(--control-h);
  padding: 0 11px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-bg-elev);
  font-size: 13px; color: var(--color-fg);
}
.trigger:hover { border-color: var(--color-border-strong); }
.popover {
  position: absolute; top: calc(var(--control-h) + 4px); left: 0;
  min-width: 260px; max-height: 320px; overflow-y: auto;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  box-shadow: var(--shadow-pop);
  padding: 6px; z-index: 50;
}
.actions { display: flex; gap: 8px; padding: 4px 6px; }
.link {
  background: none; border: 0; padding: 0;
  color: var(--color-accent); font-size: 12px; cursor: pointer;
}
.opt {
  display: grid;
  grid-template-columns: 16px 14px 1fr auto;
  gap: 8px; align-items: center;
  width: 100%; padding: 7px 8px;
  background: transparent; border: 0;
  border-radius: 6px; cursor: pointer;
  font-size: 13px; color: var(--color-fg); text-align: left;
}
.opt:hover { background: var(--color-surface-2); }
.opt.active { background: var(--color-surface-2); }
.opt.active .lbl { font-weight: 600; }
.box {
  width: 14px; height: 14px;
  border: 1px solid var(--color-border-strong);
  border-radius: 3px;
  display: inline-flex; align-items: center; justify-content: center;
  color: var(--color-bg-elev);
  background: var(--color-bg-elev);
  transition: background-color 100ms, border-color 100ms;
}
.opt.active .box {
  background: var(--color-accent);
  border-color: var(--color-accent);
  color: var(--color-bg-elev);
}
.opt.sub { padding-left: 22px; }
.vbadge { margin-left: 6px; font-size: 9px; letter-spacing: 0.04em; padding: 0 4px; border: 1px solid var(--color-border); border-radius: 4px; color: var(--color-fg-muted); }
.dot { width: 10px; height: 10px; border-radius: 50%; }
.addr { font-size: 11px; color: var(--color-fg-faint); }
.fade-enter-active, .fade-leave-active { transition: opacity 0.12s ease; }
.fade-enter-from, .fade-leave-to { opacity: 0; }
</style>
