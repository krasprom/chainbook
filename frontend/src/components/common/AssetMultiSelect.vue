<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { Holding } from '@/types/api';
import { isKaminoSyntheticMint, isJupiterSyntheticMint } from '@/types/api';
import { colorForMint, shortMint } from '@/lib/dashboard-defaults';

const props = defineProps<{
  /** Available assets to choose from. */
  holdings: Holding[];
  /** null = "All assets" (no filter). string[] = explicit subset of mints. */
  modelValue: string[] | null;
}>();

// Synthetic Kamino + Jupiter rows aren't real selectable assets — they
// live only on the Holdings / DeFi cards.
const selectableHoldings = computed(() =>
  props.holdings.filter((h) => !isKaminoSyntheticMint(h.mint) && !isJupiterSyntheticMint(h.mint)),
);
const emit = defineEmits<{
  (e: 'update:modelValue', v: string[] | null): void;
}>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);

const isAll = computed(() => props.modelValue === null);
const selectedSet = computed(() => new Set(props.modelValue ?? []));

const triggerLabel = computed(() => {
  if (isAll.value) return 'All assets';
  const n = (props.modelValue ?? []).length;
  if (n === 0) return 'No assets';
  if (n === 1) {
    const m = (props.modelValue ?? [])[0]!;
    const h = props.holdings.find((x) => x.mint === m);
    return h?.symbol ?? shortMint(m);
  }
  return `${n} of ${selectableHoldings.value.length}`;
});

function toggleOpen(): void { open.value = !open.value; }
function close(): void { open.value = false; }

function pick(mint: string): void {
  if (isAll.value) {
    emit('update:modelValue', selectableHoldings.value.filter((h) => h.mint !== mint).map((h) => h.mint));
    return;
  }
  const set = new Set(props.modelValue ?? []);
  if (set.has(mint)) set.delete(mint); else set.add(mint);
  emit('update:modelValue', set.size === selectableHoldings.value.length ? null : [...set]);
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
  <div ref="root" class="ams-root" :class="{ open }">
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
          v-for="h in selectableHoldings"
          :key="h.mint"
          class="opt"
          :class="{ active: isAll || selectedSet.has(h.mint) }"
          type="button"
          role="option"
          :aria-selected="isAll || selectedSet.has(h.mint)"
          @click="pick(h.mint)"
        >
          <img
            v-if="h.logoUri"
            :src="h.logoUri"
            :alt="h.symbol ?? ''"
            class="logo"
            loading="lazy"
            decoding="async"
            @error="($event.target as HTMLImageElement).style.display='none'"
          />
          <span v-else class="dot" :style="{ background: colorForMint(h.mint) }"></span>
          <span class="lbl">{{ h.symbol ?? shortMint(h.mint) }}</span>
          <span class="check" aria-hidden="true">
            <svg v-if="isAll || selectedSet.has(h.mint)" width="11" height="11" viewBox="0 0 12 12" fill="none">
              <path d="M2 6.5L5 9L10 3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </span>
        </button>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.ams-root { position: relative; display: inline-block; }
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
  min-width: 240px; max-height: 360px; overflow-y: auto;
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
  grid-template-columns: 18px 1fr 16px;
  gap: 8px; align-items: center;
  width: 100%; padding: 7px 8px;
  background: transparent; border: 0;
  border-radius: 6px; cursor: pointer;
  font-size: 13px; color: var(--color-fg); text-align: left;
}
.opt:hover { background: var(--color-surface-2); }
.opt.active { background: var(--color-accent-soft); }
.logo { width: 16px; height: 16px; border-radius: 50%; object-fit: cover; }
.dot { width: 10px; height: 10px; border-radius: 50%; justify-self: center; }
.check { display: inline-flex; color: var(--color-accent); }
.fade-enter-active, .fade-leave-active { transition: opacity 0.12s ease; }
.fade-enter-from, .fade-leave-to { opacity: 0; }
</style>
