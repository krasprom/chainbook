<script setup lang="ts">
import { computed } from 'vue';
import type { Transfer } from '@/types/api';
import { colorFor, abbreviateLabel } from '@/lib/wallet-colors';
import { formatUsd } from '@/lib/format';
import { effectivePriceUsd } from '@/lib/stablecoins';
import WalletAddress from '@/components/common/WalletAddress.vue';
import CopyButton from '@/components/common/CopyButton.vue';
import TokenAmount from '@/components/common/TokenAmount.vue';
import TransferActionsMenu from './TransferActionsMenu.vue';
import ExplainButton from './ExplainButton.vue';
import CategoryAssign from './CategoryAssign.vue';
import { shortTransferType } from '@/lib/transfer-types';
import { describeTransferType } from '@/lib/transfer-type-descriptions';
import { isComplexTransfer } from '@/lib/transfer-complexity';
import { isSyntheticSignature, syntheticEpoch } from '@/lib/synthetic';
import { isEpochLabelled } from '@/lib/transfer-groups';
import { useLabelCrypto } from '@/composables/useLabelCrypto';
import { useWallets } from '@/composables/useWallets';
import { walletRoleTag } from '@/lib/wallet-roles';

const lc = useLabelCrypto();

const props = withDefaults(
  defineProps<{
    transfer: Transfer;
    /** True when this row belongs to a multi-leg transaction. */
    grouped?: boolean;
    /** Position of this row inside its group (only meaningful when grouped). */
    position?: 'first' | 'middle' | 'last' | 'only';
    /** Total leg count for the sig this row belongs to. */
    legCount?: number;
    /** Phone view: only Wallet / Time / Amount / Value columns, short date. */
    compact?: boolean;
  }>(),
  { grouped: false, position: 'only', legCount: 1, compact: false },
);

const synthetic = computed(() => isSyntheticSignature(props.transfer.signature));

// Show the AI Explain button only once per sig (first/only-leg row) and
// only when the transfer is non-trivial enough to be worth a paid call.
const showExplain = computed(
  () =>
    (props.position === 'only' || props.position === 'first') &&
    !synthetic.value &&
    isComplexTransfer(props.transfer, props.legCount),
);
const emit = defineEmits<{ (e: 'toggleVisible', id: string, visible: boolean): void }>();

const date = computed(() => {
  const full = new Date(props.transfer.blockTime).toISOString().replace('T', ' ').slice(0, 16);
  // Compact view: date only — "2026-07-16" — to fit the phone column.
  return props.compact ? full.slice(0, 10) : full;
});

// Inside a SWAP group every leg shares the same block_time — only render the
// timestamp (and wallet badge) on the first leg so the column doesn't repeat
// itself.
const showTime = computed(() => !props.grouped || props.position === 'first');
const showWallet = computed(() => !props.grouped || props.position === 'first');
const walletColor = computed(() => colorFor(props.transfer.walletColor).fg);
// The wallet's own address: it's the *to* for incoming, the *from* for outgoing.
const walletAddress = computed(() =>
  props.transfer.direction === 'in' ? props.transfer.toAddress : props.transfer.fromAddress,
);
// walletLabel is a denormalized own-wallet label → ciphertext when encryption
// is on; decrypt before abbreviating / showing in the tooltip.
const walletLabelDisplay = computed(() =>
  props.transfer.walletLabel ? lc.displayLabel(props.transfer.walletLabel, walletAddress.value) : null,
);
const walletAbbr = computed(() => abbreviateLabel(walletLabelDisplay.value));
const { wallets } = useWallets();
const walletRole = computed(() => walletRoleTag(wallets.value, props.transfer.walletId));

const counterparty = computed(() =>
  props.transfer.direction === 'out' ? props.transfer.toAddress : props.transfer.fromAddress,
);

// Inside an expanded multi-leg group every leg shares the same tx.source
// label (e.g., "Jupiter") — repeating it on each row hides the actual
// per-leg counterparty addresses, which is exactly what the user expanded
// the group to see. Keep contact and curated-known labels (those *are*
// address-specific), but drop the tx-level fallback for grouped rows.
const counterpartyLabel = computed(() => {
  if (props.grouped && props.transfer.counterpartyLabelKind === 'tx_source') return null;
  const raw = props.transfer.counterpartyLabel;
  if (!raw) return raw;
  // Only own-wallet / contact labels are user-stored (encryptable). `known` /
  // `identity` / `tx_source` are server-generated public names — render verbatim
  // so the lock placeholder never masks a public protocol label.
  const kind = props.transfer.counterpartyLabelKind;
  if (kind === 'wallet' || kind === 'contact') {
    return lc.displayLabel(raw, counterparty.value);
  }
  return raw;
});
// Ring the counterparty in its account color only when it's one of the user's
// own wallets (a self-transfer) and we're actually showing that label. The
// backend sends the color NAME (e.g. "indigo"); map it to the palette hex.
const counterpartyRing = computed(() =>
  counterpartyLabel.value && props.transfer.counterpartyLabelKind === 'wallet'
    ? colorFor(props.transfer.counterpartyColor).fg
    : null,
);

