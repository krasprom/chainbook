<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { DefiPositionKind, Holding, KaminoMeta, Wallet } from '@/types/api';
import { isKaminoSyntheticMint } from '@/types/api';
import { colorForMint, shortMint } from '@/lib/dashboard-defaults';
import { formatUsdCompact } from '@/lib/format';
import { useLabelCrypto } from '@/composables/useLabelCrypto';
import LoadingOverlay from '@/components/common/LoadingOverlay.vue';
import TableSkeleton from '@/components/common/TableSkeleton.vue';

const lc = useLabelCrypto();

const props = defineProps<{
  holdings: Holding[];
  totalUsd: number;
  loading: boolean;
  wallets: Wallet[];
}>();

const walletLabelById = computed(() => {
  const m = new Map<string, string>();
  for (const w of props.wallets) {
    const fallback = w.address.length > 10 ? `${w.address.slice(0, 4)}…${w.address.slice(-4)}` : w.address;
    m.set(w.id, w.label ? lc.displayLabel(w.label, w.address) : fallback);
  }
  return m;
});

function kindLabel(k: DefiPositionKind): string {
  if (k === 'kvault') return 'Vault';
  if (k === 'clmm') return 'CLMM';
  if (k === 'farm_stake') return 'Farm';
  if (k === 'klend_supply') return 'Supply';
  if (k === 'klend_borrow') return 'Borrow';
  if (k === 'klend_multiply') return 'Multiply';
  if (k === 'klend_long') return 'Long';
  if (k === 'klend_short') return 'Short';
  if (k === 'dlmm') return 'DLMM';
  if (k === 'damm_v2') return 'DAMM v2';
  if (k === 'm3m3_stake') return 'm3m3';
  if (k === 'perp_long') return 'Perp Long';
  if (k === 'perp_short') return 'Perp Short';
  if (k === 'limit_order') return 'Limit';
  if (k === 'dca') return 'DCA';
  if (k === 'stake_account') return 'Stake';
  return k;
}

const TOP_N = 5;

interface Slice { mint: string; symbol: string; valueUsd: number; share: number; color: string; isOther: boolean; otherCount?: number }

/** Top-N priced holdings + an "Other" bucket — feeds the stacked bar. */
const barSlices = computed<Slice[]>(() => {
  const priced = props.holdings.filter((h) => h.valueUsd !== null && h.valueUsd > 0);
  const total = priced.reduce((s, h) => s + (h.valueUsd ?? 0), 0);
  if (total === 0) return [];
  const sorted = [...priced].sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0));
  const top = sorted.slice(0, TOP_N);
  const rest = sorted.slice(TOP_N);
  const out: Slice[] = top.map((h) => ({
    mint: h.mint,
    symbol: h.symbol ?? shortMint(h.mint),
    valueUsd: h.valueUsd ?? 0,
    share: ((h.valueUsd ?? 0) / total) * 100,
    color: colorForMint(h.mint),
    isOther: false,
  }));
  if (rest.length > 0) {
    const restSum = rest.reduce((s, h) => s + (h.valueUsd ?? 0), 0);
    out.push({
      mint: '__other__',
      symbol: 'Other',
      valueUsd: restSum,
      share: (restSum / total) * 100,
      color: 'var(--color-fg-faint)',
      isOther: true,
      otherCount: rest.length,
    });
  }
  return out;
});

interface TableRow {
  mint: string;
  symbol: string;
  balance: string;
  priceUsd: number | null;
  delta24hPct: number | null;
  /** null when valueUsd is missing — table still shows the row, with "—" cells. */
  valueUsd: number | null;
  share: number | null;
  color: string;
  logoUri: string | null;
  walletsCount: number;
  source: 'ledger' | 'onchain';
  /** USD attributable to DeFi positions (Kamino vaults / CLMM / klend
   *  supply, Meteora DLMM / DAMM v2 / m3m3 stake). Drives the DeFi cell. */
  defiUsd: number;
  /** Per-position breakdown for the DeFi-cell tooltip. */
  defiSources: NonNullable<Holding['defiSources']>;
  /** Synthetic-row metadata (klend obligation aggregated as a single row). */
  kaminoMeta: KaminoMeta | null;
  /** Jupiter verified-tokens index status — see Holding.isJupiterVerified. */
  isJupiterVerified: boolean | null;
}

