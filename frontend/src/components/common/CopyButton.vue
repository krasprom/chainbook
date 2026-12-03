<script setup lang="ts">
import { ref } from 'vue';

const props = withDefaults(
  defineProps<{
    /** The exact string to write into the clipboard. */
    text: string;
    /** Human label used on the title/aria-label, e.g. "address". */
    subject?: string;
  }>(),
  { subject: 'address' },
);

const justCopied = ref(false);
let copyTimer: ReturnType<typeof setTimeout> | null = null;

async function onClick(): Promise<void> {
  if (!props.text) return;
  try {
    await navigator.clipboard.writeText(props.text);
  } catch {
    // Older browsers / restrictive contexts (e.g. http on non-localhost):
    // fall back to a hidden textarea + execCommand. Best-effort only;
    // failure here is silent.
    const ta = document.createElement('textarea');
    ta.value = props.text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch { /* noop */ }
    document.body.removeChild(ta);
  }
  justCopied.value = true;
  if (copyTimer) clearTimeout(copyTimer);
  copyTimer = setTimeout(() => { justCopied.value = false; }, 1200);
}
</script>

<template>
  <button
    type="button"
    class="copy-btn"
    :class="{ done: justCopied }"
    :title="justCopied ? `${subject} copied` : `Copy ${subject}`"
    :aria-label="justCopied ? `${subject} copied` : `Copy ${subject}`"
    @click.stop.prevent="onClick"
  >
    <!-- Two icons swapped by class — keeps the button width stable so
         hovering doesn't shift the row layout. 20×20 icon as requested. -->
    <svg v-if="!justCopied" class="ic" width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <rect x="7" y="7" width="9" height="10" rx="1.6" stroke="currentColor" stroke-width="1.4" />
      <path d="M4 13V4.5C4 4.22 4.22 4 4.5 4H13" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
    </svg>
    <svg v-else class="ic" width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M4.5 10.5L8.5 14.5L16 6.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  </button>
</template>

<style scoped>
.copy-btn {
  appearance: none;
  border: 0;
  background: transparent;
  padding: 2px;
  margin: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--color-fg-muted);
  cursor: pointer;
  transition: opacity 100ms ease, color 100ms ease, background-color 100ms ease;
  border-radius: 4px;
  line-height: 0;
}
.copy-btn:hover {
  color: var(--color-fg);
  background: var(--color-bg-soft, rgba(0, 0, 0, 0.04));
}
.copy-btn.done {
  color: var(--color-accent);
}
.copy-btn .ic {
  display: block;
}
</style>