const usdValue = computed(() => {
  // Stable mints pin to $1.00 even when priceUsd is null / drifted in DB —
  // see lib/stablecoins.ts. Non-stable mints fall back to the stored price
  // and render "—" if it's missing.
  const price = effectivePriceUsd(props.transfer.mint, props.transfer.priceUsd);
  if (price === null) return '—';
  const v = Number(props.transfer.amount) * price;
  return formatUsd(v);
});

const typeLabel = computed(() => {
  const base = props.transfer.groupLabel ?? props.transfer.type;
  // Differentiate the two halves of a swap so the user can tell at a glance
  // which leg is the asset they sent vs the asset they received.
  if (base === 'SWAP') {
    return props.transfer.direction === 'out' ? 'SWAP OUT' : 'SWAP IN';
  }
  // groupLabel is already a friendly umbrella name set by user rules, leave
  // it alone. Raw Helius enum values get the curated short form so the
  // badge doesn't blow up the column width.
  if (props.transfer.groupLabel) return base;
  return shortTransferType(base);
});

// Hover tooltip on the type badge. For non-obvious types (SWAP, STAKE,
// flash-loans, Kamino/Meteora housekeeping, …) this carries a plain-
// English explanation of what's actually happening on-chain plus the
// raw Helius enum so the technical name is still discoverable. Returns
// null for trivial types where the abbreviation already says everything
// (a plain TRANSFER doesn't need a tooltip).
const typeTitle = computed(() => describeTransferType(props.transfer.type, props.transfer.type));
const isFee = computed(() => props.transfer.type === 'FEE');
const isRent = computed(() => props.transfer.isRentOverhead);
</script>

<template>
  <tr
    :class="[
      { hidden: !transfer.visible, grouped, 'has-note': !!transfer.note },
      grouped ? `g-${position}` : null,
    ]"
  >
    <td class="wallet-cell">
      <span v-if="showWallet" class="wallet-wrap">
        <span
          class="wallet-pill"
          :style="{ '--swatch': walletColor }"
        >
          <span class="dot"></span>
          <span class="lbl">{{ walletAbbr }}</span>
          <span v-if="walletRole" class="role">{{ walletRole === 'vote' ? 'vote' : 'ident' }}</span>
          <span class="wallet-tip" role="tooltip">
            <strong>{{ walletLabelDisplay ?? '—' }}<template v-if="walletRole"> · {{ walletRole }}</template></strong>
            <span class="addr">{{ walletAddress }}</span>
          </span>
        </span>
        <CopyButton :text="walletAddress" subject="wallet address" class="wallet-copy" />
      </span>
    </td>
    <td class="cat-cell">
      <CategoryAssign v-if="showTime" :transfer="transfer" />
    </td>
    <td class="time mono">{{ showTime ? date : '' }}</td>
    <td class="dir-cell">
      <span class="dir-pill" :class="transfer.direction">
        <svg v-if="transfer.direction === 'in'" width="10" height="10" viewBox="0 0 12 12" fill="none">
          <path d="M6 2v8M6 10l3-3M6 10l-3-3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        <svg v-else width="10" height="10" viewBox="0 0 12 12" fill="none">
          <path d="M6 10V2M6 2l3 3M6 2L3 5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        {{ transfer.direction === 'in' ? 'IN' : 'OUT' }}
      </span>
    </td>
    <td class="num">
      <TokenAmount
        :amount="transfer.amount"
        :symbol="transfer.symbol"
        :direction="transfer.direction"
      />
    </td>
    <td class="value mono num">{{ usdValue }}</td>
    <td class="type-cell">
      <span v-if="isFee" class="badge fee">Fee</span>
      <template v-else>
        <span v-if="typeTitle" class="tip-wrap" tabindex="0">
          <span class="badge has-tip">{{ typeLabel }}</span>
          <span class="tip" role="tooltip">{{ typeTitle }}</span>
        </span>
        <span v-else class="badge">{{ typeLabel }}</span>
        <span
          v-if="isRent"
          class="tip-wrap"
          tabindex="0"
        >
          <span class="badge rent has-tip">sys</span>
          <span class="tip" role="tooltip">System dust — stake / ATA / sync-native rent. No real value moved; this is protocol overhead surfaced as a tiny SOL movement.</span>
        </span>
      </template>
    </td>
    <td class="cp-td">
      <div class="cp-cell">
        <span v-if="synthetic" class="epoch-chip mono" title="Per-epoch validator row. Historical epochs use SVT validators history, with Trillium (CC BY 4.0) as fallback.">Epoch {{ transfer.epoch ?? syntheticEpoch(transfer.signature) }}</span>
        <span v-else-if="isEpochLabelled(transfer)" class="epoch-chip mono" :title="`Jito MEV of epoch ${transfer.epoch}: the tip-distribution account's rent is paid during the epoch, the commission is claimed into the vote account later.`">Epoch {{ transfer.epoch }}</span>
        <WalletAddress v-else :address="counterparty" :label="counterpartyLabel" :ring-color="counterpartyRing" :contact="transfer.counterpartyLabelKind === 'contact'" />
        <span
          v-if="transfer.isSpam"
          class="spam-pill"
          :title="transfer.spamReason ?? 'Suspected address poisoning'"
        >spoof</span>
        <span
          v-if="transfer.isBlocked"
          class="blocked-pill"
          title="You blocked this counterparty. Toggle ‘Hide blocked’ off to keep seeing them, or use the row menu to unblock."
        >blocked</span>
      </div>
    </td>
    <td class="actions">
      <ExplainButton v-if="showExplain" :signature="transfer.signature" />
      <TransferActionsMenu
        :transfer="transfer"
        @toggle-visible="(id, vis) => emit('toggleVisible', id, vis)"
      />
    </td>
  </tr>
