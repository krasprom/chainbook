<script setup lang="ts">
import { isKnownWalletFilter, walletOptions } from '@/lib/wallet-roles';
import { computed, onMounted, ref, watch } from 'vue';
import { useTransfersStore } from '@/stores/transfers';
import { useAuthStore } from '@/stores/auth';
import { useWallets } from '@/composables/useWallets';
import { useSyncStatus } from '@/composables/useSyncStatus';
import TransferTable from '@/components/transfers/TransferTable.vue';
import TransferFilters from '@/components/transfers/TransferFilters.vue';
import TransferPagination from '@/components/transfers/TransferPagination.vue';
import TransferAddModal from '@/components/transfers/TransferAddModal.vue';
import TransfersEmptyState from '@/components/transfers/TransfersEmptyState.vue';
import ContactSelect from '@/components/common/ContactSelect.vue';
import { useContacts } from '@/composables/useContacts';
import { useIsMobile } from '@/composables/useMediaQuery';
import LoadingOverlay from '@/components/common/LoadingOverlay.vue';
import { api } from '@/api/client';

const store = useTransfersStore();
const auth = useAuthStore();
const { wallets, loading: walletsLoading, fetchAll, syncOne } = useWallets();
const { anySyncing } = useSyncStatus();
const { contacts, fetchAll: fetchContacts } = useContacts();
const isMobile = useIsMobile();
const showAdd = ref(false);

// Phone table detail level: compact (4 columns, no h-scroll) vs full ledger.
// Desktop always renders full. Choice persists.
const TABLE_VIEW_KEY = 'chainbook.transfers.tableView';
const tableView = ref<'compact' | 'full'>((() => {
  try { return localStorage.getItem(TABLE_VIEW_KEY) === 'full' ? 'full' : 'compact'; } catch { return 'compact'; }
})());
function setTableView(v: 'compact' | 'full'): void {
  tableView.value = v;
  try { localStorage.setItem(TABLE_VIEW_KEY, v); } catch { /* silent */ }
}

// True only after the first wallets fetch completed and the user truly has
// none — that's the "fresh account" state where we hide the table machinery
// and show an onboarding hero instead.
const showOnboarding = computed(() => !walletsLoading.value && wallets.value.length === 0);

// First-sync state: the user already added a wallet but the backend is
// still pulling its history, so the table is genuinely empty. Without
// this state the page reads as broken ("I added a wallet, why is it
// empty?") — Placebo bias: visible progress > silent blank.
const showFirstSync = computed(
  () => !showOnboarding.value && store.total === 0 && !store.loading && anySyncing.value,
);

// Freshness hint: are there on-chain transactions newer than the loaded
// ledger? Checked once on mount and after each sync — NOT polled. The
// backend caps cost further (limit-1 signature probe, 60s cache per
// wallet), so this stays a handful of RPC calls per visit.
const staleCount = ref(0);
async function checkFreshness(): Promise<void> {
  if (wallets.value.length === 0) {
    staleCount.value = 0;
    return;
  }
  try {
    const res = await api.get<{ wallets: { walletId: string; stale: boolean }[] }>(
      '/api/sync/freshness',
    );
    staleCount.value = res.wallets.filter((w) => w.stale).length;
  } catch {
    // Hint only — a failed probe must never surface as an error.
  }
}
const syncTitle = computed(() =>
  staleCount.value > 0
    ? 'New on-chain activity found — the loaded data is behind. Sync now.'
    : 'Sync all wallets',
);

// When sync finishes, reload the page so transfers show up without a
// manual refresh.
watch(anySyncing, (now, prev) => {
  if (prev === true && now === false && wallets.value.length > 0) {
    void store.fetchPage();
    void checkFreshness();
  }
});

