<script setup lang="ts">
import { computed, onMounted, watch } from 'vue';
import type { Wallet } from '@/types/api';
import WalletMultiSelect from '@/components/common/WalletMultiSelect.vue';
import DateRangePicker from '@/components/common/DateRangePicker.vue';
import InfoTip from '@/components/common/InfoTip.vue';
import { useReportFilters } from '@/composables/useReportFilters';
import { useGainsExport } from '@/composables/useGainsExport';
import { useCsvExport } from '@/composables/useCsvExport';

// `tab` lets the bar show the Bookkeeping-only export controls (Jurisdiction +
// Download) only when that tab is active — the bar itself spans both tabs.
const props = defineProps<{ wallets: Wallet[]; tab: 'csv' | 'books' }>();

const WALLETS_TIP = 'Limit both reports to specific wallets. Leave empty for all. Cost basis is always built from full internal-wallet history — this only narrows which rows appear, not how they\'re valued.';
const PERIOD_TIP = 'Restrict both reports to a tax year or custom date range. Earlier history still feeds the cost basis; this only controls which rows are included in the output.';
const JURIS_TIP = 'Tax jurisdiction. Sets the cost-basis scope (US = per-wallet, DE = per-person), the holding-period rule, and the output columns (Form 8949 vs Anlage SO §23). Changing it re-runs the whole calculation.';
const FORMAT_TIP = 'Output schema for the CSV. Koinly Universal is also accepted by CoinTracker and TurboTax — pick the tool you import into.';
const WALLETCOL_TIP = 'Add a "Wallet" column and group rows by wallet. The cost basis is already computed per wallet (FIFO lots never cross wallets) — this just surfaces which wallet each disposal belongs to, for review or a per-wallet breakdown. Off by default.';

const { walletIds, periodMode, year, from, to } = useReportFilters();
const yearOptions = computed(() => {
  const now = new Date().getFullYear();
  return Array.from({ length: 8 }, (_, i) => now - i);
});

// Bookkeeping export controls (shared singleton with CapitalGainsCard, which
// renders the Untracked IN/OUT toggles that feed the same params). buildQuery
// reads format + untracked policy + shared period, so Download here is complete.
const { jurisdictions, format, walletColumn, isPerWallet, downloading, downloadError, loadJurisdictions, download } = useGainsExport();
const onBooksTab = computed(() => props.tab === 'books');
// Lazy-load the jurisdiction list the first time Bookkeeping opens (on mount if
// it's already the active tab, otherwise the first time the user switches to it).
onMounted(() => { if (props.tab === 'books') loadJurisdictions(); });
watch(() => props.tab, (t) => { if (t === 'books') loadJurisdictions(); });

// CSV Import export controls (shared singleton with TransactionExportCard).
const onCsvTab = computed(() => props.tab === 'csv');
const {
  format: csvFormat,
  downloading: csvDownloading,
  downloadError: csvDownloadError,
  download: csvDownload,
} = useCsvExport();
</script>

