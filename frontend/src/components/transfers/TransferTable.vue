<script setup lang="ts">
import { computed, ref } from 'vue';
import { useTransfersStore } from '@/stores/transfers';
import { housekeepingGroupKey, mevGroupKey } from '@/lib/transfer-groups';
import { useWallets } from '@/composables/useWallets';
import type { Transfer, TransferDirection } from '@/types/api';
import { colorFor, abbreviateLabel } from '@/lib/wallet-colors';
import { formatUsd } from '@/lib/format';
import TransferRow from './TransferRow.vue';
import TransferActionsMenu from './TransferActionsMenu.vue';
import ExplainButton from './ExplainButton.vue';
import WalletAddress from '@/components/common/WalletAddress.vue';
import TableSkeleton from '@/components/common/TableSkeleton.vue';
import { protocolLabelForType } from '@/lib/protocol-by-tx-type';
import { useLabelCrypto } from '@/composables/useLabelCrypto';

const props = withDefaults(
  defineProps<{
    /** Phone view: only Wallet / Time / Amount / Value columns, no h-scroll. */
    compact?: boolean;
  }>(),
  { compact: false },
);

const store = useTransfersStore();
const lc = useLabelCrypto();

// Own-wallet label on a transfer row → ciphertext when encryption is on.
function ownWalletLabel(t: Transfer): string | null {
  if (!t.walletLabel) return null;
  const addr = t.direction === 'in' ? t.toAddress : t.fromAddress;
  return lc.displayLabel(t.walletLabel, addr);
}

// Only `wallet` / `contact` counterparty labels are user-stored (encryptable);
// `known` / `identity` / `tx_source` are server-generated public names.
function cpLabel(
  raw: string | null,
  kind: Transfer['counterpartyLabelKind'],
  address: string,
): string | null {
  if (!raw) return raw;
  return kind === 'wallet' || kind === 'contact' ? lc.displayLabel(raw, address) : raw;
}

interface SwapSide {
  primarySymbol: string | null;
  primaryAmountRaw: bigint;
  primaryDecimals: number;
  /** Number of distinct mints aggregated under this side. >1 → +N more pill. */
  mintCount: number;
  /** Canonical USD for *both* sides — derived from the larger of the two
   *  raw side-totals so slippage / missing prices don't show as imbalance. */
  totalUsd: number;
  counterparty: string;
  counterpartyLabel: string | null;
  counterpartyLabelKind: Transfer['counterpartyLabelKind'];
  counterpartyColor: string | null;
}

interface Group {
  id: string;
  signature: string;
  type: string;
  /** `swap`: legs of one signature (COLLAPSIBLE_TYPES); `housekeeping`: Jito per-epoch housekeeping txs of one wallet. */
  kind: 'swap' | 'housekeeping' | 'mev';
  epoch: number | null;
  rows: Transfer[];
  size: number;
  /** Strict 2-row swap summary: one OUT side, one IN side. */
  summary: { out: SwapSide | null; in_: SwapSide | null };
}

const expanded = ref<Set<string>>(new Set());

const SOL_MINT_NATIVE = 'So11111111111111111111111111111111111111111';
const WSOL_MINT = 'So11111111111111111111111111111111111111112';

// Multi-leg transactions whose individual legs are economically meaningless on
// their own — only the per-mint net matters. SWAP is the obvious one; Kamino
// flash-loans (FLASH_REPAY_*/FLASH_BORROW_*) emit a borrow-leg + N internal
// hops + repay-leg of the same mint that sum to zero, leaving only the actual
// gain/loss visible after netting. Marginfi flash-loans surface as a single
// FLASH_LOAN_END type carrying every leg (borrow + swap hops + repay).
const COLLAPSIBLE_TYPES = new Set([
  'SWAP',
  'FLASH_REPAY_RESERVE_LIQUIDITY',
  'FLASH_BORROW_RESERVE_LIQUIDITY',
  'FLASH_LOAN_END',
]);

function collapsedTypeBadge(g: Group, direction: TransferDirection): string {
  const dir = direction === 'in' ? 'IN' : 'OUT';
  if (g.kind === 'housekeeping') return `JITO OPS ${dir}`;
  if (g.kind === 'mev') return `MEV ${dir}`;
  if (g.type === 'SWAP') return `SWAP ${dir}`;
  return `NET ${dir}`;
}