// Always land with a concrete wallet selected — an empty "All wallets"
// default on a single-wallet account just shows blank until sync lands,
// which reads as broken. If the user manually picked "All" later, that
// choice is fine; we only override empty or stale values.
function ensureWalletSelected(): boolean {
  if (wallets.value.length === 0) return false;
  const current = store.filters.walletId;
  const isValid = isKnownWalletFilter(wallets.value, current);
  if (!isValid) {
    // Mutating filters triggers the store's watcher, which calls fetchPage.
    store.filters.walletId = walletOptions(wallets.value)[0]?.key ?? wallets.value[0]!.id;
    return true;
  }
  return false;
}

onMounted(async () => {
  await Promise.all([fetchAll(), fetchContacts()]);
  if (wallets.value.length === 0) return;
  void checkFreshness();
  const set = ensureWalletSelected();
  if (!set) await store.fetchPage();
});

// The view often mounts while the user is still in the OnboardingWizard
// (the wizard is overlaid by AppLayout, the TransfersView is already
// behind it). When wallets transition 0 → 1, run the same selection so
// the user doesn't land on a blank "All wallets" page. Any change in
// wallet count also re-checks freshness so a removed wallet stops
// counting toward the red hint (staleCount lives in this component, which
// AppLayout's per-user reset doesn't reach).
watch(
  () => wallets.value.length,
  (now, prev) => {
    if (now === 0) {
      staleCount.value = 0;
      return;
    }
    if (prev === 0 && now > 0) ensureWalletSelected();
    void checkFreshness();
  },
);

// staleCount is component-local — AppLayout's account-switch reset doesn't
// touch it, so clear it ourselves when the signed-in user changes to avoid
// the previous account's red state bleeding through on a same-route switch.
watch(
  () => auth.user?.id,
  () => {
    staleCount.value = 0;
  },
);

async function syncAll(): Promise<void> {
  for (const w of wallets.value) await syncOne(w.id);
  setTimeout(() => store.fetchPage(), 1000);
}

function fmtAmount(s: string): string {
  const n = Number(s);
  if (!isFinite(n)) return s;
  const sign = n > 0 ? '+' : n < 0 ? '−' : '';
  const abs = Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 6 });
  return sign + abs;
}
function fmtUsd(n: number): string {
  if (!isFinite(n)) return '—';
  const sign = n > 0 ? '+' : n < 0 ? '−' : '';
  const abs = Math.abs(n).toLocaleString('en-US', {
    style: 'currency', currency: 'USD', maximumFractionDigits: 2,
  });
  return sign + abs;
}
</script>

