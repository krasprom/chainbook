<script setup lang="ts">
defineProps<{
  /** When true the overlay is visible. */
  active: boolean;
}>();
</script>

<template>
  <Transition name="overlay-fade">
    <div v-if="active" class="loading-overlay" role="status" aria-live="polite">
      <span class="spinner" aria-hidden="true"></span>
      <span class="sr-only">Loading…</span>
    </div>
  </Transition>
</template>

<style scoped>
/* Card-level loader: covers the parent (which must be position:relative)
 * without removing its content from the DOM, so the layout doesn't
 * collapse / re-grow when data is refetched. Background is barely-tinted
 * so the previous values remain readable. */
.loading-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, var(--color-bg-elev, #fff) 60%, transparent);
  backdrop-filter: blur(1px);
  border-radius: inherit;
  z-index: 4;
  pointer-events: none;
}
.spinner {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  border: 2px solid color-mix(in srgb, var(--color-fg-muted) 35%, transparent);
  border-top-color: var(--color-accent);
  animation: spin 700ms linear infinite;
}
@keyframes spin {
  to { transform: rotate(360deg); }
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.overlay-fade-enter-active,
.overlay-fade-leave-active {
  transition: opacity 120ms ease;
}
.overlay-fade-enter-from,
.overlay-fade-leave-to {
  opacity: 0;
}
</style>