function isGroupable(g: Group): boolean {
  return g.kind !== 'swap' || COLLAPSIBLE_TYPES.has(g.type);
}

const { wallets: ownWallets } = useWallets();
const validatorOf = (walletId: string): string | null | undefined => ownWallets.value.find((w) => w.id === walletId)?.validatorId;

// SOL ↔ wSOL collapse is NOT done by simple key-merge because adding signed
// nets can double-count: Jupiter often surfaces both wSOL and unwrapped SOL
// legs for the same physical receive (one of them is a transit hop). The
// post-processor in buildSummary handles the merge correctly.

function buildSummary(rows: Transfer[]): Group['summary'] {
  interface Acc {
    netRaw: bigint;
    /** Signed USD: + when leg is IN, − when leg is OUT. */
    netUsd: number;
    symbol: string | null;
    decimals: number;
    bestCpIn: string;
    bestCpInLabel: string | null;
    bestCpInKind: Transfer['counterpartyLabelKind'];
    bestCpInColor: string | null;
    bestCpInRaw: bigint;
    bestCpOut: string;
    bestCpOutLabel: string | null;
    bestCpOutKind: Transfer['counterpartyLabelKind'];
    bestCpOutColor: string | null;
    bestCpOutRaw: bigint;
  }
  const acc = new Map<string, Acc>();
  for (const r of rows) {
    const cur =
      acc.get(r.mint) ??
      ({
        netRaw: 0n,
        netUsd: 0,
        symbol: r.symbol,
        decimals: r.decimals,
        bestCpIn: '',
        bestCpInLabel: null,
        bestCpInKind: null,
        bestCpInColor: null,
        bestCpInRaw: 0n,
        bestCpOut: '',
        bestCpOutLabel: null,
        bestCpOutKind: null,
        bestCpOutColor: null,
        bestCpOutRaw: 0n,
      } as Acc);
    const raw = BigInt(r.amountRaw);
    const usdLeg = r.priceUsd ? Number(r.amount) * Number(r.priceUsd) : 0;
    if (r.direction === 'in') {
      cur.netRaw += raw;
      cur.netUsd += usdLeg;
      if (raw > cur.bestCpInRaw) {
        cur.bestCpInRaw = raw;
        cur.bestCpIn = r.fromAddress;
        cur.bestCpInLabel = r.counterpartyLabel;
        cur.bestCpInKind = r.counterpartyLabelKind;
        cur.bestCpInColor = r.counterpartyColor;
      }
    } else {
      cur.netRaw -= raw;
      cur.netUsd -= usdLeg;
      if (raw > cur.bestCpOutRaw) {
        cur.bestCpOutRaw = raw;
        cur.bestCpOut = r.toAddress;
        cur.bestCpOutLabel = r.counterpartyLabel;
        cur.bestCpOutKind = r.counterpartyLabelKind;
        cur.bestCpOutColor = r.counterpartyColor;
      }
    }
    if (!cur.symbol && r.symbol) cur.symbol = r.symbol;
    acc.set(r.mint, cur);
  }

  // ── SOL ↔ wSOL collapse ──────────────────────────────────────────────────
  // If the same swap touched both native SOL and wSOL, decide whether to
  // *sum* or *take max* based on net signs:
  //   - opposite signs → genuine wrap/unwrap, sum the nets (often → 0).
  //   - same sign → Helius surfaced the same physical movement twice
  //     (Jupiter wrap-then-unwrap inside the route). Take max-abs and drop
  //     the duplicate so the wallet isn't credited / debited twice.
  const sol = acc.get(SOL_MINT_NATIVE);
  const wsol = acc.get(WSOL_MINT);
  if (sol && wsol) {
    const solAbs = sol.netRaw < 0n ? -sol.netRaw : sol.netRaw;
    const wsolAbs = wsol.netRaw < 0n ? -wsol.netRaw : wsol.netRaw;
    const sameSign = sol.netRaw !== 0n && wsol.netRaw !== 0n &&
      ((sol.netRaw < 0n) === (wsol.netRaw < 0n));
    if (sameSign) {
      const winner = wsolAbs > solAbs ? wsol : sol;
      acc.delete(WSOL_MINT);
      acc.set(SOL_MINT_NATIVE, { ...winner, symbol: 'SOL' });
    } else {
      sol.netRaw += wsol.netRaw;
      sol.netUsd += wsol.netUsd;
      sol.symbol = 'SOL';
      acc.delete(WSOL_MINT);
    }
  } else if (wsol && !sol) {
    acc.delete(WSOL_MINT);
    acc.set(SOL_MINT_NATIVE, { ...wsol, symbol: 'SOL' });
  } else if (sol) {
    sol.symbol = sol.symbol ?? 'SOL';
  }

  // Aggregate per side. We pick the dominant mint on each side as the
  // representative; if multiple mints land on a side, the others surface as
  // "+ N more" in the UI.
  let outMintCount = 0;
  let inMintCount = 0;
  let totalOutUsd = 0;
  let totalInUsd = 0;
  type Best = { rawAbs: bigint; symbol: string | null; decimals: number; cp: string; cpLabel: string | null; cpKind: Transfer['counterpartyLabelKind']; cpColor: string | null };
  let bestOut: Best | null = null;
  let bestIn: Best | null = null;

  for (const v of acc.values()) {
    if (v.netRaw === 0n) continue;
    const rawAbs = v.netRaw < 0n ? -v.netRaw : v.netRaw;
    if (v.netRaw < 0n) {
      outMintCount += 1;
      totalOutUsd += -v.netUsd;
      if (!bestOut || rawAbs > bestOut.rawAbs) {
        bestOut = {
          rawAbs,
          symbol: v.symbol,
          decimals: v.decimals,
          cp: v.bestCpOut,
          cpLabel: v.bestCpOutLabel,
          cpKind: v.bestCpOutKind,
          cpColor: v.bestCpOutColor,
        };
      }
    } else {
      inMintCount += 1;
      totalInUsd += v.netUsd;
      if (!bestIn || rawAbs > bestIn.rawAbs) {
        bestIn = {
          rawAbs,
          symbol: v.symbol,
          decimals: v.decimals,
          cp: v.bestCpIn,
          cpLabel: v.bestCpInLabel,
          cpKind: v.bestCpInKind,
          cpColor: v.bestCpInColor,
        };
      }
    }
  }

  // Canonical USD = the larger of the two side-totals (defends against
  // missing prices on one side and against slippage/fee divergence). The
  // swap itself defines the rate, so we display the same number on both
  // legs even when feed prices disagree.
  const canonical = Math.max(totalOutUsd, totalInUsd);

  return {
    out: bestOut
      ? {
          primarySymbol: bestOut.symbol,
          primaryAmountRaw: bestOut.rawAbs,
          primaryDecimals: bestOut.decimals,
          mintCount: outMintCount,
          totalUsd: canonical,
          counterparty: bestOut.cp,
          counterpartyLabel: bestOut.cpLabel,
          counterpartyLabelKind: bestOut.cpKind,
          counterpartyColor: bestOut.cpColor,
        }
      : null,
    in_: bestIn
      ? {
          primarySymbol: bestIn.symbol,
          primaryAmountRaw: bestIn.rawAbs,
          primaryDecimals: bestIn.decimals,
          mintCount: inMintCount,
          totalUsd: canonical,
          counterparty: bestIn.cp,
          counterpartyLabel: bestIn.cpLabel,
          counterpartyLabelKind: bestIn.cpKind,
          counterpartyColor: bestIn.cpColor,
        }
      : null,
  };
}