<template>
  <section class="view">
    <header class="bar">
      <div class="title-block">
        <h1>Transfers</h1>
        <p class="subtitle">All movement across your tracked wallets, in one ledger.</p>
      </div>
      <!-- Desktop: search, contacts and the two icon-only action buttons in
           one row opposite the title. -->
      <div v-if="!showOnboarding && !isMobile" class="actions">
        <input
          v-model="store.filters.search"
          class="search"
          placeholder="Search signature or address…"
        />
        <ContactSelect
          :contacts="contacts"
          :model-value="store.filters.contactAddress"
          @update:model-value="(v) => store.filters.contactAddress = v"
        />
        <button
          class="ghost icon-btn"
          :class="{ stale: staleCount > 0 }"
          :disabled="wallets.length === 0"
          :title="syncTitle"
          aria-label="Sync all wallets"
          @click="syncAll"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="23 4 23 10 17 10" />
            <polyline points="1 20 1 14 7 14" />
            <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
          </svg>
        </button>
        <button
          class="ghost icon-btn"
          title="Add manual transfer"
          aria-label="Add manual transfer"
          @click="showAdd = true"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        </button>
      </div>

      <!-- Phone: icon-only actions opposite the title, search + contacts on
           their own row below. -->
      <template v-if="!showOnboarding && isMobile">
        <div class="title-actions">
          <button
            class="ghost icon-btn"
            :class="{ stale: staleCount > 0 }"
            :disabled="wallets.length === 0"
            :title="syncTitle"
            aria-label="Sync all wallets"
            @click="syncAll"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="23 4 23 10 17 10" />
              <polyline points="1 20 1 14 7 14" />
              <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
            </svg>
          </button>
          <button
            class="ghost icon-btn"
            title="Add manual transfer"
            aria-label="Add manual transfer"
            @click="showAdd = true"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
        </div>
        <div class="actions mobile-search">
          <input
            v-model="store.filters.search"
            class="search"
            placeholder="Search signature or address…"
          />
          <ContactSelect
            :contacts="contacts"
            :model-value="store.filters.contactAddress"
            @update:model-value="(v) => store.filters.contactAddress = v"
          />
        </div>
      </template>
    </header>

    <TransfersEmptyState v-if="showOnboarding" />

    <div v-else-if="showFirstSync" class="first-sync">
      <span class="spinner" aria-hidden="true"></span>
      <div class="first-sync-text">
        <strong>Pulling your first batch of transfers…</strong>
        <span>This usually takes 30 seconds. The page will update automatically when they land.</span>
      </div>
    </div>

    <template v-else>
      <TransferFilters :wallets="wallets" />

      <!-- Phone: switch between the 4-column compact table and the full
           ledger (which scrolls sideways inside its card). -->
      <div v-if="isMobile" class="table-tools">
        <div class="seg" role="tablist" aria-label="Table detail">
          <button
            type="button"
            :class="{ active: tableView === 'compact' }"
            @click="setTableView('compact')"
          >Compact</button>
          <button
            type="button"
            :class="{ active: tableView === 'full' }"
            @click="setTableView('full')"
          >Full</button>
        </div>
      </div>

      <!-- Wrap the table in a relative-positioned shell so the loader can
           sit on top of the existing rows instead of pushing them down. -->
      <div class="table-wrap">
        <TransferTable :compact="isMobile && tableView === 'compact'" />
        <LoadingOverlay :active="store.loading" />
      </div>

      <!-- Sum-of-everything-filtered footer — shown whenever a single asset
           is selected (with or without contact filter). Without a mint
           filter the sum would mix different tokens and is suppressed
           server-side. -->
      <div v-if="store.totals" class="totals">
        <span class="totals-label">Sum across {{ store.total }} {{ store.total === 1 ? 'transfer' : 'transfers' }}</span>
        <span class="totals-amount mono" :class="{ pos: Number(store.totals.amount) > 0, neg: Number(store.totals.amount) < 0 }">
          {{ fmtAmount(store.totals.amount) }} <span class="sym">{{ store.totals.symbol ?? '—' }}</span>
        </span>
        <span class="totals-usd mono" :class="{ pos: store.totals.valueUsd > 0, neg: store.totals.valueUsd < 0 }">
          {{ fmtUsd(store.totals.valueUsd) }}
        </span>
      </div>

      <TransferPagination v-if="store.total > 0" />

      <TransferAddModal :wallets="wallets" :open="showAdd" @close="showAdd = false" />
    </template>
  </section>
</template>

<style scoped>
.view {
  display: grid;
  /* Single column capped at the container width — an implicit `auto` track would
     grow to the ledger table's max-content and drag the filters wide with it. */
  grid-template-columns: minmax(0, 1fr);
  gap: 18px;
}
.view > * {
  min-width: 0;
}
.first-sync {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 18px 20px;
  border: 1px solid var(--color-border);
  border-radius: 12px;
  background: var(--color-bg-elev);
  box-shadow: var(--shadow-card);
}
.first-sync-text {
  display: grid;
  gap: 2px;
  font-size: 13px;
  color: var(--color-fg);
}
.first-sync-text span {
  font-size: 12px;
  color: var(--color-fg-muted);
}
.first-sync .spinner {
  display: inline-block;
  width: 18px;
  height: 18px;
  border: 2px solid var(--color-border-strong);
  border-top-color: var(--color-accent);
  border-radius: 50%;
  animation: first-sync-spin 0.7s linear infinite;
  flex-shrink: 0;
}
@keyframes first-sync-spin { to { transform: rotate(360deg); } }
.bar {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
  flex-wrap: wrap;
}
.title-block h1 {
  margin: 0;
  font-size: 28px;
  font-weight: 500;
  letter-spacing: -0.01em;
}
.subtitle {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--color-fg-muted);
}
.actions {
  display: flex;
  gap: 8px;
  align-items: center;
  /* Icon-only buttons keep the row short — never wrap; search shrinks. */
  flex-wrap: nowrap;
}
.actions > * {
  min-width: 0;
}
/* The contact select keeps its natural width; only the search shrinks. */
.actions > :nth-child(2) {
  flex: 0 0 auto;
}
.search {
  /* Grow to fill the row on desktop instead of a fixed 280px; shrinkable. */
  flex: 1 1 220px;
  min-width: 0;
  height: var(--control-h, 32px);
  padding: 0 12px;
  font-size: 13px;
  box-sizing: border-box;
}

