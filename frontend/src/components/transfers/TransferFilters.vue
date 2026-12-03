<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useTransfersStore } from '@/stores/transfers';
import { useDashboardStore } from '@/stores/dashboard';
import type { Wallet } from '@/types/api';
import TypeMultiSelect from '@/components/common/TypeMultiSelect.vue';
import DateRangePicker from '@/components/common/DateRangePicker.vue';
import AssetSelect from '@/components/common/AssetSelect.vue';
import CategoryFilter from '@/components/transfers/CategoryFilter.vue';
import { optionSuffix, walletOptions } from '@/lib/wallet-roles';
import { useLabelCrypto } from '@/composables/useLabelCrypto';
import { useIsMobile } from '@/composables/useMediaQuery';

const props = defineProps<{ wallets: Wallet[] }>();
const options = computed(() => walletOptions(props.wallets));

const lc = useLabelCrypto();

const store = useTransfersStore();
// Dashboard store also holds the user's holdings + historicalMints — the
// same data the AssetSelect needs to populate its groups. Load on mount
// regardless of cache (a previous attempt may have errored or been aborted
// — e.g. by AppLayout's auth-user-id watcher mid-flight on a fresh page
// reload — leaving holdings null forever; refetching is cheap and the
// existing per-endpoint abort + the singleton store make double-fires safe).
const dashboard = useDashboardStore();

function ensureHoldings(): void {
  if (dashboard.loading.holdings) return;
  if (dashboard.holdings && !dashboard.error.holdings) return;
  void dashboard.loadHoldings();
}

// ─── Mobile-only "More filters" disclosure ─────────────────────────────────
// The desktop layout is untouched: every filter stays visible. On a phone
// only the scope filters (Direction / Wallet / Type / Date) show; the rest
// collapses behind this toggle.
const isMobile = useIsMobile();

const advancedCount = computed(() => {
  const f = store.filters;
  let n = 0;
  if (f.mint) n += 1;
  if (f.categoryIds.length > 0) n += 1;
  if (f.visible) n += 1;
  if (f.amountFrom) n += 1;
  if (f.amountTo) n += 1;
  // Hide-toggles count only when they deviate from their defaults.
  if (!f.antiSpam) n += 1;
  if (!f.hideBlocked) n += 1;
  if (!f.hideRentOverhead) n += 1;
  if (!f.hideFee) n += 1;
  if (f.hideSwap) n += 1;
  return n;
});

// Always starts closed — no persistence; the badge signals active hidden
// filters well enough.
const moreOpen = ref(false);

function toggleMore(): void {
  moreOpen.value = !moreOpen.value;
}

// Desktop renders the AssetSelect immediately; on a phone it's hidden until
// the disclosure opens, so holdings load lazily there (saves a Helius
// /balances call for users who never expand it).
watch(moreOpen, (open) => { if (open) ensureHoldings(); });
watch(isMobile, (mobile) => { if (!mobile) ensureHoldings(); });

onMounted(() => {
  if (!isMobile.value || moreOpen.value) ensureHoldings();
});

// One-shot recovery: if the first attempt errored, retry exactly once.
// Without this, an empty AssetSelect stays empty for the whole session —
// user reloads the page, races a transient 5xx / abort, dropdown blank
// until the next navigation. Bounded so a hard-down backend doesn't get
// hammered.
const retried = ref(false);
watch(
  () => dashboard.error.holdings,
  (err) => {
    if (err && !retried.value && !dashboard.holdings && !dashboard.loading.holdings) {
      retried.value = true;
      void dashboard.loadHoldings();
    }
  },
);
</script>