const groups = computed<Group[]>(() => {
  const out: Group[] = [];
  let current: Group | null = null;
  // Housekeeping rows of one epoch are interleaved with MEV claims and the epoch's synthetic rows, so they are
  // pooled by key across the whole page and shown where the newest one sits.
  const pooled = new Map<string, Group>();
  for (const t of store.items) {
    const hk = housekeepingGroupKey(t);
    const mev = hk == null ? mevGroupKey(t, validatorOf) : null;
    const key = hk ?? mev;
    if (key != null) {
      const g = pooled.get(key);
      if (g) {
        g.rows.push(t);
        g.size += 1;
      } else {
        const fresh: Group = { id: key, signature: t.signature, type: t.type, kind: hk != null ? 'housekeeping' : 'mev', epoch: t.epoch, rows: [t], size: 1, summary: { out: null, in_: null } };
        pooled.set(key, fresh);
        out.push(fresh);
      }
      current = null;
      continue;
    }
    const groupable = COLLAPSIBLE_TYPES.has(t.type);
    if (groupable && current && current.signature === t.signature && current.type === t.type) {
      current.rows.push(t);
      current.size += 1;
      continue;
    }
    current = {
      id: `${t.signature}-${t.id}`,
      signature: t.signature,
      type: t.type,
      kind: 'swap',
      epoch: t.epoch,
      rows: [t],
      size: 1,
      summary: { out: null, in_: null },
    };
    out.push(current);
    if (!groupable) current = null;
  }
  for (const g of out) {
    if (isGroupable(g) && g.size > 1) {
      g.summary = buildSummary(g.rows);
      // Override the per-leg counterparty when the tx-type maps to a
      // canonical protocol. Kamino flash-loans pick `bestOut.cp` from a
      // routing PDA (FPRR…1kZY etc.); replacing the label with the
      // protocol name lets the user see "Kamino Lend" instead of
      // "FPRR…1kZY" — which is the actual answer to "where did the
      // money go".
      const protocol = protocolLabelForType(g.type);
      if (protocol) {
        // Protocol override replaces the address-level label, so clear the
        // own-wallet kind/color too — otherwise the account ring would cling
        // to a protocol name it no longer describes.
        if (g.summary.out) { g.summary.out.counterpartyLabel = protocol; g.summary.out.counterpartyLabelKind = null; g.summary.out.counterpartyColor = null; }
        if (g.summary.in_) { g.summary.in_.counterpartyLabel = protocol; g.summary.in_.counterpartyLabelKind = null; g.summary.in_.counterpartyColor = null; }
      }
    }
  }
  return out;
});