/** EVERY holding (priced and unpriced) — priced rows come first, sorted by
 *  value desc; unpriced come after, sorted by symbol. Share % is computed
 *  against the priced total, so unpriced rows show "—" for share/value. */
const tableRows = computed<TableRow[]>(() => {
  const all = props.holdings;
  if (all.length === 0) return [];
  const pricedTotal = all.reduce(
    (s, h) => s + (h.valueUsd !== null && h.valueUsd > 0 ? h.valueUsd : 0),
    0,
  );
  const priced = all
    .filter((h) => h.valueUsd !== null && h.valueUsd > 0)
    .sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0));
  const unpriced = all
    .filter((h) => !(h.valueUsd !== null && h.valueUsd > 0))
    .sort((a, b) => {
      const sa = a.symbol ?? shortMint(a.mint);
      const sb = b.symbol ?? shortMint(b.mint);
      return sa.localeCompare(sb);
    });
  return [...priced, ...unpriced].map((h) => {
    const valued = h.valueUsd !== null && h.valueUsd > 0;
    const defiUsd = (h.defiSources ?? []).reduce((sum, s) => sum + s.valueUsd, 0);
    return {
      mint: h.mint,
      symbol: h.symbol ?? shortMint(h.mint),
      balance: h.balance,
      priceUsd: h.priceUsd,
      delta24hPct: h.delta24hPct,
      valueUsd: valued ? (h.valueUsd as number) : null,
      share: valued && pricedTotal > 0 ? ((h.valueUsd as number) / pricedTotal) * 100 : null,
      color: colorForMint(h.mint),
      logoUri: h.logoUri,
      walletsCount: h.walletIds.length,
      source: h.source,
      defiUsd,
      defiSources: h.defiSources ?? [],
      kaminoMeta: h.kaminoMeta ?? null,
      isJupiterVerified: h.isJupiterVerified ?? null,
    };
  });
});

interface DefiGroup {
  walletId: string;
  walletLabel: string;
  subtotalUsd: number;
  entries: NonNullable<Holding['defiSources']>;
}

/** Per-wallet breakdown for the DeFi popover. */
function defiBreakdown(r: TableRow): DefiGroup[] {
  if (r.defiSources.length === 0) return [];
  const byWallet = new Map<string, NonNullable<Holding['defiSources']>>();
  for (const s of r.defiSources) {
    const arr = byWallet.get(s.walletId) ?? [];
    arr.push(s);
    byWallet.set(s.walletId, arr);
  }
  const out: DefiGroup[] = [];
  for (const [walletId, list] of byWallet) {
    out.push({
      walletId,
      walletLabel: walletLabelById.value.get(walletId) ?? shortMint(walletId),
      subtotalUsd: list.reduce((s, x) => s + x.valueUsd, 0),
      entries: list,
    });
  }
  return out;
}

// ─── Popover open state ────────────────────────────────────────────────────
// Click on the DeFi cell pins the popover open. Hover still works via CSS.
// One open at a time across the table. Click outside / Esc closes.
const openMint = ref<string | null>(null);
function togglePopover(mint: string): void {
  openMint.value = openMint.value === mint ? null : mint;
}
function onDocClick(e: MouseEvent): void {
  const target = e.target as HTMLElement | null;
  if (!target?.closest('.defi-pop-wrap')) openMint.value = null;
}
function onEsc(e: KeyboardEvent): void {
  if (e.key === 'Escape') openMint.value = null;
}
onMounted(() => {
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onEsc);
});
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocClick);
  document.removeEventListener('keydown', onEsc);
});

function isKaminoSynthRow(mint: string): boolean {
  return isKaminoSyntheticMint(mint);
}

function fmtLtv(n: number | null): string {
  if (n === null) return '—';
  return (n * 100).toFixed(1) + '%';
}