</template>

<style scoped>
.epoch-chip {
  display: inline-block;
  padding: 1px 8px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  font-size: 11px;
  color: var(--color-fg-muted);
}
tr {
  transition: background-color 100ms;
}
tr:hover {
  background: var(--color-surface);
}
tr.hidden {
  opacity: 0.45;
}

/* Multi-leg SWAP: hide the row separator inside the group so all legs
   read as a single block. The last leg keeps its border-bottom so the
   following row starts cleanly. */
tr.grouped:not(.g-last) td {
  border-bottom-color: transparent;
}
td {
  padding: 14px 14px;
  border-bottom: 1px solid var(--color-border);
  font-size: 12.5px;
  vertical-align: middle;
  color: var(--color-fg);
}
tbody tr:last-child td {
  border-bottom: 0;
}
.time {
  color: var(--color-fg-muted);
  white-space: nowrap;
  font-size: 12px;
}
/* Category column — narrow chip-only cell, doesn't grow. */
.cat-cell {
  white-space: nowrap;
  width: 1%;
}
.wallet-cell {
  white-space: nowrap;
}
.wallet-pill .role {
  font-size: 10px;
  font-weight: 400;
  color: var(--color-fg-muted);
}
/* Wraps the wallet pill + copy button. Copy is hidden until the row
 * (or just the wrap) is hovered/focus-within so the dense ledger
 * doesn't carry a permanent 20-px icon next to every leg. */
.wallet-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.wallet-wrap > :deep(.wallet-copy) {
  opacity: 0;
  transition: opacity 100ms ease;
}
tr:hover .wallet-wrap > :deep(.wallet-copy),
.wallet-wrap:focus-within > :deep(.wallet-copy),
.wallet-wrap > :deep(.wallet-copy.done) {
  opacity: 1;
}
.wallet-pill {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--color-fg);
  font-weight: 500;
  cursor: help;
}
.wallet-tip {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 60;
  display: grid;
  gap: 4px;
  min-width: 220px;
  max-width: 360px;
  padding: 8px 10px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  box-shadow: var(--shadow-pop);
  opacity: 0;
  pointer-events: none;
  transition: opacity 120ms;
  white-space: normal;
}
.wallet-tip strong {
  font-size: 12px;
  font-weight: 600;
  color: var(--color-fg);
  letter-spacing: 0;
  font-family: 'Inter', ui-sans-serif, system-ui, sans-serif;
  text-transform: none;
}
.wallet-tip .addr {
  font-family: 'JetBrains Mono', ui-monospace, 'SFMono-Regular', Menlo, monospace;
  font-size: 11px;
  color: var(--color-fg-muted);
  word-break: break-all;
}
.wallet-pill:hover .wallet-tip,
.wallet-pill:focus-within .wallet-tip {
  opacity: 1;
}
.wallet-pill .dot {
  width: 10px;
  height: 10px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--swatch) 55%, var(--color-bg-elev));
  border: 1px solid color-mix(in srgb, var(--swatch) 70%, transparent);
  flex-shrink: 0;
}
.wallet-pill .lbl {
  font-family: 'JetBrains Mono', ui-monospace, 'SFMono-Regular', Menlo, monospace;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--color-fg-muted);
}
.dir-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.06em;
}
.dir-pill.in {
  background: var(--color-success-soft);
  color: var(--color-success);
  border: 1px solid rgba(93, 139, 110, 0.22);
}
.dir-pill.out {
  background: var(--color-danger-soft);
  color: var(--color-danger);
  border: 1px solid rgba(184, 90, 80, 0.22);
}
/* Numeric columns (Amount, Value) stay right-aligned. The .num class
   was originally only declared inside TransferTable's <style scoped>,
   so the rule never reached the rows rendered through this component;
   re-declare here to right-align Amount + Value across regular and
   grouped-leg rows alike. */
