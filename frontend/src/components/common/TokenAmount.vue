<script setup lang="ts">
import { computed } from 'vue';
import type { TransferDirection } from '@/types/api';

const props = defineProps<{
  amount: string;
  symbol: string | null;
  direction: TransferDirection;
}>();

const sign = computed(() => (props.direction === 'in' ? '+' : '−'));
const cls = computed(() => (props.direction === 'in' ? 'in' : 'out'));
</script>

<template>
  <span class="amount" :class="cls">
    <span class="num-line">{{ sign }}{{ amount }}</span>
    <span class="sym">{{ symbol ?? '—' }}</span>
  </span>
</template>

<style scoped>
/* Always render amount on one line and symbol on its own line below,
 * regardless of amount magnitude. Previously the symbol sat inline with
 * the number and only wrapped when the cell got tight, so a column with
 * a mix of "0.5 SOL" and "1412318339.625 kSOL-JSOL" had inconsistent
 * row heights. Forcing the two-line layout keeps every row visually
 * identical and right-aligns to the column edge. */
.amount {
  display: inline-flex;
  flex-direction: column;
  align-items: flex-end;
  font-family: ui-monospace, 'SFMono-Regular', Menlo, monospace;
  font-size: 12px;
  line-height: 1.25;
}
.amount.in {
  color: var(--color-success);
}
.amount.out {
  color: var(--color-danger);
}
.num-line {
  white-space: nowrap;
}
.sym {
  color: var(--color-fg-muted);
  font-size: 11px;
  white-space: nowrap;
}
</style>
