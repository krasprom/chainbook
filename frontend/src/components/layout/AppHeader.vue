<script setup lang="ts">
import { computed, ref, onMounted, onBeforeUnmount, watch } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { useWallets } from '@/composables/useWallets';
import { useSyncStatus } from '@/composables/useSyncStatus';
import { useLabelCrypto } from '@/composables/useLabelCrypto';

const auth = useAuthStore();
const router = useRouter();
const { wallets } = useWallets();
const lc = useLabelCrypto();

// Live wallet-sync state for the header pill. Falls back to 'synced'
// quietly when the API returns nothing — same visual as before, but
// "Syncing"/"Error" actually reflect reality when they appear.
const sync = useSyncStatus();

function labelFor(walletId: string): string {
  const w = wallets.value.find((x) => x.id === walletId);
  return w ? lc.displayLabel(w.label, w.address) : `${walletId.slice(0, 6)}…`;
}

const syncState = computed<'synced' | 'syncing' | 'error'>(() => {
  if (sync.anySyncing.value) return 'syncing';
  for (const w of sync.byWallet.value.values()) {
    if (w.status === 'error') return 'error';
  }
  return 'synced';
});

const syncLabel = computed(() => {
  if (syncState.value === 'syncing') {
    let n = 0;
    for (const w of sync.byWallet.value.values()) if (w.status === 'syncing') n += 1;
    return n > 1 ? `SYNCING ${n}` : 'SYNCING';
  }
  if (syncState.value === 'error') return 'SYNC ERROR';
  return 'SYNCED';
});

const syncTooltip = computed(() => {
  if (syncState.value === 'syncing') return 'A wallet sync is in progress';
  if (syncState.value === 'error') {
    for (const w of sync.byWallet.value.values()) {
      if (w.status === 'error') {
        const name = labelFor(w.walletId);
        return w.errorMessage ? `${name}: ${w.errorMessage}` : `${name}: sync failed — click to inspect`;
      }
    }
    return 'A wallet sync failed — click to inspect';
  }
  return 'All wallets in sync';
});

// Kick off polling: refresh once on mount, and any time syncing starts
// elsewhere in the app the composable already keeps the loop going.
onMounted(() => {
  if (auth.isAuthenticated) void sync.refreshOnce();
});
// If a sync begins while the header is mounted (e.g. user just clicked
// Sync on a wallet), pick up the polling cadence.
watch(
  () => sync.anySyncing.value,
  (busy) => {
    if (busy) void sync.start();
  },
);

const userInitial = computed(() => {
  const seed = auth.user?.name || auth.user?.email || '?';
  return seed.charAt(0).toUpperCase();
});

const displayName = computed(() => {
  if (auth.user?.name) return auth.user.name;
  if (!auth.user?.email) return '—';
  if (auth.user.email.endsWith('@wallet.chainbook.local')) {
    const addr = auth.user.email.split('@')[0] ?? '';
    return `${addr.slice(0, 4)}…${addr.slice(-4)}`;
  }
  return auth.user.email;
});

const menuOpen = ref(false);
const menuRoot = ref<HTMLElement | null>(null);

// Mobile nav: the horizontal link row doesn't fit a phone, so collapse it into a
// hamburger dropdown (<=720px). Desktop keeps the inline nav.
const navOpen = ref(false);
const navRoot = ref<HTMLElement | null>(null);
function toggleNav(): void {
  navOpen.value = !navOpen.value;
}
function closeNav(): void {
  navOpen.value = false;
}

function toggleMenu(): void {
  menuOpen.value = !menuOpen.value;
}
function closeMenu(): void {
  menuOpen.value = false;
}
function logout(): void {
  closeMenu();
  auth.logout();
  router.push('/login');
}
function handleClickOutside(e: MouseEvent): void {
  const t = e.target as Node;
  if (menuRoot.value && !menuRoot.value.contains(t)) closeMenu();
  if (navRoot.value && !navRoot.value.contains(t)) closeNav();
}

onMounted(() => document.addEventListener('click', handleClickOutside));
onBeforeUnmount(() => document.removeEventListener('click', handleClickOutside));
</script>