const hasData = computed(() => barSlices.value.length > 0);

const fmtUsd = (n: number) => formatUsdCompact(n);

/** Compact unit-balance: `100.5K USDC`. Caps to 4 fraction digits, drops
 *  trailing zeros. For balances < 0.0001 falls back to scientific so
 *  micro-airdrops don't render as a literal "0". */
function fmtBalance(s: string): string {
  const n = Number(s);
  if (!isFinite(n) || n === 0) return '0';
  const abs = Math.abs(n);
  if (abs >= 1e9) return (n / 1e9).toLocaleString('en-US', { maximumFractionDigits: 2 }) + 'B';
  if (abs >= 1e6) return (n / 1e6).toLocaleString('en-US', { maximumFractionDigits: 2 }) + 'M';
  if (abs >= 1e3) return (n / 1e3).toLocaleString('en-US', { maximumFractionDigits: 2 }) + 'K';
  if (abs >= 1)   return n.toLocaleString('en-US', { maximumFractionDigits: 4 });
  if (abs >= 1e-4) return n.toLocaleString('en-US', { maximumFractionDigits: 6 });
  return n.toExponential(2);
}

/** Per-unit price: cents accuracy ≥ $1, more for tiny tokens. */
function fmtPrice(n: number | null): string {
  if (n === null) return '—';
  if (n >= 1) return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
  if (n >= 0.01) return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 8 });
}

/** Signed % with one decimal, e.g. "+10.5%" / "−1.2%". Null → "—". */
function fmtDelta(n: number | null): string {
  if (n === null) return '—';
  const abs = Math.abs(n).toFixed(1);
  if (n > 0) return `+${abs}%`;
  if (n < 0) return `−${abs}%`;
  return '0.0%';
}

function deltaClass(n: number | null): string {
  if (n === null) return '';
  if (n > 0.05) return 'pos';
  if (n < -0.05) return 'neg';
  return '';
}
</script>