<template>
  <div class="bar-wrap">
    <div class="bar">
      <div class="filters">
        <div class="ctl">
          <span class="lbl">Wallets <InfoTip :text="WALLETS_TIP" label="Wallets" /></span>
          <WalletMultiSelect :wallets="wallets" v-model="walletIds" />
        </div>
        <div class="ctl">
          <span class="lbl">Period <InfoTip :text="PERIOD_TIP" label="Period" /></span>
          <div class="period">
            <label class="radio" title="Aggregate a full calendar/tax year.">
              <input type="radio" value="year" v-model="periodMode" />
              <span>Tax year</span>
            </label>
            <select v-if="periodMode === 'year'" v-model.number="year">
              <option v-for="y in yearOptions" :key="y" :value="y">{{ y }}</option>
            </select>
            <label class="radio" title="Pick an explicit from–to date range.">
              <input type="radio" value="range" v-model="periodMode" />
              <span>Custom range</span>
            </label>
            <div v-if="periodMode === 'range'" class="dr-wrap"><DateRangePicker v-model:from="from" v-model:to="to" /></div>
          </div>
        </div>
      </div>

      <!-- CSV Import export controls, pinned right. Shown only on that tab. -->
      <div v-if="onCsvTab" class="export">
        <div class="ctl">
          <span class="lbl">Format <InfoTip :text="FORMAT_TIP" label="Format" /></span>
          <select v-model="csvFormat">
            <option value="koinly">Koinly Universal CSV</option>
          </select>
        </div>
        <button class="download" type="button" :disabled="csvDownloading" @click="csvDownload" title="Download the transaction CSV for the selected period.">
          {{ csvDownloading ? 'Preparing…' : '↓ Download CSV' }}
        </button>
      </div>

      <!-- Bookkeeping-only export controls, pinned right. Hidden on CSV Import. -->
      <div v-if="onBooksTab" class="export">
        <div class="ctl">
          <span class="lbl">Jurisdiction <InfoTip :text="JURIS_TIP" label="Jurisdiction" /></span>
          <select v-model="format">
            <template v-if="jurisdictions.length > 0">
              <option
                v-for="j in jurisdictions"
                :key="j.id"
                :value="j.id"
                :disabled="!j.enabled"
              >{{ j.label }}{{ j.enabled ? '' : ' (coming soon)' }}</option>
            </template>
            <option v-else value="us-8949">US Form 8949</option>
          </select>
        </div>
        <label v-if="isPerWallet" class="wcol" :title="WALLETCOL_TIP">
          <input type="checkbox" v-model="walletColumn" />
          <span>Wallet column <InfoTip :text="WALLETCOL_TIP" label="Wallet column" /></span>
        </label>
        <button class="download" type="button" :disabled="downloading" @click="download" title="Download the realized-gains CSV for the selected jurisdiction & period.">
          {{ downloading ? 'Preparing…' : '↓ Download CSV' }}
        </button>
      </div>
    </div>

    <p v-if="onBooksTab && downloadError" class="dl-err">{{ downloadError }}</p>
    <p v-if="onCsvTab && csvDownloadError" class="dl-err">{{ csvDownloadError }}</p>
  </div>
</template>

<style scoped>
.bar-wrap { display: grid; gap: 6px; }
.bar {
  display: flex; flex-wrap: wrap; align-items: flex-end;
  gap: 12px 24px;
  padding: 14px 18px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
}
/* Align labels on one line (top), so "Wallets" and "Period" sit level even when
 * their controls differ in height. */
.filters { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 12px 24px; }
.ctl { display: grid; gap: 4px; }
.lbl { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--color-fg-muted); }
.period { display: flex; flex-wrap: nowrap; align-items: center; gap: 10px; }
.radio { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; white-space: nowrap; }
.dr-wrap { width: 210px; flex-shrink: 0; }

/* Bookkeeping export controls, pinned right and aligned to the filters' bottom. */
.export { display: inline-flex; align-items: flex-end; gap: 12px; margin-left: auto; align-self: flex-end; }
/* Wallet-column toggle sits inline with the export controls, baseline-aligned to
 * the select/button (so it doesn't ride up against the label row). */
.wcol { display: inline-flex; align-items: center; gap: 6px; height: var(--control-h); font-size: 13px; white-space: nowrap; cursor: pointer; }
.wcol input { cursor: pointer; }
.wcol span { display: inline-flex; align-items: center; gap: 5px; }
.download {
  height: var(--control-h); padding: 0 16px;
  border: 1px solid var(--color-border-strong); border-radius: 8px;
  background: var(--color-bg); cursor: pointer; font-size: 13px; white-space: nowrap;
}
.download:disabled { opacity: 0.6; cursor: default; }
.dl-err { margin: 0 2px; font-size: 12px; color: var(--color-danger); }

@media (max-width: 720px) {
  /* Export cluster drops under the filters and wraps; selects can't dictate
     the bar's width from their longest option text. */
  .export { flex-wrap: wrap; margin-left: 0; }
  .ctl { min-width: 0; max-width: 100%; }
  .ctl select { min-width: 0; max-width: 100%; }
  .period { flex-wrap: wrap; }
}
</style>
