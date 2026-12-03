<script setup lang="ts">
import { ref } from 'vue';
import ExplainTransactionDialog from '@/components/transfers/ExplainTransactionDialog.vue';
import { useCapabilities } from '@/composables/useCapabilities';

const props = defineProps<{ signature: string }>();

const open = ref(false);
const { capabilities } = useCapabilities();
</script>

<template>
  <template v-if="capabilities.aiExplain">
    <button
      type="button"
      class="explain-trigger"
      title="Explain this transaction in plain English (AI)"
      @click="open = true"
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.7"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M12 2a4 4 0 0 0-4 4c0 1.5.8 2.8 2 3.5V12h4V9.5c1.2-.7 2-2 2-3.5a4 4 0 0 0-4-4z" />
        <path d="M9 18h6" />
        <path d="M10 22h4" />
      </svg>
    </button>
    <ExplainTransactionDialog
      :open="open"
      :signature="props.signature"
      @close="open = false"
    />
  </template>
</template>

<style scoped>
.explain-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  margin-right: 2px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--color-fg-faint);
  cursor: pointer;
  transition: color 120ms, background-color 120ms, border-color 120ms;
}
.explain-trigger:hover {
  color: var(--color-fg);
  background: var(--color-surface);
  border-color: var(--color-border);
}
</style>
