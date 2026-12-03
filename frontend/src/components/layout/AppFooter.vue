<script setup lang="ts">
// Compact attribution strip rendered at the bottom of every authenticated
// page (and the auth screens). Intentionally minimal so it disappears into
// the chrome on data-heavy pages but stays available as a brand signal.
</script>

<template>
  <footer class="app-footer">
    <span class="brand">Chainbook</span>
    — personal accounting for Solana wallets.
  </footer>
</template>

<style scoped>
.app-footer {
  /* Plain flowing text — NOT flex. As a flex row each bare text node became its own item that squished to min-content and wrapped
     mid-phrase on a phone. Let it read as one centered sentence that wraps
     naturally. */
  padding: 12px 16px;
  text-align: center;
  line-height: 1.6;
  border-top: 1px solid var(--color-border);
  font-size: 11px;
  letter-spacing: 0.02em;
  color: var(--color-fg-faint);
  background: var(--color-bg-elev);
}
/* Keep the inline word-spacing the removed flex `gap` used to provide. */
.app-footer .brand,
.app-footer a {
  white-space: nowrap;
}
.app-footer .brand {
  color: var(--color-fg-muted);
  font-weight: 600;
}
.app-footer a {
  color: var(--color-fg-muted);
  font-weight: 600;
  text-decoration: none;
  border-bottom: 1px dotted color-mix(in srgb, var(--color-fg-muted) 50%, transparent);
}
.app-footer a:hover {
  color: var(--color-accent);
  border-bottom-color: var(--color-accent);
}
</style>