function fmtAmount(raw: bigint, decimals: number): string {
  const s = raw.toString().padStart(decimals + 1, '0');
  const i = s.length - decimals;
  const whole = s.slice(0, i);
  const frac = decimals === 0 ? '' : s.slice(i).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

function fmtUsd(v: number): string {
  return formatUsd(Math.abs(v));
}

function fmtTime(ts: string): string {
  const full = new Date(ts).toISOString().replace('T', ' ').slice(0, 16);
  // Compact view: date only — "2026-07-16" — to fit the phone column.
  return props.compact ? full.slice(0, 10) : full;
}


function expand(id: string): void {
  const next = new Set(expanded.value);
  next.add(id);
  expanded.value = next;
}
function collapse(id: string): void {
  const next = new Set(expanded.value);
  next.delete(id);
  expanded.value = next;
}

function isCollapsed(g: Group): boolean {
  return isGroupable(g) && g.size > 1 && !expanded.value.has(g.id);
}

function position(g: Group, idx: number): 'first' | 'middle' | 'last' | 'only' {
  if (g.size === 1) return 'only';
  if (idx === 0) return 'first';
  if (idx === g.size - 1) return 'last';
  return 'middle';
}

interface RenderRow {
  side: SwapSide;
  direction: TransferDirection;
  isFirst: boolean;
  isLast: boolean;
}

function visibleSides(g: Group): RenderRow[] {
  const result: RenderRow[] = [];
  if (g.summary.out) result.push({ side: g.summary.out, direction: 'out', isFirst: true, isLast: false });
  if (g.summary.in_) result.push({ side: g.summary.in_, direction: 'in', isFirst: result.length === 0, isLast: true });
  if (result.length > 0) result[result.length - 1]!.isLast = true;
  return result;
}
</script>

<template>
  <div class="wrap">
    <p v-if="store.error" class="error">{{ store.error }}</p>
    <table v-if="store.items.length > 0" :class="{ compact }">
      <thead>
        <tr>
          <th>Wallet</th>
          <th class="cat-cell">Category</th>
          <th>Time</th>
          <th class="dir-cell">Dir.</th>
          <th class="num">Amount</th>
          <th class="num">Value</th>
          <th class="type-cell">Type</th>
          <th class="cp-td">Counterparty</th>
          <th class="actions"></th>
        </tr>
      </thead>
      <tbody>
        <template v-for="g in groups" :key="g.id">
          <!-- Collapsed: SWAP shown as exactly two rows (one OUT, one IN) with
               matching USD value defined by the swap itself. -->
          <template v-if="isCollapsed(g)">
            <tr
              v-for="(r, i) in visibleSides(g)"
              :key="`${g.id}-${r.direction}`"
              class="summary"
              :class="{ first: r.isFirst, last: r.isLast }"
            >
              <td class="wallet-cell">
                <span
                  v-if="r.isFirst"
                  class="wallet-pill"
                  :style="{ '--swatch': colorFor(g.rows[0]!.walletColor).fg }"
                >
                  <span class="dot"></span>
                  <span class="lbl">{{ abbreviateLabel(ownWalletLabel(g.rows[0]!)) }}</span>
                  <span class="wallet-tip" role="tooltip">
                    <strong>{{ ownWalletLabel(g.rows[0]!) ?? '—' }}</strong>
                    <span class="addr">{{
                      g.rows[0]!.direction === 'in'
                        ? g.rows[0]!.toAddress
                        : g.rows[0]!.fromAddress
                    }}</span>
                  </span>
                </span>
              </td>
              <!-- Categories are per-leg in the collapsed view we leave the
                   summary cell empty; users expand the swap to assign per
                   leg if they really want. -->
              <td class="cat-cell"></td>
              <td class="time mono">{{ r.isFirst ? fmtTime(g.rows[0]!.blockTime) : '' }}</td>
              <td class="dir-cell">
                <span class="dir-pill" :class="r.direction">
                  {{ r.direction === 'in' ? 'IN' : 'OUT' }}
                </span>
              </td>
              <td class="num">
                <span class="amount" :class="r.direction">
                  {{ (r.direction === 'in' ? '+' : '−') + fmtAmount(r.side.primaryAmountRaw, r.side.primaryDecimals) }}
                  <span class="sym">{{ r.side.primarySymbol ?? '—' }}</span>
                  <span v-if="r.side.mintCount > 1" class="more">+{{ r.side.mintCount - 1 }}</span>
                </span>
              </td>
              <td class="value mono num">{{ fmtUsd(r.side.totalUsd) }}</td>
              <td class="type-cell">
                <span class="badge swap">{{ collapsedTypeBadge(g, r.direction) }}</span>
              </td>
              <td class="cp-td">
                <!-- Epoch groups: the epoch chip itself is the toggle, no leg count. -->
                <button
                  v-if="i === 0 && g.kind !== 'swap'"
                  class="epoch-chip epoch-toggle mono"
                  type="button"
                  :title="`${g.kind === 'mev' ? 'Jito MEV of this epoch: commission claim plus the tip-distribution account rent' : 'Jito tip housekeeping of this epoch'} — show the ${g.size} transactions`"
                  @click="expand(g.id)"
                >
                  Epoch {{ g.epoch }}
                  <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
                    <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                </button>
                <button
                  v-else-if="i === 0"
                  class="expand-btn"
                  type="button"
                  :title="`Show all ${g.size} legs`"
                  @click="expand(g.id)"
                >
                  <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
                    <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                  {{ g.size }} legs
                </button>
                <WalletAddress
                  v-else
                  class="cp-faint"
                  :address="r.side.counterparty"
                  :label="cpLabel(r.side.counterpartyLabel, r.side.counterpartyLabelKind, r.side.counterparty)"
                  :ring-color="r.side.counterpartyLabelKind === 'wallet' ? colorFor(r.side.counterpartyColor).fg : null"
                  :contact="r.side.counterpartyLabelKind === 'contact'"
                />
              </td>
              <td class="actions">
                <!-- Housekeeping groups span many signatures: no single tx to explain or act on. -->
                <template v-if="r.isFirst && g.kind === 'swap'">
                  <!-- Collapsed groups (SWAP / FLASH_*) are multi-leg by
                       construction → always complex enough to warrant the
                       Explain button. -->
                  <ExplainButton :signature="g.rows[0]!.signature" />
                  <TransferActionsMenu
                    :transfer="g.rows[0]!"
                    @toggle-visible="(id, vis) => store.setVisibility(id, vis)"
                  />
                </template>
              </td>
            </tr>
          </template>

          <!-- Expanded (or single leg / non-collapsible type): all rows verbatim -->
          <template v-else>
            <template v-for="(t, idx) in g.rows" :key="t.id">
              <TransferRow
                :transfer="t"
                :grouped="g.size > 1 && isGroupable(g)"
                :position="position(g, idx)"
                :leg-count="g.size"
                :compact="compact"
                @toggle-visible="(id, vis) => store.setVisibility(id, vis)"
              />
              <!-- Note sub-row rendered as a direct sibling of <tbody> so
                   the colspan layout actually merges all columns. Used to
                   live inside TransferRow as a fragment second-root, which
                   the table layout was collapsing back into one column. -->
              <tr
                v-if="t.note"
                class="note-row"
                :class="{ hidden: !t.visible }"
              >
                <!-- Empty Wallet-column cell so the visible content starts
                     under the Category column. Both cells carry the same
                     bottom border so the separator line still runs the
                     full row width. -->
                <td class="note-spacer"></td>
                <td class="note-cell" colspan="8">
                  <span class="note-text">{{ t.note }}</span>
                </td>
              </tr>
            </template>
            <tr v-if="g.size > 1 && isGroupable(g)" class="collapse-row">
              <td colspan="9">
                <button class="collapse-btn" type="button" @click="collapse(g.id)">
                  <svg width="10" height="10" viewBox="0 0 12 12" fill="none" style="transform: rotate(180deg);">
                    <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                  {{ g.kind !== 'swap' ? `Collapse ${g.size} transactions into one epoch row` : `Collapse ${g.size} legs into net summary` }}
                </button>
              </td>
            </tr>
          </template>
        </template>
      </tbody>
    </table>
    <!-- Skeleton only during the *initial* load (no items yet). On refetch
         keep the existing rows visible — the table sits behind a fading
         opacity via .loading-active so the user doesn't see a flash of
         empty content for a 100ms refresh. -->
    <TableSkeleton v-else-if="store.loading" :columns="11" :rows="8" />
    <p v-else class="empty">No transfers match the current filters.</p>
  </div>
</template>

<style scoped>
/* Match dashboard `.card` chrome — same border / outline / radius /
   padding / shadow / bg so the transfers shell reads identically. */
.wrap {
  position: relative;
  background: var(--color-bg-elev);
  border: 12px solid var(--color-bg-elev);
  outline: 1px solid var(--color-border);
  border-radius: 10px;
  padding: 10px 12px;
  /* Wide ledger table scrolls WITHIN its card on narrow screens instead of
     blowing out the page width (mobile). */
  overflow-x: auto;
  overflow-y: visible;
  box-shadow: var(--shadow-card);
}
table {
  width: 100%;
  min-width: 560px;
  border-collapse: separate; border-spacing: 0;
}
/* ── Compact (phone) view: only Wallet / Time / Amount / Value. The table
   fits the screen width — no horizontal scroll. :deep() reaches the cells
   rendered by TransferRow. */
table.compact { min-width: 0; }
table.compact th.cat-cell,
table.compact th.dir-cell,
table.compact th.type-cell,
table.compact th.cp-td,
table.compact th.actions,
table.compact :deep(td.cat-cell),
table.compact :deep(td.dir-cell),
table.compact :deep(td.type-cell),
table.compact :deep(td.cp-td),
table.compact :deep(td.actions) {
  display: none;
}
table.compact th,
table.compact :deep(td) {
  padding-left: 4px;
  padding-right: 4px;
}
table.compact :deep(td.time) { font-size: 11px; }
/* Wallet and Time hug their content so there's no dead gap between them;
   Amount takes the remaining width. */
table.compact th:first-child,
table.compact :deep(td.wallet-cell) { width: 1%; }
table.compact :deep(td.time) { width: 1%; }
/* Breathing room on the outer edges of each row. */
table.compact th:first-child,
table.compact :deep(td:first-child) { padding-left: 10px; }
table.compact th:last-of-type,
table.compact :deep(td.value) { padding-right: 10px; }
/* Slightly slimmer card gutters buy the last few px the amounts need. */
.wrap:has(table.compact) { padding-left: 6px; padding-right: 6px; }
/* Amounts can be long (8008.224925 PYUSD) — let them wrap softly instead
   of forcing the row wide. Dates stay on one line. */
table.compact :deep(td) { white-space: normal; }
table.compact :deep(td.time) { white-space: nowrap; }
th {
  text-align: left;
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--color-fg-faint);
  padding: 14px 14px;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-bg-elev);
  font-weight: 600;
}
.num {
  text-align: right;
}

