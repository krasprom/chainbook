<script setup lang="ts">
defineProps<{
  /** Section heading. */
  title: string;
  /** Optional one-line description shown under the title. */
  description?: string;
}>();
</script>

<template>
  <section class="block">
    <header class="block-head">
      <div class="block-head-text">
        <h3>{{ title }}</h3>
        <p v-if="description">{{ description }}</p>
      </div>
      <div v-if="$slots.actions" class="block-head-actions"><slot name="actions" /></div>
    </header>
    <slot />
  </section>
</template>

<style scoped>
.block {
  display: grid;
  gap: 12px;
  padding: 14px 16px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--color-bg);
}
.block-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.block-head-text { min-width: 0; }
.block-head-actions { flex-shrink: 0; }
.block-head h3 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0;
  color: var(--color-fg);
}
.block-head p {
  margin: 2px 0 0;
  font-size: 11.5px;
  color: var(--color-fg-muted);
}
</style>