<template>
  <header class="header">
    <div class="row">
      <RouterLink to="/transfers" class="brand" aria-label="Chainbook home">
        <picture class="logo-pic">
          <source media="(max-width: 720px)" srcset="/images/chianbook-logo3-mobile.svg" />
          <img class="logo-mark" src="/images/chianbook-logo3.svg" alt="Chainbook" />
        </picture>
      </RouterLink>

      <nav class="nav">
        <RouterLink to="/transfers" class="nav-link">Transfers</RouterLink>
        <RouterLink to="/dashboard" class="nav-link">Dashboards</RouterLink>
        <RouterLink to="/snapshots" class="nav-link">Snapshots</RouterLink>
        <RouterLink to="/reports" class="nav-link">Reports</RouterLink>
        <RouterLink to="/faq" class="nav-link">FAQ</RouterLink>
      </nav>

      <div class="actions">
        <!-- Mobile hamburger — collapses the nav on phones. -->
        <div ref="navRoot" class="nav-root">
          <button class="nav-toggle" :aria-expanded="navOpen" aria-label="Menu" @click="toggleNav">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
              <line x1="4" y1="7" x2="20" y2="7" />
              <line x1="4" y1="12" x2="20" y2="12" />
              <line x1="4" y1="17" x2="20" y2="17" />
            </svg>
          </button>
          <transition name="fade">
            <nav v-if="navOpen" class="nav-menu" role="menu">
              <RouterLink to="/transfers" class="nav-menu-item" @click="closeNav">Transfers</RouterLink>
              <RouterLink to="/dashboard" class="nav-menu-item" @click="closeNav">Dashboards</RouterLink>
              <RouterLink to="/snapshots" class="nav-menu-item" @click="closeNav">Snapshots</RouterLink>
              <RouterLink to="/reports" class="nav-menu-item" @click="closeNav">Reports</RouterLink>
              <RouterLink to="/faq" class="nav-menu-item" @click="closeNav">FAQ</RouterLink>
            </nav>
          </transition>
        </div>

        <!-- The SYNCED state is the silent default — showing a green pill
             100% of the time trains the eye to ignore it, so when SYNCING
             or SYNC ERROR appears it actually gets noticed. ERROR doubles
             as a one-click jump to the wallets tab where the user can act. -->
        <RouterLink
          v-if="syncState === 'error'"
          to="/configuration"
          class="badge error link"
          :title="syncTooltip"
        ><span class="dot"></span>{{ syncLabel }}</RouterLink>
        <span
          v-else-if="syncState === 'syncing'"
          class="badge syncing"
          :title="syncTooltip"
        ><span class="dot"></span>{{ syncLabel }}</span>

        <RouterLink v-if="auth.isAuthenticated" to="/configuration" class="settings-btn" title="Settings" aria-label="Settings">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
        </RouterLink>

        <RouterLink v-if="!auth.isAuthenticated" to="/login" class="signin-btn">Sign in</RouterLink>

        <div v-if="auth.isAuthenticated" ref="menuRoot" class="menu-root">
          <button class="user-btn" :aria-expanded="menuOpen" title="Account" @click="toggleMenu">
            <span class="avatar">{{ userInitial }}</span>
            <span class="name">{{ displayName }}</span>
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
              <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>

          <transition name="fade">
            <div v-if="menuOpen" class="menu" role="menu">
              <RouterLink class="menu-item" role="menuitem" to="/configuration?tab=profile" @click="closeMenu">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                  <circle cx="12" cy="7" r="4" />
                </svg>
                Profile
              </RouterLink>
              <button class="menu-item" role="menuitem" @click="logout">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                  <polyline points="16 17 21 12 16 7" />
                  <line x1="21" y1="12" x2="9" y2="12" />
                </svg>
                Sign out
              </button>
            </div>
          </transition>
        </div>
      </div>
    </div>
  </header>
</template>

<style scoped>
.logo-pic { display: contents; }
.header {
  position: sticky;
  top: 0;
  z-index: 50;
  background: color-mix(in srgb, var(--color-bg) 82%, transparent);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border-bottom: 1px solid var(--color-border);
}
.row {
  display: grid;
  grid-template-columns: auto 1fr auto;
  align-items: center;
  gap: 24px;
  height: 80px;
  max-width: 1240px;
  margin: 0 auto;
  padding: 0 32px;
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  color: var(--color-fg);
  font-weight: 600;
  font-size: 15px;
  letter-spacing: -0.01em;
}
.brand:hover {
  color: var(--color-fg);
}
/* Logo is the full wordmark — let it size by aspect ratio with a fixed
   header-friendly height. */
.logo-mark {
  height: 34px;
  width: auto;
  display: block;
  object-fit: contain;
  flex-shrink: 0;
}
.nav {
  display: flex;
  gap: 4px;
}
.nav-link {
  padding: 7px 14px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-fg-muted);
  transition: background-color 120ms, color 120ms;
}
.nav-link:hover {
  color: var(--color-fg);
  background: var(--color-surface);
}
/* Mobile hamburger — hidden on desktop, shown by the <=720 media query. */
.nav-root {
  display: none;
  position: relative;
}
.nav-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-bg-elev);
  color: var(--color-fg);
  cursor: pointer;
}
.nav-menu {
  position: absolute;
  top: calc(100% + 8px);
  left: 0;
  min-width: 180px;
  display: flex;
  flex-direction: column;
  padding: 6px;
  gap: 2px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  box-shadow: var(--shadow-card);
  z-index: 60;
}
.nav-menu-item {
  padding: 9px 12px;
  border-radius: 6px;
  font-size: 14px;
  font-weight: 500;
  color: var(--color-fg);
}
.nav-menu-item:hover {
  background: var(--color-surface);
}
.nav-menu-item.router-link-active {
  background: var(--color-surface);
  color: var(--color-fg);
}
.nav-link.router-link-active {
  color: var(--color-fg);
  background: var(--color-surface-2);
}
.actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 10px;
  letter-spacing: 0.08em;
  font-weight: 600;
  padding: 4px 9px;
  border-radius: 999px;
  background: var(--color-success-soft);
  color: var(--color-success);
  border: 1px solid rgba(93, 139, 110, 0.2);
  cursor: help;
  transition: background-color 120ms, color 120ms, border-color 120ms;
}
.badge .dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
/* SYNCING pill — flat colour flashing through cyan · green · yellow.
   No gradient: each hue holds for a third of the cycle and snaps to the
   next, so it reads as blinking rather than a wash. The label inverts
   against its own step — white on the two dark hues, black on yellow —
   so contrast stays high on every frame. */