.wallet-cell {
  white-space: nowrap;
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

tr.summary {
  transition: background-color 100ms;
}
tr.summary:hover {
  background: var(--color-surface);
}
tr.summary td {
  padding: 14px 14px;
  border-bottom: 1px solid var(--color-border);
  font-size: 12.5px;
  vertical-align: middle;
  color: var(--color-fg);
}
tr.summary:not(.last) td {
  border-bottom-color: transparent;
}
tr.summary .time {
  color: var(--color-fg-muted);
  white-space: nowrap;
  font-size: 12px;
}
tr.summary .value {
  text-align: right;
  color: var(--color-fg-muted);
  font-size: 12px;
}
tr.summary .dir-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.06em;
}
tr.summary .dir-pill.in {
  background: var(--color-success-soft);
  color: var(--color-success);
  border: 1px solid rgba(93, 139, 110, 0.22);
}
tr.summary .dir-pill.out {
  background: var(--color-danger-soft);
  color: var(--color-danger);
  border: 1px solid rgba(184, 90, 80, 0.22);
}
tr.summary .amount {
  font-family: 'JetBrains Mono', ui-monospace, 'SFMono-Regular', Menlo, monospace;
  font-size: 12px;
}
tr.summary .amount.in {
  color: var(--color-success);
}
tr.summary .amount.out {
  color: var(--color-danger);
}
tr.summary .sym {
  color: var(--color-fg-muted);
  font-size: 11px;
  margin-left: 2px;
}
tr.summary .more {
  display: inline-block;
  margin-left: 6px;
  padding: 1px 5px;
  background: var(--color-surface-2);
  border: 1px solid var(--color-border);
  border-radius: 4px;
  font-size: 10px;
  color: var(--color-fg-muted);
  font-family: inherit;
}
tr.summary .badge.swap {
  display: inline-block;
  font-size: 10px;
  padding: 3px 8px;
  border-radius: 5px;
  background: var(--color-accent-soft);
  border: 1px solid color-mix(in srgb, var(--color-accent) 25%, transparent);
  color: var(--color-accent);
  letter-spacing: 0.04em;
  font-weight: 600;
  text-transform: uppercase;
}
tr.summary .epoch-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1px 8px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  font-size: 11px;
  color: var(--color-fg-muted);
  white-space: nowrap;
}
tr.summary .epoch-toggle {
  background: transparent;
  cursor: pointer;
  transition: color 120ms, border-color 120ms;
}
tr.summary .epoch-toggle:hover {
  color: var(--color-fg);
  border-color: var(--color-border-strong);
}
tr.summary .cp-faint {
  font-family: 'JetBrains Mono', ui-monospace, 'SFMono-Regular', Menlo, monospace;
  color: var(--color-fg-faint);
  font-size: 11.5px;
}