/* ── Phone-only header pieces (these classes exist only in the mobile
   branch of the template): icon buttons opposite the title, search +
   contact select sharing the row below. ─────────────────────────────── */
.title-actions {
  display: flex;
  gap: 8px;
  align-items: center;
  order: 2;
  margin-left: auto;
}
/* .ghost.icon-btn beats plain .ghost (declared later) on specificity —
   otherwise its 0 14px padding squeezes the icon out of the 32px square. */
.ghost.icon-btn {
  width: var(--control-h, 32px);
  padding: 0;
  justify-content: center;
  flex-shrink: 0;
}
/* Freshness hint: on-chain has newer activity than the loaded ledger. */
.ghost.icon-btn.stale {
  border-color: var(--color-danger);
  color: var(--color-danger);
  background: var(--color-danger-soft);
}
.actions.mobile-search {
  order: 3;
  flex-basis: 100%;
  /* Search shrinks instead of the contact select wrapping under it. */
  flex-wrap: nowrap;
}
.mobile-search .search {
  flex: 1 1 0;
}
.mobile-search > :nth-child(2) {
  flex: 0 1 auto;
}
/* Keep the icon buttons on the title line even with a long subtitle. */
.bar:has(.title-actions) .title-block {
  flex: 1 1 0;
  min-width: 0;
}
.totals {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 12px 16px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  font-size: 13px;
}
.totals-label {
  color: var(--color-fg-muted);
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  font-weight: 600;
}
.totals-amount,
.totals-usd {
  font-size: 14px;
  font-weight: 500;
  color: var(--color-fg);
}
.totals-amount .sym {
  color: var(--color-fg-muted);
  font-size: 12px;
  margin-left: 2px;
  font-weight: 400;
}
.totals-usd { margin-left: auto; }
.totals .pos { color: var(--color-success); }
.totals .neg { color: var(--color-danger); }
.ghost {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: var(--control-h, 32px);
  padding: 0 14px;
  box-sizing: border-box;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 500;
  background: var(--color-bg-elev);
  color: var(--color-fg);
  border: 1px solid var(--color-border);
  cursor: pointer;
  transition: background-color 120ms, color 120ms, border-color 120ms;
}
.ghost:hover:not(:disabled) {
  border-color: var(--color-border-strong);
  background: var(--color-surface);
}
.ghost:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
/* Phone-only segmented toggle for the table detail level — same look as
   the chart controls in HoldingsChart. */
.table-tools {
  display: flex;
  justify-content: flex-end;
}
.seg {
  display: inline-flex;
  height: 28px;
  border: 1px solid var(--color-border);
  border-radius: 7px;
  overflow: hidden;
  background: var(--color-bg);
}
.seg button {
  height: 100%;
  padding: 0 12px;
  border: 0;
  background: transparent;
  font-size: 11px;
  font-weight: 500;
  color: var(--color-fg-muted);
  cursor: pointer;
  white-space: nowrap;
}
.seg button + button { border-left: 1px solid var(--color-border); }
.seg button.active { background: var(--color-accent); color: var(--color-on-accent); }
.seg button:not(.active):hover { background: var(--color-surface-2); color: var(--color-fg); }

/* Anchors the LoadingOverlay over the table without affecting its
 * natural height. min-height keeps something visible on first load. */
.table-wrap {
  position: relative;
  min-width: 0;
  min-height: 120px;
}
</style>
