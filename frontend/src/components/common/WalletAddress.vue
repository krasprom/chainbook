<script setup lang="ts">
import { computed } from 'vue';
import CopyButton from './CopyButton.vue';

const props = defineProps<{
  address: string;
  label?: string | null;
  // When the counterparty is one of the user's own accounts, ring the label in
  // that account's color so self-transfers read at a glance.
  ringColor?: string | null;
  // Mark this label as an address-book contact: prepends a small person icon so
  // the user can tell at a glance the name came from their own contacts (vs a
  // public protocol / identity name). Only shown when a label is actually set.
  contact?: boolean;
}>();

const showContactIcon = computed(() => !!props.contact && !!props.label);

// Inline ring styles — only applied when ringColor is set (own-wallet label).
const ringStyle = computed(() => props.ringColor
  ? { border: `1px solid ${props.ringColor}`, color: props.ringColor }
  : undefined);

// Hard cap for label length so long catalog names ("Jupiter Aggregator
// Authority 12", "Flip.gg VIP rewards…") never push the counterparty
// column wider than the table can absorb. Full text remains in title.
const LABEL_MAX = 18;

// Solana pubkeys are base58-encoded 32-byte values → 32–44 base58 chars
// from the standard charset (excludes 0, O, I, l). We use this to guard
// the explorer link: legacy DB rows occasionally hold non-address
// strings (e.g. "ASSOCIATED_TOKEN_PROGRAM" — Helius source name) which
// would produce a broken solscan URL if blindly wrapped in <a>.
const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const isAddress = computed(() => BASE58_RE.test(props.address ?? ''));

const display = computed(() => {
  if (props.label) {
    const label = props.label.trim().replace(/[.…]+$/, '');
    if (label.length > LABEL_MAX) return label.slice(0, LABEL_MAX - 1).trimEnd() + '…';
    return label;
  }
  if (!props.address) return '—';
  if (!isAddress.value) return props.address;
  return `${props.address.slice(0, 6)}…${props.address.slice(-4)}`;
});

const tooltip = computed(() => {
  if (props.label) return `${props.label} · ${props.address}`;
  return props.address;
});

const href = computed(() =>
  isAddress.value ? `https://solscan.io/account/${props.address}` : undefined,
);
</script>

<template>
  <span class="addr-wrap">
    <a
      v-if="href"
      class="addr"
      :class="{ labelled: !!label, ringed: !!ringColor }"
      :style="ringStyle"
      :title="tooltip"
      :href="href"
      target="_blank"
      rel="noopener noreferrer"
      @click.stop
    ><svg
        v-if="showContactIcon"
        data-testid="contact-icon"
        class="contact-icon"
        width="15"
        height="15"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      ><circle cx="8" cy="4.6" r="2.9" fill="currentColor" /><path d="M2.6 13.4a5.4 5.4 0 0 1 10.8 0Z" fill="currentColor" /></svg>{{ display }}</a>
    <span v-else-if="address" class="addr text-only" :class="{ ringed: !!ringColor }" :style="ringStyle" :title="tooltip"><svg
        v-if="showContactIcon"
        data-testid="contact-icon"
        class="contact-icon"
        width="15"
        height="15"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      ><circle cx="8" cy="4.6" r="2.9" fill="currentColor" /><path d="M2.6 13.4a5.4 5.4 0 0 1 10.8 0Z" fill="currentColor" /></svg>{{ display }}</span>
    <span v-else class="addr">—</span>
    <!-- Copy affordance: present only when we have a real address worth
         copying (skips the empty-counterparty fallback "—"). Hidden until
         the wrapper is hovered/focus-within so the dense leger doesn't
         grow extra ink for every row. -->
    <CopyButton v-if="address" :text="address" subject="address" class="copy-affordance" />
  </span>
</template>

<style scoped>
.addr-wrap {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  vertical-align: bottom;
  max-width: 100%;
}
.addr {
  display: inline-block;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
  background: transparent;
  border: 0;
  padding: 0;
  color: var(--color-fg);
  font-family: ui-monospace, 'SFMono-Regular', Menlo, monospace;
  font-size: 12px;
  text-decoration: none;
  cursor: pointer;
}
/* Address-book contact marker — a small user icon just left of the name.
 * Rendered in the full foreground colour (not the label's muted grey) so it
 * stays legible and clearly flags "this name is from your contacts". */
.contact-icon {
  display: inline-block;
  margin-right: 4px;
  vertical-align: -3px;
  color: var(--color-fg);
  flex: none;
}
/* Labelled (Jupiter / Coinbase / vlad.sol) stays in mono (the whole
 * counterparty column reads as a tabular grid), but in muted colour so
 * the visual weight goes to the *unknown* raw addresses — those are
 * the ones the user might want to label or investigate. */
.addr.labelled {
  color: var(--color-fg-muted);
}
/* Own-account counterparty: pill ringed in the account's color (color comes
 * from the inline ringStyle). Keep it compact so it doesn't break row rhythm. */
.addr.ringed {
  padding: 1px 7px;
  border-radius: 999px;
  line-height: 1.4;
  max-width: 180px;
}
.addr.ringed:hover { text-decoration: none; filter: brightness(0.92); }
.addr:hover {
  color: var(--color-accent);
  text-decoration: underline;
}
.addr.text-only {
  color: var(--color-fg-muted);
  cursor: default;
}
.addr.text-only:hover {
  color: var(--color-fg-muted);
  text-decoration: none;
}

/* Copy affordance — hidden until the user hovers/keyboard-focuses
 * anywhere inside the wrapper so the dense ledger doesn't grow extra
 * ink for every row. Once the success-state fires the button keeps
 * itself visible (via .done in CopyButton).
 *
 * The CopyButton's icon is 20×20 by design; we apply scoped opacity
 * here without touching its internals. */
.addr-wrap > :deep(.copy-affordance) {
  opacity: 0;
  transition: opacity 100ms ease;
}
.addr-wrap:hover > :deep(.copy-affordance),
.addr-wrap:focus-within > :deep(.copy-affordance),
.addr-wrap > :deep(.copy-affordance.done) {
  opacity: 1;
}
</style>
