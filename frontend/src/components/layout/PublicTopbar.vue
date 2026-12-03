<script setup lang="ts">
// Shared header for the public/marketing pages (landing, /tools/*). Anchor
// links point at the landing sections; router scrollBehavior handles the
// hash when navigating from another page.
import { RouterLink } from 'vue-router';
</script>

<template>
  <header class="topbar">
    <RouterLink to="/" class="brand" aria-label="Chainbook home">
      <picture class="logo-pic">
        <source media="(max-width: 720px)" srcset="/images/chianbook-logo3-mobile.svg" />
        <img src="/images/chianbook-logo3.svg" alt="Chainbook" class="wordmark" />
      </picture>
    </RouterLink>
    <nav class="topnav">
      <RouterLink to="/#features" class="topnav-link">Features</RouterLink>
      <RouterLink to="/#taxes" class="topnav-link">Taxes</RouterLink>
      <RouterLink to="/faq" class="topnav-link">FAQ</RouterLink>
      <RouterLink to="/login" class="topnav-link">Sign in</RouterLink>
      <RouterLink to="/register" class="cta-sm">Get started</RouterLink>
    </nav>
  </header>
</template>

<style scoped>
.logo-pic { display: contents; }
.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  max-width: 1080px;
  margin: 0 auto;
  padding: 20px 32px;
  width: 100%;
}
.wordmark { height: 26px; display: block; }
.topnav { display: flex; align-items: center; gap: 22px; }
.topnav-link {
  font-size: 13px;
  font-weight: 500;
  color: var(--color-fg-muted);
  text-decoration: none;
}
.topnav-link:hover { color: var(--color-fg); }
.cta-sm {
  font-size: 13px;
  font-weight: 600;
  color: var(--color-button-fg);
  background: var(--color-button-bg);
  border-radius: 999px;
  padding: 8px 16px;
  text-decoration: none;
}
.cta-sm:hover { background: var(--color-button-bg-hover); }
@media (max-width: 720px) {
  .topbar { padding: 14px 16px; }
  .topnav { gap: 14px; }
  .topnav-link:not(:nth-last-child(-n + 2)) { display: none; }
}
</style>