.badge.syncing {
  color: #fff;
  border-color: transparent;
  background: #0ea5e9;
  animation: sync-pill-blink 1.8s linear infinite;
}
.badge.syncing .dot {
  background: currentColor;
  animation: sync-dot-pulse 1.2s ease-in-out infinite;
}
.badge.error {
  background: var(--color-danger-soft, rgba(180, 60, 60, 0.12));
  color: var(--color-danger, #b43c3c);
  border-color: color-mix(in srgb, var(--color-danger, #b43c3c) 30%, transparent);
}
.badge.link {
  cursor: pointer;
  text-decoration: none;
}
.badge.link:hover {
  filter: brightness(0.95);
  border-color: color-mix(in srgb, var(--color-danger, #b43c3c) 55%, transparent);
}
@keyframes sync-pill-blink {
  0%,   33%  { background: #0ea5e9; color: #fff; }
  33.4%, 66% { background: #16a34a; color: #fff; }
  66.4%, 100% { background: #facc15; color: #111; }
}

@keyframes sync-dot-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50%      { opacity: 0.5; transform: scale(0.72); }
}
/* Honour reduced-motion: freeze both animations, keep a static two-tone wash. */
@media (prefers-reduced-motion: reduce) {
  .badge.syncing {
    animation: none;
    background-position: 50% 0;
  }
  .badge.syncing .dot {
    animation: none;
    opacity: 1;
    transform: none;
  }
}

.settings-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: 10px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  color: var(--color-fg-muted);
  transition: color 120ms, border-color 120ms, background-color 120ms, transform 200ms;
}
.settings-btn:hover {
  color: var(--color-accent);
  border-color: var(--color-border-strong);
  background: var(--color-surface);
}
.settings-btn:hover svg {
  transform: rotate(45deg);
}
.settings-btn svg {
  transition: transform 300ms ease;
}
.settings-btn.router-link-active {
  color: var(--color-accent);
  border-color: var(--color-accent);
  background: var(--color-accent-soft);
}

.menu-root {
  position: relative;
}
.signin-btn {
  display: inline-flex;
  align-items: center;
  padding: 7px 16px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--color-bg-elev);
  color: var(--color-fg);
  font-size: 13px;
  font-weight: 600;
  transition: border-color 120ms, background-color 120ms;
}
.signin-btn:hover {
  border-color: var(--color-border-strong);
  background: var(--color-surface);
}
.user-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px 5px 5px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--color-bg-elev);
  color: var(--color-fg);
  font-size: 13px;
  transition: border-color 120ms, background-color 120ms;
}
.user-btn:hover {
  border-color: var(--color-border-strong);
  background: var(--color-surface);
}
.avatar {
  width: 28px;
  height: 28px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--gradient-accent);
  color: var(--color-on-accent);
  font-size: 11px;
  font-weight: 700;
}
.name {
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  min-width: 180px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  padding: 6px;
  box-shadow: var(--shadow-pop);
}
.menu-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px 10px;
  border: 0;
  background: transparent;
  color: var(--color-fg);
  border-radius: 6px;
  font-size: 13px;
  text-align: left;
}
.menu-item:hover {
  background: var(--color-surface);
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 120ms, transform 120ms;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

@media (max-width: 720px) {
  /* The inline nav is display:none here, so it stops being a grid item and
     .actions would land in the middle 1fr column, left-aligned — leaving a
     dead strip on the right. Two columns + justify-self:end pin the buttons
     to the right edge. */
  .row {
    padding: 0 16px;
    grid-template-columns: auto 1fr;
    gap: 12px;
  }
  .actions {
    justify-self: end;
    gap: 6px;
    /* Optically align the button row with the logo's baseline. */
    margin-top: 5px;
  }
  /* Collapse the inline nav into the hamburger dropdown on phones. */
  .nav {
    display: none;
  }
  .nav-root {
    display: inline-flex;
  }
  .name,
  .badge {
    display: none;
  }
  .settings-btn {
    width: 40px;
    height: 40px;
  }
  /* Profile button matches its two square neighbours (hamburger, settings):
     same 40px thumb-friendly frame, no pill, no chevron — just the avatar. */
  .nav-toggle {
    width: 40px;
    height: 40px;
    border-radius: 10px;
  }
  .user-btn {
    width: 40px;
    height: 40px;
    padding: 0;
    gap: 0;
    justify-content: center;
    border-radius: 10px;
  }
  .user-btn > svg {
    display: none;
  }
  .avatar {
    width: 26px;
    height: 26px;
    font-size: 10px;
  }
}
</style>
