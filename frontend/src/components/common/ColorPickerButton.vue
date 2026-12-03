<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from 'vue';
import { WALLET_COLORS, colorFor } from '@/lib/wallet-colors';

const props = defineProps<{
  modelValue: string;
  /** "sm" tightens the button to ~14px; default is 18px to match form inputs. */
  size?: 'sm' | 'md';
}>();
const emit = defineEmits<{ (e: 'update:modelValue', value: string): void }>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);

const current = computed(() => colorFor(props.modelValue));
const sizeClass = computed(() => (props.size === 'sm' ? 'sm' : 'md'));

function toggle(): void {
  open.value = !open.value;
}
function pick(name: string): void {
  emit('update:modelValue', name);
  open.value = false;
}
function handleClickOutside(e: MouseEvent): void {
  if (!root.value) return;
  if (!root.value.contains(e.target as Node)) open.value = false;
}

onMounted(() => document.addEventListener('click', handleClickOutside));
onBeforeUnmount(() => document.removeEventListener('click', handleClickOutside));
</script>

<template>
  <div ref="root" class="picker-root" :class="sizeClass">
    <button
      type="button"
      class="trigger"
      :class="sizeClass"
      :style="{ '--swatch': current.fg }"
      :title="`Wallet color: ${current.name}`"
      :aria-expanded="open"
      aria-haspopup="listbox"
      @click="toggle"
    >
      <span class="dot"></span>
      <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
        <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>

    <transition name="fade">
      <div v-if="open" class="popover" role="listbox">
        <div class="grid">
          <button
            v-for="c in WALLET_COLORS"
            :key="c.name"
            type="button"
            class="swatch"
            role="option"
            :class="{ active: modelValue === c.name }"
            :style="{ '--swatch': c.fg }"
            :title="c.name"
            :aria-selected="modelValue === c.name"
            @click="pick(c.name)"
          ></button>
        </div>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.picker-root {
  position: relative;
  display: inline-flex;
}
/* Match the height of sibling .ghost buttons / inputs in the same row.
   The dot itself is shorter than a full text line so we set an explicit
   min-height equal to a typical button (font 11 × line-height 1.5 + 4×2
   padding + 2 border ≈ 27px). */
.trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 27px;
  padding: 4px 8px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: var(--color-bg);
  color: var(--color-fg-muted);
  font-size: 11px;
  line-height: 1.5;
  cursor: pointer;
  transition: border-color 120ms, color 120ms;
}
.trigger:hover {
  border-color: var(--color-border-strong);
  color: var(--color-fg);
}
.trigger .dot {
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: var(--swatch);
  flex-shrink: 0;
}

.popover {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 60;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  padding: 10px;
  box-shadow: var(--shadow-pop);
}
.grid {
  display: grid;
  grid-template-columns: repeat(5, 22px);
  gap: 6px;
}
.swatch {
  width: 22px;
  height: 22px;
  padding: 0;
  border-radius: 50%;
  border: 1px solid transparent;
  background: var(--swatch);
  cursor: pointer;
  transition: transform 100ms, box-shadow 120ms;
}
.swatch:hover {
  transform: scale(1.15);
}
.swatch.active {
  box-shadow: 0 0 0 1.5px var(--color-bg-elev), 0 0 0 3.5px var(--swatch);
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