<template>
  <section class="card">
    <header class="head">
      <h3 class="title">Portfolio composition</h3>
      <span class="hint">
        {{ holdings.length }} {{ holdings.length === 1 ? 'asset' : 'assets' }}
        <span v-if="totalUsd > 0" class="total mono">· {{ fmtUsd(totalUsd) }}</span>
      </span>
    </header>

    <TableSkeleton v-if="loading && !hasData" :columns="8" :rows="6" />
    <div v-else-if="!hasData" class="empty">No priced holdings to chart.</div>

    <div v-else class="content">
      <!-- Stacked bar: top 5 + Other -->
      <div
        class="bar"
        role="img"
        :aria-label="`Portfolio composition across ${barSlices.length} segments`"
      >
        <span
          v-for="s in barSlices"
          :key="s.mint"
          class="seg"
          :style="{ width: s.share + '%', background: s.color }"
          :title="
            s.isOther
              ? `Other (${s.otherCount}): ${fmtUsd(s.valueUsd)} · ${s.share.toFixed(1)}%`
              : `${s.symbol}: ${fmtUsd(s.valueUsd)} · ${s.share.toFixed(1)}%`
          "
        >
          <span v-if="s.share >= 8" class="seg-label">{{ s.symbol }}</span>
        </span>
      </div>
      <ul class="bar-legend">
        <li v-for="s in barSlices" :key="s.mint">
          <span class="dot" :style="{ background: s.color }"></span>
          <span class="sym">{{ s.symbol }}<span v-if="s.isOther && s.otherCount" class="other-count"> ({{ s.otherCount }})</span></span>
          <span class="pct mono">{{ s.share.toFixed(1) }}%</span>
        </li>
      </ul>

      <!-- Full table — every priced asset, no collapsing -->
      <table class="full">
        <thead>
          <tr>
            <th>Asset</th>
            <th class="num">Balance</th>
            <th class="num">Price</th>
            <th class="num">Value</th>
            <th class="num" title="USD value held inside DeFi positions (Kamino vaults / CLMM / klend supply, Meteora DLMM / DAMM v2 / m3m3) for this asset">DeFi</th>
            <th class="num" title="Number of wallets holding this asset">Wallets</th>
            <th class="num" title="Price change over the last 24 hours">24h</th>
            <th class="bar-col" aria-hidden="true"></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in tableRows" :key="r.mint" :class="{ 'kamino-row': isKaminoSynthRow(r.mint) }">
            <td class="asset-cell">
              <img
                v-if="r.logoUri"
                :src="r.logoUri"
                :alt="r.symbol"
                class="logo"
                loading="lazy"
                decoding="async"
                @error="($event.target as HTMLImageElement).style.display='none'"
              />
              <span v-else class="dot" :style="{ background: r.color }"></span>
              <span class="sym">{{ r.symbol }}</span>
              <!-- Unverified by Jupiter → warn the user with a discreet
                   icon-link. Clicking opens Jupiter's verification dashboard
                   for this mint so they can inspect holders / liquidity /
                   dev wallet themselves. Synthetic rows (Kamino / Jupiter
                   obligations) skip — they're never Jupiter-indexed. -->
              <a
                v-if="r.isJupiterVerified === false && !isKaminoSynthRow(r.mint)"
                :href="`https://verified.jup.ag/dashboard/${r.mint}`"
                target="_blank"
                rel="noopener noreferrer"
                class="warn-link"
                title="Not in Jupiter's verified-tokens index — could be a scam airdrop. Open Jupiter dashboard to inspect."
                aria-label="Token not Jupiter-verified, click to inspect"
                @click.stop
              >⚠</a>
              <span
                v-if="r.source === 'onchain' && !isKaminoSynthRow(r.mint)"
                class="src-badge"
                title="Discovered via on-chain balance — not seen in synced transfers"
                aria-label="Discovered on-chain, not from transfer history"
              >discovered</span>
              <span
                v-if="isKaminoSynthRow(r.mint)"
                class="kamino-badge"
                :title="r.kaminoMeta ? `Kamino ${r.kaminoMeta.tagLabel} obligation${r.kaminoMeta.ltv !== null ? ` · LTV ${fmtLtv(r.kaminoMeta.ltv)}` : ''}` : 'Kamino position'"
              >Kamino<span v-if="r.kaminoMeta && r.kaminoMeta.ltv !== null" class="kamino-ltv"> · LTV {{ fmtLtv(r.kaminoMeta.ltv) }}</span></span>
            </td>
            <td class="num mono">
              <template v-if="!isKaminoSynthRow(r.mint)">
                {{ fmtBalance(r.balance) }} <span class="sym-muted">{{ r.symbol }}</span>
              </template>
              <template v-else>—</template>
            </td>
            <td class="num mono price-cell">{{ isKaminoSynthRow(r.mint) ? '—' : fmtPrice(r.priceUsd) }}</td>
            <td class="num mono value-cell">{{ r.valueUsd !== null ? fmtUsd(r.valueUsd) : '—' }}</td>
            <td class="num mono defi-cell" :class="{ active: r.defiUsd > 0 }">
              <template v-if="r.defiUsd > 0">
                <span
                  class="defi-pop-wrap"
                  :class="{ open: openMint === r.mint }"
                  tabindex="0"
                  @click.stop="togglePopover(r.mint)"
                  @keydown.enter.prevent="togglePopover(r.mint)"
                  @keydown.space.prevent="togglePopover(r.mint)"
                >
                  <span class="defi-trigger">{{ fmtUsd(r.defiUsd) }}</span>
                  <div class="defi-popover" role="dialog" :aria-label="`DeFi positions for ${r.symbol}`">
                    <header class="pop-head">
                      <span class="pop-title">{{ r.symbol }} in DeFi</span>
                      <span class="pop-total mono">{{ fmtUsd(r.defiUsd) }}</span>
                    </header>
                    <div v-for="g in defiBreakdown(r)" :key="g.walletId" class="pop-group">
                      <div class="pop-group-head">
                        <span class="pop-wallet">{{ g.walletLabel }}</span>
                        <span class="pop-subtotal mono">{{ fmtUsd(g.subtotalUsd) }}</span>
                      </div>
                      <div v-for="(s, i) in g.entries" :key="i" class="pop-entry">
                        <span class="pop-kind">{{ kindLabel(s.kind) }}</span>
                        <span class="pop-label">{{ s.label }}</span>
                        <span class="pop-amt mono">
                          <template v-if="s.nativeAmount > 0">{{ fmtBalance(String(s.nativeAmount)) }} {{ r.symbol }}</template>
                          <template v-else>—</template>
                        </span>
                        <span class="pop-usd mono">{{ fmtUsd(s.valueUsd) }}</span>
                      </div>
                    </div>
                  </div>
                </span>
              </template>
              <template v-else>—</template>
            </td>
            <td class="num mono w-cell" :title="`${r.walletsCount} ${r.walletsCount === 1 ? 'wallet' : 'wallets'}`">{{ r.walletsCount }}</td>
            <td class="num mono delta-cell" :class="deltaClass(r.delta24hPct)">{{ isKaminoSynthRow(r.mint) ? '—' : fmtDelta(r.delta24hPct) }}</td>
            <td class="bar-col">
              <span v-if="r.share !== null" class="row-bar" :title="r.share.toFixed(2) + '% of priced portfolio'"><span class="row-fill" :style="{ width: r.share + '%', background: r.color }"></span></span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Overlay rendered as a sibling of the conditional content so the
         existing rows stay visible (avoiding layout collapse) while a
         refresh is in flight. Only triggers when we already have data. -->
    <LoadingOverlay :active="hasData && loading" />
  </section>
