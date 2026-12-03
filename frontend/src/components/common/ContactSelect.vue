<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import type { Contact } from '@/types/api';
import { useLabelCrypto } from '@/composables/useLabelCrypto';

const lc = useLabelCrypto();

const props = defineProps<{
  contacts: Contact[];
  /** Empty string = "All contacts" (no filter). Otherwise the contact's address. */
  modelValue: string;
}>();
const emit = defineEmits<{
  (e: 'update:modelValue', v: string): void;
}>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);
const popover = ref<HTMLElement | null>(null);
const alignRight = ref(false);
const search = ref('');

const triggerLabel = computed(() => {
  if (!props.modelValue) return 'All contacts';
  const c = props.contacts.find((x) => x.address === props.modelValue);
  return c ? lc.displayLabel(c.label, c.address) : `${props.modelValue.slice(0, 4)}…${props.modelValue.slice(-4)}`;
});

const filtered = computed(() => {
  const q = search.value.trim().toLowerCase();
  const all = [...props.contacts].sort((a, b) => a.label.localeCompare(b.label));
  if (!q) return all;
  return all.filter((c) =>
    c.label.toLowerCase().includes(q) || c.address.toLowerCase().includes(q),
  );
});

// Nearest overflow-clipping ancestor (e.g. AppLayout's `.content` with overflow-x: clip), not just the viewport.
function rightBound(el: HTMLElement): number {
  let bound = document.documentElement.clientWidth;
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (getComputedStyle(p).overflowX !== 'visible') bound = Math.min(bound, p.getBoundingClientRect().right);
  }
  return bound;
}

async function toggleOpen(): Promise<void> {
  open.value = !open.value;
  if (!open.value) return;
  alignRight.value = false;
  await nextTick();
  if (!root.value || !popover.value) return;
  alignRight.value = popover.value.getBoundingClientRect().right > rightBound(root.value);
}
function close(): void { open.value = false; search.value = ''; }
function pick(addr: string): void {
  emit('update:modelValue', addr);
  close();
}

function handleClickOutside(e: MouseEvent): void {
  if (!root.value) return;
  if (!root.value.contains(e.target as Node)) close();
}
onMounted(() => document.addEventListener('click', handleClickOutside));
onBeforeUnmount(() => document.removeEventListener('click', handleClickOutside));
</script>

<template>
  <div ref="root" class="cs-root" :class="{ open }">
    <button class="trigger" type="button" :aria-expanded="open" @click="toggleOpen">
      <span class="label">{{ triggerLabel }}</span>
      <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
        <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>
    <transition name="fade">
      <div v-if="open" ref="popover" class="popover" :class="{ 'align-right': alignRight }" role="listbox">
        <input
          v-model="search"
          class="search"
          placeholder="Search contacts…"
          @click.stop
        />
        <button
          class="opt"
          :class="{ active: !modelValue }"
          type="button"
          role="option"
          :aria-selected="!modelValue"
          @click="pick('')"
        >
          <span class="lbl">All contacts</span>
        </button>
        <div v-if="filtered.length === 0" class="empty">No contacts match.</div>
        <button
          v-for="c in filtered"
          :key="c.id"
          class="opt"
          :class="{ active: modelValue === c.address }"
          type="button"
          role="option"
          :aria-selected="modelValue === c.address"
          @click="pick(c.address)"
        >
          <span class="lbl">{{ lc.displayLabel(c.label, c.address) }}</span>
          <span class="addr mono">{{ c.address.slice(0, 4) }}…{{ c.address.slice(-4) }}</span>
        </button>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.cs-root { position: relative; display: inline-block; }
.trigger {
  display: flex; align-items: center; gap: 8px;
  height: var(--control-h);
  padding: 0 11px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-bg-elev);
  font-size: 13px; color: var(--color-fg);
  cursor: pointer;
}
.trigger:hover { border-color: var(--color-border-strong); }
.popover {
  position: absolute; top: calc(var(--control-h) + 4px); left: 0;
  min-width: 280px; max-height: 360px; overflow-y: auto;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  box-shadow: var(--shadow-pop);
  padding: 6px; z-index: 50;
}
.popover.align-right { left: auto; right: 0; }
.search {
  display: block;
  width: 100%; box-sizing: border-box;
  padding: 6px 10px; margin-bottom: 4px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-bg);
  color: var(--color-fg);
  font-size: 12px;
}
.opt {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 8px; align-items: center;
  width: 100%; padding: 7px 8px;
  background: transparent; border: 0;
  border-radius: 6px; cursor: pointer;
  font-size: 13px; color: var(--color-fg); text-align: left;
}
.opt:hover { background: var(--color-surface-2); }
.opt.active { background: var(--color-accent-soft); }
.addr { font-size: 11px; color: var(--color-fg-faint); }
.empty { padding: 12px; text-align: center; color: var(--color-fg-faint); font-size: 12px; }
.fade-enter-active, .fade-leave-active { transition: opacity 0.12s ease; }
.fade-enter-from, .fade-leave-to { opacity: 0; }
</style>
