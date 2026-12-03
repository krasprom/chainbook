<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { RouterView } from 'vue-router';
import AppHeader from './AppHeader.vue';
import AppFooter from './AppFooter.vue';
import OnboardingWizard from '@/components/onboarding/OnboardingWizard.vue';
import UnlockLabelsBanner from '@/components/common/UnlockLabelsBanner.vue';
import { useAuthStore } from '@/stores/auth';
import { useWallets } from '@/composables/useWallets';
import { useSyncStatus } from '@/composables/useSyncStatus';
import { useReportFilters } from '@/composables/useReportFilters';
import { useCategoriesStore } from '@/stores/categories';
import { useDashboardStore } from '@/stores/dashboard';
import { useLabelCrypto } from '@/composables/useLabelCrypto';
import { useValidatorScans } from '@/modules/validators/useValidatorScans';

const auth = useAuthStore();
const { wallets, loading: walletsLoading, fetchAll, reset: resetWallets } = useWallets();
const { reset: resetSync } = useSyncStatus();
const { reset: resetValidatorScans } = useValidatorScans();
const { resetReportFilters } = useReportFilters();
const categories = useCategoriesStore();
const dashboard = useDashboardStore();
const labelCrypto = useLabelCrypto();

// Per-account dismissal: keep the wizard from popping up after the user has
// chosen "I'll do it later". Keyed by user id so different accounts on the
// same browser don't interfere.
const dismissed = ref(false);
const dismissKey = computed(() =>
  auth.user ? `chainbook.onboarding.dismissed.${auth.user.id}` : null,
);

function readDismissed(): void {
  dismissed.value = dismissKey.value
    ? localStorage.getItem(dismissKey.value) === '1'
    : false;
}

function persistDismissed(): void {
  if (dismissKey.value) localStorage.setItem(dismissKey.value, '1');
  dismissed.value = true;
}

const showOnboarding = computed(
  () =>
    auth.isAuthenticated &&
    !walletsLoading.value &&
    wallets.value.length === 0 &&
    !dismissed.value,
);

onMounted(async () => {
  void auth.refreshMe().catch(() => { /* offline / 401 handled by api client */ });
  readDismissed();
  if (auth.user?.id) await labelCrypto.init(auth.user.id);
  if (auth.isAuthenticated) await fetchAll();
});

// React to login/logout transitions so the wizard reappears for the next
// authenticated session if needed.
watch(
  () => auth.user?.id ?? null,
  async (id) => {
    // Dump every per-user cached store so the next user sees their own
    // data instead of leftovers from the previous session. Categories
    // live in Postgres tied to user_id so this is just a UI refresh —
    // the popovers will refetch lazily when they reopen.
    categories.reset();
    dashboard.reset();
    resetWallets();
    resetSync();
    resetValidatorScans();
    resetReportFilters();
    // Wipe the previous user's DEK before adopting the next account, or
    // user A's decryption key leaks to user B in the same browser. On
    // logout (id === null) this just clears and stops at the guard below.
    labelCrypto.clear();
    readDismissed();
    if (id) await labelCrypto.init(id);
    if (id) await fetchAll();
  },
);
</script>

<template>
  <div class="layout">
    <AppHeader />
    <main class="content">
      <UnlockLabelsBanner />
      <RouterView />
    </main>
    <OnboardingWizard
      v-if="showOnboarding"
      @skipped="persistDismissed"
    />
    <AppFooter />
  </div>
</template>

<style scoped>
.layout {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
}
.content {
  flex: 1;
  width: 100%;
  min-width: 0;
  max-width: 1240px;
  margin: 0 auto;
  padding: 28px 32px 64px;
  /* Belt-and-suspenders: a stray wide child (table, chart) must scroll inside its
     own container, never push the whole page sideways on mobile. `clip` (not
     `hidden`) so overflow-y stays visible — no scroll-container promotion that
     would break sticky/dropdowns. */
  overflow-x: clip;
}
@media (max-width: 720px) {
  .content {
    padding: 18px 16px 48px;
  }
}
</style>
