<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import WalletsTab from '@/components/config/WalletsTab.vue';
import AddressBookTab from '@/components/config/AddressBookTab.vue';
import RulesTab from '@/components/config/RulesTab.vue';
import CategoriesTab from '@/components/config/CategoriesTab.vue';
import BackupTab from '@/components/config/BackupTab.vue';
import ProfileTab from '@/components/config/ProfileTab.vue';
import LogsTab from '@/components/config/LogsTab.vue';

type Tab = 'profile' | 'wallets' | 'address-book' | 'rules' | 'categories' | 'backup' | 'logs';

const route = useRoute();
const router = useRouter();

const VALID_TABS: ReadonlyArray<Tab> = [
  'profile',
  'wallets',
  'address-book',
  'rules',
  'categories',
  'backup',
  'logs',
];

function readTabFromQuery(): Tab {
  const q = route.query['tab'];
  if (typeof q === 'string' && (VALID_TABS as readonly string[]).includes(q)) return q as Tab;
  return 'wallets';
}

const tab = ref<Tab>(readTabFromQuery());

// Deep-link support: `/configuration?tab=profile` opens that tab directly,
// and switching tabs in the UI updates the URL so the back button works.
watch(
  () => route.query['tab'],
  () => {
    const next = readTabFromQuery();
    if (next !== tab.value) tab.value = next;
  },
);
watch(tab, (next) => {
  if (route.query['tab'] !== next) {
    void router.replace({ query: { ...route.query, tab: next } });
  }
});

onMounted(() => {
  // If the URL came in without ?tab=, normalise it so back/forward and
  // copy-link both reflect the actual current tab.
  if (typeof route.query['tab'] !== 'string') {
    void router.replace({ query: { ...route.query, tab: tab.value } });
  }
});

const tabs: Array<{ key: Tab; label: string }> = [
  { key: 'profile', label: 'Profile' },
  { key: 'wallets', label: 'Wallets' },
  { key: 'address-book', label: 'Address Book' },
  { key: 'rules', label: 'Rules' },
  { key: 'categories', label: 'Categories' },
  { key: 'backup', label: 'Backup & Security' },
  { key: 'logs', label: 'Activity Log' },
];
</script>

<template>
  <section class="view">
    <header class="bar">
      <h1>Settings</h1>
      <p class="subtitle">Profile, wallets, contacts, display rules and categories.</p>
    </header>

    <nav class="tabs">
      <button
        v-for="t in tabs"
        :key="t.key"
        :class="{ active: tab === t.key }"
        @click="tab = t.key"
      >
        {{ t.label }}
      </button>
    </nav>

    <div class="panel">
      <ProfileTab v-if="tab === 'profile'" />
      <WalletsTab v-else-if="tab === 'wallets'" />
      <AddressBookTab v-else-if="tab === 'address-book'" />
      <RulesTab v-else-if="tab === 'rules'" />
      <CategoriesTab v-else-if="tab === 'categories'" />
      <BackupTab v-else-if="tab === 'backup'" />
      <LogsTab v-else-if="tab === 'logs'" />
    </div>
  </section>
</template>

<style scoped>
.view {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 16px;
}
.view > * {
  min-width: 0;
}
.bar h1 {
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
.tabs {
  display: flex;
  gap: 4px;
  padding: 4px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--color-bg-elev);
  width: fit-content;
  max-width: 100%;
  overflow-x: auto; /* tab pills scroll on a phone instead of overflowing */
  scrollbar-width: none;
}
.tabs::-webkit-scrollbar { display: none; }
.tabs button { flex-shrink: 0; white-space: nowrap; }
.tabs button {
  background: transparent;
  border: 0;
  padding: 7px 14px;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-fg-muted);
  border-radius: 6px;
  cursor: pointer;
  transition: color 120ms, background-color 120ms;
}
.tabs button:hover {
  color: var(--color-fg);
}
.tabs button.active {
  color: var(--color-fg);
  background: var(--color-surface-2);
}
/* Every tab component roots in `.tab` (a grid); cap its column so a wide data
   table can't drag the settings page wider than the phone. Tables inside still
   scroll within their own card. */
.panel :deep(.tab) {
  min-width: 0;
  grid-template-columns: minmax(0, 1fr);
}
.panel :deep(.tab) > * {
  min-width: 0;
}
/* Data-table wrapper divs inside any tab scroll horizontally rather than widening
   the settings page on a phone. (Not the <table> itself — display:block there
   would break table layout / colspan.) */
.panel :deep(.wlist),
.panel :deep(.rules-table),
.panel :deep(.table-scroll) {
  max-width: 100%;
  overflow-x: auto;
}
.panel {
  min-width: 0;
  /* Any tab whose content is still wider than a phone (data tables) scrolls
     within the panel instead of widening the page. */
  overflow-x: auto;
  border: 1px solid var(--color-border);
  border-radius: 12px;
  background: var(--color-bg-elev);
  padding: 20px 22px;
  box-shadow: var(--shadow-card);
}
</style>