</template>

<style scoped>
.card {
  background: var(--color-bg-elev);
  border: 12px solid var(--color-bg-elev);
  outline: 1px solid var(--color-border);
  border-radius: 10px;
  padding: 10px 12px;
  box-shadow: var(--shadow-card);
  position: relative;
  min-height: 240px;
}
.head { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 14px; }
.title { margin: 0; font-size: 16px; font-weight: 600; }
.hint { font-size: 11px; color: var(--color-fg-faint); }
.hint .total { color: var(--color-fg); font-weight: 500; margin-left: 4px; }

.content { display: grid; gap: 14px; }

/* Stacked bar */
.bar {
  display: flex;
  width: 100%;
  height: 28px;
  border-radius: 6px;
  overflow: hidden;
  border: 1px solid var(--color-border);
  background: var(--color-bg);
}
.seg {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  color: #fff;
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.02em;
  transition: filter 120ms ease;
  cursor: default;
  overflow: hidden;
  white-space: nowrap;
}
.seg + .seg { border-left: 1px solid var(--color-bg-elev); }
.seg:hover { filter: brightness(1.08); }
.seg-label {
  padding: 0 6px;
  text-shadow: 0 1px 1px rgba(0,0,0,0.18);
  overflow: hidden;
  text-overflow: ellipsis;
}

.bar-legend {
  list-style: none; padding: 0; margin: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 12px 18px;
  font-size: 12px;
}
.bar-legend li {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.dot { width: 10px; height: 10px; border-radius: 50%; flex-shrink: 0; }
.sym { font-weight: 500; }
.other-count { color: var(--color-fg-faint); font-weight: 400; }
.pct { color: var(--color-fg-muted); }

/* Full table */
.full {
  width: 100%;
  border-collapse: separate; border-spacing: 0;
  font-size: 13px;
  margin-top: 4px;
}
.full thead th {
  text-align: left;
  font-weight: 600;
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-fg-faint);
  padding: 14px 14px;
  border-bottom: 1px solid var(--color-border);
}
.full tbody td {
  padding: 14px 14px;
  border-bottom: 1px solid var(--color-border);
}
.full tbody tr:last-child td { border-bottom: 0; }
.full .num { text-align: right; }
.full .asset-cell {
  display: flex;
  align-items: center;
  gap: 8px;
}
.full .logo {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--color-surface-2);
  object-fit: cover;
}
.full .sym-muted {
  color: var(--color-fg-muted);
  font-size: 11px;
  margin-left: 2px;
}
.full .src-badge {
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-weight: 500;
}
.full .warn-link {
  font-size: 13px;
  line-height: 1;
  text-decoration: none;
  color: var(--color-danger);
  cursor: help;
  margin-left: 2px;
  padding: 0 2px;
  border-radius: 3px;
}
.full .warn-link:hover {
  background: var(--color-danger-soft);
}
.full .kamino-badge {
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--color-surface-2);
  color: var(--color-fg);
  font-weight: 600;
  border: 1px solid var(--color-border);
}
.full .value-cell { font-weight: 600; }
.full .defi-cell { color: var(--color-fg-faint); }
.full .defi-cell.active { color: var(--color-accent); }

