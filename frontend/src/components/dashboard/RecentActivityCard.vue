<script setup lang="ts">
import { computed, ref } from 'vue';
import type { Transfer } from '@/types/api';
import WalletAddress from '@/components/common/WalletAddress.vue';
import { colorFor } from '@/lib/wallet-colors';
import TableSkeleton from '@/components/common/TableSkeleton.vue';
import { formatUsdCompact } from '@/lib/format';
import { useLabelCrypto } from '@/composables/useLabelCrypto';

const lc = useLabelCrypto();

const props = defineProps<{
  data: Transfer[] | null;
  loading: boolean;
  errorMessage: string | null;
}>();
defineEmits<{ (e: 'retry'): void }>();

interface ActivityRow {
  key: string;
  signature: string;
  blockTime: string;
  type: string;
  direction: 'in' | 'out';
  amount: string;
  symbol: string;
  decimals: number;
  usd: number | null;
  walletColor: string;
  walletLabel: string;
  cpAddress: string;
  cpLabel: string | null;
  cpIsContact: boolean;
}

// Same SWAP / FLASH collapse rule as TransferTable: keep only the
// outermost net leg per signature so the feed reads clean even when
// underlying transactions are multi-step.
const COLLAPSIBLE = new Set(['SWAP', 'FLASH_REPAY_RESERVE_LIQUIDITY', 'FLASH_BORROW_RESERVE_LIQUIDITY', 'FLASH_LOAN_END']);

type SortKey = 'blockTime' | 'amount' | 'usd';
type SortDir = 'asc' | 'desc';

// Default — newest first. The backend already orders the page DESC by
// blockTime; this state lets the user re-sort within the loaded window
// without a round-trip. For client-side sort to be meaningful we use the
// `usd` numeric value (not the display string) and `amount` as a plain
// Number (sufficient — page sizes are 12 or 100).
const sortKey = ref<SortKey>('blockTime');
const sortDir = ref<SortDir>('desc');

function toggleSort(key: SortKey): void {
  if (sortKey.value === key) {
    sortDir.value = sortDir.value === 'desc' ? 'asc' : 'desc';
  } else {
    sortKey.value = key;
    // Sensible default direction per column: time DESC (newest first),
    // numeric columns DESC (biggest first).
    sortDir.value = 'desc';
  }
}

function sortIndicator(key: SortKey): string {
  if (sortKey.value !== key) return '';
  return sortDir.value === 'desc' ? ' ↓' : ' ↑';
}

const rows = computed<ActivityRow[]>(() => {
  const list = props.data ?? [];
  const out: ActivityRow[] = [];
  const seenSig = new Set<string>();
  for (const t of list) {
    if (COLLAPSIBLE.has(t.type) && seenSig.has(t.signature)) continue;
    if (COLLAPSIBLE.has(t.type)) seenSig.add(t.signature);
    const cpAddress = t.direction === 'in' ? t.fromAddress : t.toAddress;
    const usd = t.priceUsd ? Number(t.amount) * Number(t.priceUsd) : null;
    const ownAddr = t.direction === 'in' ? t.toAddress : t.fromAddress;
    // Own-wallet + contact labels are user-stored (ciphertext when encrypted);
    // known / identity / tx_source are public server names — render verbatim.
    const cpKind = t.counterpartyLabelKind;
    const cpLabel = t.counterpartyLabel
      ? (cpKind === 'wallet' || cpKind === 'contact'
          ? lc.displayLabel(t.counterpartyLabel, cpAddress)
          : t.counterpartyLabel)
      : null;
    out.push({
      key: t.id,
      signature: t.signature,
      blockTime: t.blockTime,
      type: t.type,
      direction: t.direction,
      amount: t.amount,
      symbol: t.symbol ?? '',
      decimals: t.decimals,
      usd,
      walletColor: t.walletColor ?? 'slate',
      walletLabel: t.walletLabel ? lc.displayLabel(t.walletLabel, ownAddr) : '—',
      cpAddress,
      cpLabel,
      cpIsContact: cpKind === 'contact',
    });
  }
  // No internal cap — the upstream loader already caps the page (12 by
  // default, 100 when a contact filter is active so the user can see the
  // full history of that counterparty).

  // Client-side sort within the loaded page. Unpriced USD rows (`usd: null`)
  // sink to the bottom regardless of direction so the user can still see
  // the priced ones quickly.
  const dir = sortDir.value === 'desc' ? -1 : 1;
  out.sort((a, b) => {
    switch (sortKey.value) {
      case 'blockTime':
        return dir * (new Date(a.blockTime).getTime() - new Date(b.blockTime).getTime());
      case 'amount':
        return dir * (Number(a.amount) - Number(b.amount));
      case 'usd': {
        if (a.usd === null && b.usd === null) return 0;
        if (a.usd === null) return 1;
        if (b.usd === null) return -1;
        return dir * (a.usd - b.usd);
      }
    }
  });

  return out;
});