.num,
td.num {
  text-align: right;
}
.value {
  text-align: right;
  color: var(--color-fg-muted);
  font-size: 12px;
}
.badge {
  display: inline-block;
  font-size: 9.5px;
  /* Tighter line-height keeps the badge compact on the rare label that
     still wraps to two lines after abbreviation (see
     `TRANSFER_TYPE_SHORT` in transfer-types.ts). Most types fit one
     line at 9.5px once abbreviated. */
  line-height: 1.15;
  padding: 3px 8px;
  border-radius: 5px;
  background: var(--color-surface-2);
  border: 1px solid var(--color-border);
  color: var(--color-fg-muted);
  letter-spacing: 0.04em;
  font-weight: 500;
  text-transform: uppercase;
}
.badge.has-tip {
  cursor: help;
}

/* Custom hover/focus tooltip — replaces the native browser `title`
 * which had an inconsistent ~1s delay across OS/browsers. CSS-only:
 * shows instantly on hover and on keyboard focus, no JS needed. */
.tip-wrap {
  position: relative;
  display: inline-block;
  outline: none;
}
.tip {
  position: absolute;
  bottom: calc(100% + 8px);
  left: 50%;
  transform: translateX(-50%) translateY(2px);
  width: max-content;
  max-width: 280px;
  padding: 8px 10px;
  background: var(--color-fg);
  color: var(--color-bg);
  border-radius: 6px;
  font-size: 11px;
  line-height: 1.45;
  letter-spacing: 0;
  text-transform: none;
  font-weight: 400;
  white-space: pre-line;
  text-align: left;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.18);
  opacity: 0;
  pointer-events: none;
  transition: opacity 100ms ease-out, transform 100ms ease-out;
  z-index: 30;
}
/* Arrow pointing down at the badge. */
.tip::after {
  content: '';
  position: absolute;
  top: 100%;
  left: 50%;
  transform: translateX(-50%);
  border: 5px solid transparent;
  border-top-color: var(--color-fg);
}
.tip-wrap:hover .tip,
.tip-wrap:focus-visible .tip,
.tip-wrap:focus-within .tip {
  opacity: 1;
  transform: translateX(-50%) translateY(0);
}
.badge.fee {
  background: var(--color-surface);
  border-color: var(--color-border);
  color: var(--color-fg-faint);
  text-transform: none;
  letter-spacing: 0;
}
.badge.rent {
  margin-left: 4px;
  background: transparent;
  border-color: var(--color-border);
  color: var(--color-fg-faint);
  text-transform: none;
  letter-spacing: 0;
  font-size: 9.5px;
}
.cp-cell {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.spam-pill,
.blocked-pill {
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.08em;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--color-danger-soft);
  color: var(--color-danger);
  border: 1px solid rgba(184, 90, 80, 0.3);
}
.blocked-pill {
  background: var(--color-surface-2);
  color: var(--color-fg-muted);
  border-color: var(--color-border-strong);
}
/* Continuation row carrying the user note. Transparent background,
   monospace copy — reads as an inline code comment under the row.
   Parent row's border-bottom is suppressed when a note follows so the
   note + parent read as one block; the note row's border-bottom is
   what separates it from the next transaction. */
/* Parent row's border-bottom is suppressed when a note row follows so
   the parent + note read as one block. Note-row styling itself lives in
   TransferTable.vue (scoped) since the <tr class="note-row"> is rendered
   there now. */
tr.has-note > td { border-bottom-color: transparent; }
.actions {
  text-align: right;
  width: 1%;
  white-space: nowrap;
}
</style>