/* Click-to-pin popover on the DeFi cell. Hovering also opens via CSS so the
 * info is reachable without clicking. The trigger sits inline; the popover
 * absolutely-positions over the row to the cell's right edge. */
.defi-pop-wrap {
  position: relative;
  display: inline-block;
  cursor: pointer;
  outline: none;
}
.defi-trigger {
  border-bottom: 1px dashed currentColor;
  padding-bottom: 1px;
}
.defi-pop-wrap:focus-visible .defi-trigger {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
.defi-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 20;
  min-width: 320px;
  max-width: 420px;
  padding: 12px 14px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  box-shadow: 0 8px 24px rgba(0,0,0,0.12);
  font-size: 12px;
  text-align: left;
  white-space: normal;
  display: none;
  cursor: default;
}
.defi-pop-wrap:hover .defi-popover,
.defi-pop-wrap:focus-within .defi-popover,
.defi-pop-wrap.open .defi-popover { display: block; }

.pop-head {
  display: flex; justify-content: space-between; align-items: baseline;
  padding-bottom: 8px; margin-bottom: 8px;
  border-bottom: 1px solid var(--color-border);
}
.pop-title { font-weight: 600; color: var(--color-fg); }
.pop-total { font-weight: 600; color: var(--color-accent); }

.pop-group + .pop-group { margin-top: 10px; padding-top: 10px; border-top: 1px dashed var(--color-border); }
.pop-group-head {
  display: flex; justify-content: space-between; align-items: baseline;
  font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em;
  color: var(--color-fg-faint); font-weight: 600;
  margin-bottom: 6px;
}
.pop-wallet { color: var(--color-fg-muted); text-transform: none; letter-spacing: 0; }

.pop-entry {
  display: grid;
  grid-template-columns: auto 1fr auto auto;
  gap: 8px;
  align-items: baseline;
  padding: 4px 0;
  font-size: 12px;
}
.pop-kind {
  font-size: 10px; text-transform: uppercase; letter-spacing: 0.04em;
  font-weight: 600; color: var(--color-accent);
  background: var(--color-accent-soft); padding: 1px 6px; border-radius: 4px;
}
.pop-label { color: var(--color-fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pop-amt { color: var(--color-fg-muted); }
.pop-usd { color: var(--color-fg); font-weight: 500; }
.full .kamino-ltv {
  color: var(--color-fg-muted);
  font-weight: 500;
  font-size: 10px;
}
.full tbody tr.kamino-row td {
  background: color-mix(in srgb, var(--color-bg) 92%, transparent);
}
.full .price-cell { color: var(--color-fg-muted); }
.full .delta-cell { color: var(--color-fg-muted); white-space: nowrap; }
.full .delta-cell.pos { color: var(--color-success); }
.full .delta-cell.neg { color: var(--color-danger); }
.full .w-cell {
  width: 64px;
  color: var(--color-fg-muted);
}
.full .bar-col { width: 96px; }
.row-bar {
  display: block;
  width: 100%;
  height: 6px;
  border-radius: 999px;
  background: var(--color-surface-2);
  overflow: hidden;
}
.row-fill {
  display: block;
  height: 100%;
  border-radius: 999px;
}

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

@media (max-width: 720px) {
  /* Allow horizontal scroll instead of cramping the eight columns. */
  .full { display: block; overflow-x: auto; white-space: nowrap; }
}
</style>