function fmtAmount(amount: string, decimals: number): string {
  const n = Number(amount);
  return n.toLocaleString('en-US', { maximumFractionDigits: Math.min(decimals, 6) });
}
function fmtUsd(n: number): string {
  return formatUsdCompact(n);
}
function fmtRelative(iso: string): string {
  const d = new Date(iso);
  const mins = Math.floor((Date.now() - d.getTime()) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

function typeBadge(type: string): string {
  if (type === 'SWAP') return 'Swap';
  if (type.startsWith('STAKE_ACCOUNT_')) return 'Stake';
  if (type === 'FLASH_REPAY_RESERVE_LIQUIDITY') return 'Flash repay';
  if (type === 'FLASH_BORROW_RESERVE_LIQUIDITY') return 'Flash borrow';
  if (type === 'FLASH_LOAN_END') return 'Flash loan';
  if (type === 'TRANSFER') return 'Transfer';
  return type.replace(/_/g, ' ').toLowerCase();
}
</script>

<template>
  <section class="card">
    <header class="head">
      <h3 class="title">Recent activity</h3>
      <span v-if="loading && data" class="updating">Updating…</span>
    </header>

    <div v-if="errorMessage" class="error">
      <span>{{ errorMessage }}</span>
      <button class="link" type="button" @click="$emit('retry')">Retry</button>
    </div>
    <TableSkeleton v-else-if="loading && !data" :columns="7" :rows="6" />
    <div v-else-if="rows.length === 0" class="empty">No recent activity in the current window.</div>

    <table v-else>
      <thead>
        <tr>
          <th>Direction</th>
          <th>Type</th>
          <th class="num sortable" @click="toggleSort('amount')">Amount{{ sortIndicator('amount') }}</th>
          <th class="num sortable" @click="toggleSort('usd')">USD{{ sortIndicator('usd') }}</th>
          <th>Counterparty</th>
          <th>Wallet</th>
          <th class="num sortable" @click="toggleSort('blockTime')">When{{ sortIndicator('blockTime') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="r in rows" :key="r.key">
          <td>
            <span class="dir" :class="r.direction">{{ r.direction === 'in' ? '↓ IN' : '↑ OUT' }}</span>
          </td>
          <td>
            <span class="badge">{{ typeBadge(r.type) }}</span>
          </td>
          <td class="num mono">
            <span :class="r.direction === 'in' ? 'pos' : 'neg'">{{ r.direction === 'in' ? '+' : '−' }}{{ fmtAmount(r.amount, r.decimals) }}</span>
            <span class="sym">{{ r.symbol }}</span>
          </td>
          <td class="num mono">{{ r.usd === null ? '—' : fmtUsd(r.usd) }}</td>
          <td>
            <span class="cp-cell">
              <span class="cp-prep">{{ r.direction === 'in' ? 'from' : 'to' }}</span>
              <WalletAddress :address="r.cpAddress" :label="r.cpLabel" :contact="r.cpIsContact" />
            </span>
          </td>
          <td>
            <span class="wallet-cell">
              <span class="dot" :style="{ background: colorFor(r.walletColor).fg }"></span>
              <span class="wallet-lbl">{{ r.walletLabel }}</span>
            </span>
          </td>
          <td class="num time">{{ fmtRelative(r.blockTime) }}</td>
        </tr>
      </tbody>
    </table>
  </section>
</template>

<style scoped>
.card {
  position: relative;
  min-height: 240px;
  background: var(--color-bg-elev);
  border: 12px solid var(--color-bg-elev);
  outline: 1px solid var(--color-border);
  border-radius: 10px;
  padding: 10px 12px;
  box-shadow: var(--shadow-card);
}
.head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
.title { margin: 0; font-size: 16px; font-weight: 600; }
.updating { font-size: 11px; color: var(--color-fg-faint); }

table { width: 100%; font-size: 13px; }
thead th {
  text-align: left; font-weight: 600;
  font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em;
  color: var(--color-fg-faint); padding: 14px 14px;
  border-bottom: 1px solid var(--color-border);
}
thead th.sortable { cursor: pointer; user-select: none; }
thead th.sortable:hover { color: var(--color-fg); }
tbody td { padding: 14px 14px; border-bottom: 1px solid var(--color-border); }
.num { text-align: right; }

.dir { font-weight: 600; font-size: 11px; letter-spacing: 0.04em; }
.dir.in { color: var(--color-success); }
.dir.out { color: var(--color-danger); }
.sym { color: var(--color-fg-muted); margin-left: 4px; font-size: 12px; }
.pos { color: var(--color-success); }
.neg { color: var(--color-danger); }
.badge {
  font-size: 10px; text-transform: uppercase; letter-spacing: 0.04em;
  padding: 2px 6px; border-radius: 999px;
  background: var(--color-surface-2); color: var(--color-fg-muted);
  white-space: nowrap;
}
.cp-cell { display: inline-flex; align-items: center; gap: 6px; }
.cp-prep { color: var(--color-fg-faint); font-size: 11px; }
.wallet-cell { display: inline-flex; align-items: center; gap: 6px; }
.dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
.wallet-lbl { font-size: 12px; color: var(--color-fg-muted); }
.time { font-size: 12px; color: var(--color-fg-faint); white-space: nowrap; }

.skeleton-block {
  position: absolute; inset: 18px 20px;
  border-radius: 8px;
  background: linear-gradient(90deg, var(--color-bg-elev) 0%, var(--color-surface) 50%, var(--color-bg-elev) 100%);
  background-size: 200% 100%;
  animation: shimmer 1.4s linear infinite;
}
@keyframes shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
.empty { display: grid; place-items: center; min-height: 200px; color: var(--color-fg-faint); font-size: 13px; }
.error { display: flex; gap: 8px; align-items: center; padding: 16px 0; color: var(--color-danger); font-size: 13px; }
.link { background: none; border: 0; padding: 0; color: var(--color-accent); cursor: pointer; font-size: 12px; }

@media (max-width: 720px) {
  /* Allow horizontal scroll instead of cramping the columns. */
  table { display: block; overflow-x: auto; white-space: nowrap; }
}
</style>
