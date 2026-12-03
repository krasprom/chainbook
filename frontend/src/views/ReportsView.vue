<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { useWallets } from '@/composables/useWallets';
import { useIsMobile } from '@/composables/useMediaQuery';
import TransactionExportCard from '@/components/reports/TransactionExportCard.vue';
import CapitalGainsCard from '@/components/reports/CapitalGainsCard.vue';
import ReportFilterBar from '@/components/reports/ReportFilterBar.vue';

const { wallets, fetchAll } = useWallets();
// Tax/accounting exports are a sit-down-with-documents workflow; the dense
// cards don't translate to a phone. Mobile gets a notice instead.
const isMobile = useIsMobile();

type Tab = 'csv' | 'books';
const activeTab = ref<Tab>('csv');
// The Bookkeeping card runs a heavy full-history probe on mount — only mount it
// once the user first opens its tab, then keep it alive (v-show) for instant
// re-switching.
const booksMounted = ref(false);
function openBooks(): void {
  booksMounted.value = true;
  activeTab.value = 'books';
}

onMounted(() => { if (wallets.value.length === 0) fetchAll(); });
</script>

<template>
  <section class="view">
    <header class="bar">
      <div class="title-block">
        <h1>Reports</h1>
        <p class="subtitle">Export your ledger for tax tools and accounting.</p>
      </div>
    </header>

    <div v-if="isMobile" class="mobile-notice">
      <span class="mn-icon" aria-hidden="true">🖥</span>
      <strong>Reports aren't available on mobile.</strong>
      <p>CSV and tax exports need a bigger screen — please open Chainbook on a desktop to use this section.</p>
    </div>

    <template v-else>
      <div class="tabs" role="tablist">
        <button
          class="tab"
          :class="{ active: activeTab === 'csv' }"
          role="tab"
          :aria-selected="activeTab === 'csv'"
          @click="activeTab = 'csv'"
        >CSV Import</button>
        <button
          class="tab"
          :class="{ active: activeTab === 'books' }"
          role="tab"
          :aria-selected="activeTab === 'books'"
          @click="openBooks"
        >Bookkeeping <span class="beta">Beta</span></button>
      </div>

      <ReportFilterBar :wallets="wallets" :tab="activeTab" />

      <TransactionExportCard v-show="activeTab === 'csv'" />
      <CapitalGainsCard v-if="booksMounted" v-show="activeTab === 'books'" />
    </template>
  </section>
</template>

<style scoped>
.view { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
.view > * { min-width: 0; }
.bar { display: flex; justify-content: space-between; align-items: flex-start; }
.title-block h1 { margin: 0; font-size: 28px; font-weight: 500; letter-spacing: -0.01em; }
.subtitle { margin: 2px 0 0; font-size: 12px; color: var(--color-fg-muted); }

.tabs {
  display: flex;
  gap: 4px;
  border-bottom: 1px solid var(--color-border);
}
.tab {
  appearance: none;
  background: transparent;
  border: 0;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  padding: 8px 14px;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-fg-muted);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.tab:hover { color: var(--color-fg); }
.tab.active {
  color: var(--color-fg);
  border-bottom-color: var(--color-fg);
}
.beta {
  font-size: 9px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  padding: 1px 5px;
  border-radius: 999px;
  background: var(--color-surface-2);
  color: var(--color-fg-muted);
}

/* Phone: the whole section is desktop-only — friendly notice card. */
.mobile-notice {
  display: grid;
  justify-items: center;
  gap: 8px;
  padding: 36px 24px;
  text-align: center;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
}
.mobile-notice .mn-icon { font-size: 26px; }
.mobile-notice strong { font-size: 14px; color: var(--color-fg); }
.mobile-notice p { margin: 0; font-size: 12.5px; line-height: 1.5; color: var(--color-fg-muted); max-width: 320px; }
</style>
