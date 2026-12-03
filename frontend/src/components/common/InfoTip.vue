<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount } from 'vue';

defineProps<{
  /** Explanation shown on click — what it is + what it affects. */
  text: string;
  /** Optional name for the aria-label ("Explain <label>"). */
  label?: string;
}>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);

function toggle(): void { open.value = !open.value; }

function onDocClick(e: MouseEvent): void {
  if (root.value && !root.value.contains(e.target as Node)) open.value = false;
}
function onKey(e: KeyboardEvent): void { if (e.key === 'Escape') open.value = false; }

onMounted(() => {
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onKey);
});
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocClick);
  document.removeEventListener('keydown', onKey);
});
</script>

<template>
  <span ref="root" class="infotip">
    <button
      type="button"
      class="it-btn"
      :class="{ on: open }"
      :aria-expanded="open"
      :aria-label="label ? `Explain ${label}` : 'Explanation'"
      @click.stop="toggle"
    >?</button>
    <transition name="fade">
      <span v-if="open" class="it-pop" role="tooltip">{{ text }}</span>
    </transition>
  </span>
</template>

<style scoped>
.infotip { position: relative; display: inline-flex; vertical-align: middle; }
.it-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  padding: 0;
  border: 1px solid var(--color-border-strong);
  border-radius: 50%;
  background: var(--color-bg);
  color: var(--color-fg-muted);
  font-size: 9px;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
}
.it-btn:hover, .it-btn.on {
  border-color: var(--color-fg-muted);
  color: var(--color-fg);
  background: var(--color-surface);
}
.it-pop {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 80;
  width: max-content;
  max-width: 280px;
  padding: 9px 11px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  box-shadow: var(--shadow-pop);
  font-size: 11.5px;
  font-weight: 400;
  line-height: 1.45;
  letter-spacing: 0;
  text-transform: none;
  color: var(--color-fg);
  white-space: normal;
}
.fade-enter-active, .fade-leave-active { transition: opacity 110ms, transform 110ms; }
.fade-enter-from, .fade-leave-to { opacity: 0; transform: translateY(-3px); }
</style>
