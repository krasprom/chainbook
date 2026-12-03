<script setup lang="ts">
import type { Holding, Wallet } from '@/types/api';
import WalletMultiSelect from '@/components/common/WalletMultiSelect.vue';
import AssetSelect from '@/components/common/AssetSelect.vue';
import DateRangePicker from '@/components/common/DateRangePicker.vue';

defineProps<{
  walletIds: string[] | null;
  mint: string;
  customFrom: string | null;
  customTo: string | null;
  wallets: Wallet[];
  holdings: Holding[];
  historicalMints: { mint: string; symbol: string | null }[];
}>();
const emit = defineEmits<{
  (e: 'update:walletIds', v: string[] | null): void;
  (e: 'update:mint', v: string): void;
  (e: 'update:customFrom', v: string | null): void;
  (e: 'update:customTo', v: string | null): void;
}>();
</script>

<template>
  <div class="bar">
    <DateRangePicker
      :from="customFrom ?? ''"
      :to="customTo ?? ''"
      @update:from="(v: string) => emit('update:customFrom', v || null)"
      @update:to="(v: string) => emit('update:customTo', v || null)"
    />
    <WalletMultiSelect
      :wallets="wallets"
      :model-value="walletIds"
      @update:model-value="(v: string[] | null) => emit('update:walletIds', v)"
    />
    <AssetSelect
      :holdings="holdings"
      :historical-mints="historicalMints"
      :model-value="mint"
      @update:model-value="(v: string) => emit('update:mint', v)"
    />
  </div>
</template>

<style scoped>
.bar {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 8px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  padding: 10px 12px;
  box-shadow: var(--shadow-card);
}
.bar > * { flex: 0 0 auto; }

/* DateRangePicker's root + trigger are width:100% by design (it stretches
 * to fill its parent on /transfers). On the dashboard we want it to act
 * like a normal-sized control next to the wallet/asset selectors. */
.bar > :deep(.dr-root) { width: auto; }
.bar > :deep(.dr-root) .trigger { width: auto; min-width: 200px; }

@media (max-width: 720px) {
  .bar { flex-wrap: wrap; }
}
</style>