<template>
  <!-- Desktop: the original two-row layout, every filter visible. -->
  <section v-if="!isMobile" class="filters">
    <!-- Row 1: structural filters that change scope. -->
    <div class="row d1">
      <label class="field">
        <span class="lbl">Direction</span>
        <select v-model="store.filters.direction">
          <option value="">Any</option>
          <option value="in">In</option>
          <option value="out">Out</option>
        </select>
      </label>

      <label class="field">
        <span class="lbl">Wallet</span>
        <select v-model="store.filters.walletId">
          <option value="">All wallets</option>
          <option v-for="o in options" :key="o.key" :value="o.key">
            {{ o.label ? lc.displayLabel(o.label, o.address) : `${o.address.slice(0, 6)}…` }}{{ optionSuffix(o) ? ` · ${optionSuffix(o)}` : '' }}
          </option>
        </select>
      </label>

      <label class="field">
        <span class="lbl">Asset</span>
        <AssetSelect
          :holdings="dashboard.holdings?.holdings ?? []"
          :historical-mints="dashboard.holdings?.historicalMints ?? []"
          :model-value="store.filters.mint"
          allow-empty
          empty-label="All assets"
          @update:model-value="(v: string) => store.filters.mint = v"
        />
      </label>

      <label class="field">
        <span class="lbl">Type</span>
        <TypeMultiSelect v-model="store.filters.types" />
      </label>

      <label class="field grow">
        <span class="lbl">Category</span>
        <CategoryFilter v-model="store.filters.categoryIds" />
      </label>

      <label class="field">
        <span class="lbl">Visibility</span>
        <select v-model="store.filters.visible">
          <option value="">All</option>
          <option value="true">Visible</option>
          <option value="false">Hidden</option>
        </select>
      </label>
    </div>

    <!-- Row 2: ranges + reset. -->
    <div class="row d2">
      <label class="field">
        <span class="lbl">Date</span>
        <DateRangePicker
          :from="store.filters.dateFrom"
          :to="store.filters.dateTo"
          @update:from="store.filters.dateFrom = $event"
          @update:to="store.filters.dateTo = $event"
        />
      </label>

      <div class="field amount">
        <span class="lbl">Amount</span>
        <div class="range">
          <input
            v-model="store.filters.amountFrom"
            type="number"
            min="0"
            inputmode="decimal"
            placeholder="min"
            aria-label="Amount from"
          />
          <span class="sep">–</span>
          <input
            v-model="store.filters.amountTo"
            type="number"
            min="0"
            inputmode="decimal"
            placeholder="max"
            aria-label="Amount to"
          />
        </div>
      </div>

      <!-- Single "Hide" group bundles every visibility toggle. Each toggle
           name is the noun being hidden; the verb lives in the group label. -->
      <div class="field hide-group">
        <span class="lbl">Hide</span>
        <div class="toggles">
          <label class="toggle">
            <input v-model="store.filters.antiSpam" type="checkbox" />
            <span class="track"><span class="thumb"></span></span>
            Spoofing
          </label>
          <label class="toggle">
            <input v-model="store.filters.hideBlocked" type="checkbox" />
            <span class="track"><span class="thumb"></span></span>
            Blocked
          </label>
          <label class="toggle">
            <input v-model="store.filters.hideFee" type="checkbox" />
            <span class="track"><span class="thumb"></span></span>
            Fees
          </label>
          <label class="toggle">
            <input v-model="store.filters.hideSwap" type="checkbox" />
            <span class="track"><span class="thumb"></span></span>
            Swaps
          </label>
          <label class="toggle">
            <input v-model="store.filters.hideRentOverhead" type="checkbox" />
            <span class="track"><span class="thumb"></span></span>
            System
          </label>
        </div>
      </div>

      <button class="reset" type="button" @click="store.resetFilters()">Reset filters</button>
    </div>
  </section>

  <!-- Phone: scope filters two-per-row, the rest behind "More filters". -->
  <section v-else class="filters">
    <div class="row primary">
      <label class="field">
        <span class="lbl">Direction</span>
        <select v-model="store.filters.direction">
          <option value="">Any</option>
          <option value="in">In</option>
          <option value="out">Out</option>
        </select>
      </label>

      <label class="field">
        <span class="lbl">Wallet</span>
        <select v-model="store.filters.walletId">
          <option value="">All wallets</option>
          <option v-for="o in options" :key="o.key" :value="o.key">
            {{ o.label ? lc.displayLabel(o.label, o.address) : `${o.address.slice(0, 6)}…` }}{{ optionSuffix(o) ? ` · ${optionSuffix(o)}` : '' }}
          </option>
        </select>
      </label>

      <label class="field">
        <span class="lbl">Type</span>
        <TypeMultiSelect v-model="store.filters.types" />
      </label>

      <label class="field">
        <span class="lbl">Date</span>
        <DateRangePicker
          :from="store.filters.dateFrom"
          :to="store.filters.dateTo"
          @update:from="store.filters.dateFrom = $event"
          @update:to="store.filters.dateTo = $event"
        />
      </label>
    </div>

    <div class="more-bar">
      <button
        class="more-toggle"
        type="button"
        :aria-expanded="moreOpen"
        @click="toggleMore"
      >
        <span class="chev" :class="{ open: moreOpen }" aria-hidden="true">▸</span>
        More filters
        <span v-if="advancedCount > 0" class="badge">{{ advancedCount }}</span>
      </button>
      <button class="reset" type="button" @click="store.resetFilters()">Reset filters</button>
    </div>

    <div v-show="moreOpen" class="advanced">
      <div class="row adv">
        <label class="field">
          <span class="lbl">Asset</span>
          <AssetSelect
            :holdings="dashboard.holdings?.holdings ?? []"
            :historical-mints="dashboard.holdings?.historicalMints ?? []"
            :model-value="store.filters.mint"
            allow-empty
            empty-label="All assets"
            @update:model-value="(v: string) => store.filters.mint = v"
          />
        </label>

        <label class="field grow">
          <span class="lbl">Category</span>
          <CategoryFilter v-model="store.filters.categoryIds" />
        </label>

        <label class="field">
          <span class="lbl">Visibility</span>
          <select v-model="store.filters.visible">
            <option value="">All</option>
            <option value="true">Visible</option>
            <option value="false">Hidden</option>
          </select>
        </label>

        <div class="field amount">
          <span class="lbl">Amount</span>
          <div class="range">
            <input
              v-model="store.filters.amountFrom"
              type="number"
              min="0"
              inputmode="decimal"
              placeholder="min"
              aria-label="Amount from"
            />
            <span class="sep">–</span>
            <input
              v-model="store.filters.amountTo"
              type="number"
              min="0"
              inputmode="decimal"
              placeholder="max"
              aria-label="Amount to"
            />
          </div>
        </div>

        <div class="field hide-group">
          <span class="lbl">Hide</span>
          <div class="toggles">
            <label class="toggle">
              <input v-model="store.filters.antiSpam" type="checkbox" />
              <span class="track"><span class="thumb"></span></span>
              Spoofing
            </label>
            <label class="toggle">
              <input v-model="store.filters.hideBlocked" type="checkbox" />
              <span class="track"><span class="thumb"></span></span>
              Blocked
            </label>
            <label class="toggle">
              <input v-model="store.filters.hideFee" type="checkbox" />
              <span class="track"><span class="thumb"></span></span>
              Fees
            </label>
            <label class="toggle">
              <input v-model="store.filters.hideSwap" type="checkbox" />
              <span class="track"><span class="thumb"></span></span>
              Swaps
            </label>
            <label class="toggle">
              <input v-model="store.filters.hideRentOverhead" type="checkbox" />
              <span class="track"><span class="thumb"></span></span>
              System
            </label>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.filters {
  display: grid;
  gap: 10px;
  padding: 14px 16px;
  outline: 1px solid var(--color-border);
  border-radius: 14px;
  background: var(--card-inner);
}
.row {
  display: grid;
  gap: 10px;
  align-items: end;
}
/* ── Desktop rows (unchanged original layout) ──────────────────────────
 * Row 1: Direction | Wallet | Asset | Type | Category | Visibility.
 * Each gets a sensible min-width, then shares any extra container
 * width in proportion to its fr weight. Asset and Category get the
 * largest weights (chip / multi-select content). */
