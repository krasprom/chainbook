<script setup lang="ts" generic="T extends string">
defineProps<{
  modelValue: T;
  options: { value: T; label: string; title?: string }[];
}>();
defineEmits<{ (e: 'update:modelValue', v: T): void }>();
</script>

<template>
  <div class="seg" role="radiogroup">
    <button
      v-for="o in options"
      :key="o.value"
      type="button"
      class="seg-btn"
      :class="{ on: o.value === modelValue }"
      role="radio"
      :aria-checked="o.value === modelValue"
      :title="o.title"
      @click="$emit('update:modelValue', o.value)"
    >{{ o.label }}</button>
  </div>
</template>

<style scoped>
.seg {
  display: inline-flex;
  padding: 3px;
  gap: 3px;
  border: 1px solid var(--color-border);
  border-radius: 9px;
  background: var(--color-surface);
}
.seg-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  padding: 5px 13px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-fg-muted);
  cursor: pointer;
  white-space: nowrap;
  transition: color 100ms, background 100ms;
}
.seg-btn:hover:not(.on) { color: var(--color-fg); background: color-mix(in srgb, var(--color-fg) 6%, transparent); }
/* Selected = white pill that lifts off the grey track, with a strong border +
 * shadow so it clearly stands apart from the muted unselected option. */
.seg-btn.on {
  background: var(--color-bg);
  color: var(--color-fg);
  font-weight: 600;
  border: 1px solid var(--color-border-strong);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.12);
}
</style>