.expand-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  background: transparent;
  border: 1px dashed var(--color-border-strong);
  border-radius: 6px;
  color: var(--color-fg-muted);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
  transition: color 120ms, border-color 120ms;
}
.expand-btn:hover {
  color: var(--color-accent);
  border-color: var(--color-accent);
}

tr.collapse-row td {
  padding: 6px 14px 10px;
  background: transparent;
  border-bottom: 1px solid var(--color-border);
  text-align: right;
  padding-right: 56px;
}
.collapse-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  background: transparent;
  border: 1px dashed var(--color-border-strong);
  border-radius: 6px;
  color: var(--color-fg-muted);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}
.collapse-btn:hover {
  color: var(--color-accent);
  border-color: var(--color-accent);
}

.actions {
  text-align: right;
  width: 1%;
  white-space: nowrap;
}

.empty {
  padding: 32px;
  text-align: center;
  color: var(--color-fg-muted);
  margin: 0;
  font-size: 13px;
}
.error {
  color: var(--color-danger);
  padding: 12px 16px;
  margin: 0;
}

/* Note sub-row — appended in this template directly after a TransferRow
   when the transfer carries a free-form note. Lives here (not in
   TransferRow's scoped styles) so a single <td colspan=9> reaches every
   column and the note actually spans the full row width. */
/* Both cells share the same border-bottom so the line runs the full row
   width even though the visible content starts in column 2 (Category). */
.note-row td {
  border-bottom: 1px solid var(--color-border);
  background: transparent;
  padding: 4px 14px 9px;
}
.note-spacer { padding: 0; }
.note-row.hidden { opacity: 0.45; }
/* td stays a table-cell so colspan actually merges columns. Icon + text
   are inline — no flex anywhere in the note row. */
.note-cell {
  font-size: 12px;
  color: var(--color-fg-muted);
}
.note-text {
  white-space: pre-wrap;
  word-break: break-word;
  font-family: 'JetBrains Mono', ui-monospace, 'SFMono-Regular', Menlo, monospace;
  font-size: 11.5px;
  font-weight: 300;
  letter-spacing: 0.01em;
}
</style>