.row.d1 {
  grid-template-columns:
    minmax(110px, 0.8fr)   /* Direction */
    minmax(150px, 1fr)     /* Wallet */
    minmax(190px, 1.4fr)   /* Asset (chip with logo + symbol + mint tail) */
    minmax(170px, 1.2fr)   /* Type (multi-select) */
    minmax(200px, 1.6fr)   /* Category (multi-select, can have many leaves) */
    minmax(110px, 0.8fr);  /* Visibility */
}
/* Row 2: Date | Amount | toggles fill the middle | Reset on the right. */
.row.d2 {
  grid-template-columns: 200px 200px minmax(0, 1fr) auto;
}
@media (max-width: 880px) {
  .row.d1,
  .row.d2 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

/* ── Phone rows (the mobile branch renders only below 720px) ─────────── */
.row.primary,
.row.adv {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
/* Five switches need the full row. */
.row.adv .hide-group { grid-column: 1 / -1; }
/* Asset dropdown fills its column like the native selects next to it. */
.row.adv .field :deep(.ams-root) { width: 100%; }
.row.adv .field :deep(.ams-root .trigger) { width: 100%; }
.row.adv .field :deep(.ams-root .trigger > svg:last-child) { margin-left: auto; }
/* Hide toggles in a tidy 3-column grid — columns align vertically
   (Spoofing/Swaps, Blocked/System, Fees) instead of ragged rows. */
.row.adv .toggles {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px 8px;
}
.advanced { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }

.field {
  display: grid;
  gap: 5px;
  min-width: 0;
}
.field.grow { min-width: 0; }
.lbl {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-fg-faint);
  font-weight: 600;
}
select,
.amount input {
  /* Inherit global font-size (13px) so native select matches the
     custom dropdown triggers visually. Just force full-row width. */
  width: 100%;
  box-sizing: border-box;
}

/* Compact amount range — two short numeric inputs with an em-dash. */
.amount .range {
  display: grid;
  grid-template-columns: 1fr 14px 1fr;
  align-items: center;
  gap: 6px;
}
.amount .range input {
  width: 100%;
}
/* Hide native spinners — they crowd the small input. */
.amount .range input::-webkit-outer-spin-button,
.amount .range input::-webkit-inner-spin-button {
  -webkit-appearance: none;
  margin: 0;
}
.amount .range input { -moz-appearance: textfield; }
.amount .sep {
  text-align: center;
  color: var(--color-fg-faint);
  font-size: 12px;
}

.reset {
  align-self: end;
  justify-self: end;
  padding: 7px 14px;
  border-radius: 6px;
  background: transparent;
  color: var(--color-fg-muted);
  border: 1px solid var(--color-border);
  font-size: 12px;
  cursor: pointer;
  transition: color 120ms, border-color 120ms;
  height: max-content;
}
.reset:hover {
  color: var(--color-fg);
  border-color: var(--color-border-strong);
}

/* Disclosure row — quiet text toggle on the left, reset on the right. */
.more-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.more-toggle {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 6px 4px 2px;
  border: 0;
  background: transparent;
  color: var(--color-fg-muted);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: color 120ms;
}
.more-toggle:hover { color: var(--color-fg); }
.chev {
  display: inline-block;
  font-size: 15px;
  line-height: 1;
  transition: transform 120ms;
}
.chev.open { transform: rotate(90deg); }
.badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--color-accent);
  color: var(--color-on-accent, #fff);
  font-size: 10px;
  font-weight: 600;
}

/* "Hide" group — single field with the verb in the label and per-noun
 * toggles inside. Wraps gracefully on narrow viewports. */
.hide-group { min-width: 0; }
.toggles {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 14px;
  min-height: var(--control-h);
  min-width: 0;
}
.toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  font-size: 12px;
  color: var(--color-fg);
}
.toggle input {
  position: absolute;
  opacity: 0;
  pointer-events: none;
}
.track {
  position: relative;
  width: 30px;
  height: 18px;
  background: var(--color-border);
  border-radius: 999px;
  transition: background-color 160ms;
  flex-shrink: 0;
}
.thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  background: var(--color-bg-elev);
  border-radius: 50%;
  box-shadow: 0 1px 2px rgba(60, 50, 40, 0.2);
  transition: transform 160ms;
}
.toggle input:checked + .track {
  background: var(--color-accent);
}
.toggle input:checked + .track .thumb {
  transform: translateX(12px);
}
</style>
