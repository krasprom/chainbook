<script setup lang="ts">
import { computed } from 'vue';
import type {
  DefiResponse,
  DefiPositionRow,
  KaminoLendPosition,
  KaminoVaultPosition,
  KaminoClmmPosition,
  KaminoFarmStakePosition,
  MeteoraDlmmPosition,
  MeteoraDammV2Position,
  MeteoraM3m3Position,
  JupiterPerpPosition,
  JupiterLimitOrderPosition,
  JupiterDcaPosition,
  Wallet,
} from '@/types/api';
import { useLabelCrypto } from '@/composables/useLabelCrypto';

const lc = useLabelCrypto();

const props = defineProps<{
  data: DefiResponse | null;
  loading: boolean;
  errorMessage: string | null;
  wallets: Wallet[];
  /** Resolves a mint to a display symbol; falls back to a short mint label. */
  symbolForMint: (mint: string) => string;
}>();
defineEmits<{ (e: 'retry'): void }>();

// ─── Formatters ────────────────────────────────────────────────────────────
const fmtUsd = (n: number): string => {
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (abs >= 1000) return sign + '$' + abs.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (abs >= 1) return sign + '$' + abs.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return sign + '$' + abs.toLocaleString('en-US', { maximumFractionDigits: 4 });
};

const fmtAmount = (s: string): string => {
  const n = Number(s);
  if (!Number.isFinite(n)) return s;
  if (Math.abs(n) >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (Math.abs(n) >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: 4 });
  return n.toLocaleString('en-US', { maximumFractionDigits: 8 });
};

const fmtPct = (n: number): string => (n * 100).toFixed(1) + '%';

/** APY rate: keep 2 decimal points for readability ("3.42%"). Tiny rates
 *  still render meaningfully; >= 100% shows no fractional digits. */
const fmtRate = (n: number): string => {
  const pct = n * 100;
  if (Math.abs(pct) >= 100) return pct.toFixed(0) + '%';
  return pct.toFixed(2) + '%';
};

function shortAddr(addr: string): string {
  return addr.length <= 10 ? addr : `${addr.slice(0, 4)}…${addr.slice(-4)}`;
}

// ─── Wallet label helpers ──────────────────────────────────────────────────
const walletById = computed(() => new Map(props.wallets.map((w) => [w.id, w])));

function walletLabel(id: string): string {
  const w = walletById.value.get(id);
  if (!w) return shortAddr(id);
  return w.label ? lc.displayLabel(w.label, w.address) : shortAddr(w.address);
}
function walletColor(id: string): string {
  return walletById.value.get(id)?.color || 'var(--color-fg-muted)';
}

// ─── Group positions by kind ───────────────────────────────────────────────
type Lending = DefiPositionRow & { position: KaminoLendPosition };
type Vault = DefiPositionRow & { position: KaminoVaultPosition };
type Clmm = DefiPositionRow & { position: KaminoClmmPosition };
type Farm = DefiPositionRow & { position: KaminoFarmStakePosition };
type Dlmm = DefiPositionRow & { position: MeteoraDlmmPosition };
type DammV2 = DefiPositionRow & { position: MeteoraDammV2Position };
type M3m3 = DefiPositionRow & { position: MeteoraM3m3Position };
type Perp = DefiPositionRow & { position: JupiterPerpPosition };
type LimitOrder = DefiPositionRow & { position: JupiterLimitOrderPosition };
type DcaRow = DefiPositionRow & { position: JupiterDcaPosition };

const lending = computed<Lending[]>(() =>
  (props.data?.positions ?? []).filter((p): p is Lending =>
    p.position.protocol === 'kamino' && p.position.kind.startsWith('klend_'),
  ),
);
const vaults = computed<Vault[]>(() =>
  (props.data?.positions ?? []).filter((p): p is Vault =>
    p.position.protocol === 'kamino' && p.position.kind === 'kvault',
  ),
);
const clmm = computed<Clmm[]>(() =>
  (props.data?.positions ?? []).filter((p): p is Clmm =>
    p.position.protocol === 'kamino' && p.position.kind === 'clmm',
  ),
);
const farms = computed<Farm[]>(() =>
  (props.data?.positions ?? []).filter((p): p is Farm =>
    p.position.protocol === 'kamino' && p.position.kind === 'farm_stake',
  ),
);
const dlmm = computed<Dlmm[]>(() =>
  (props.data?.positions ?? []).filter((p): p is Dlmm =>
    p.position.protocol === 'meteora' && p.position.kind === 'dlmm',
  ),
);
const dammV2 = computed<DammV2[]>(() =>
  (props.data?.positions ?? []).filter((p): p is DammV2 =>
    p.position.protocol === 'meteora' && p.position.kind === 'damm_v2',
  ),
);
const m3m3 = computed<M3m3[]>(() =>
  (props.data?.positions ?? []).filter((p): p is M3m3 =>
    p.position.protocol === 'meteora' && p.position.kind === 'm3m3_stake',
  ),
);
const perps = computed<Perp[]>(() =>
  (props.data?.positions ?? []).filter((p): p is Perp =>
    p.position.protocol === 'jupiter' && (p.position.kind === 'perp_long' || p.position.kind === 'perp_short'),
  ),
);
const limitOrders = computed<LimitOrder[]>(() =>
  (props.data?.positions ?? []).filter((p): p is LimitOrder =>
    p.position.protocol === 'jupiter' && p.position.kind === 'limit_order',
  ),
);
const dcas = computed<DcaRow[]>(() =>
  (props.data?.positions ?? []).filter((p): p is DcaRow =>
    p.position.protocol === 'jupiter' && p.position.kind === 'dca',
  ),
);

const isEmpty = computed(() => (props.data?.positions.length ?? 0) === 0);

// Per-protocol totals for the card header.
const kaminoTotalUsd = computed(() => {
  const list = props.data?.positions ?? [];
  return list
    .filter((p) => p.position.protocol === 'kamino')
    .reduce((s, p) => s + p.position.valueUsd, 0);
});
const kaminoCount = computed(() =>
  lending.value.length + vaults.value.length + clmm.value.length + farms.value.length,
);
const hasKamino = computed(() => kaminoCount.value > 0);

const meteoraTotalUsd = computed(() => {
  const list = props.data?.positions ?? [];
  return list
    .filter((p) => p.position.protocol === 'meteora')
    .reduce((s, p) => s + p.position.valueUsd, 0);
});
const meteoraCount = computed(() =>
  dlmm.value.length + dammV2.value.length + m3m3.value.length,
);
const hasMeteora = computed(() => meteoraCount.value > 0);

const jupiterTotalUsd = computed(() => {
  const list = props.data?.positions ?? [];
  return list
    .filter((p) => p.position.protocol === 'jupiter')
    .reduce((s, p) => s + p.position.valueUsd, 0);
});
const jupiterCount = computed(() =>
  perps.value.length + limitOrders.value.length + dcas.value.length,
);
const hasJupiter = computed(() => jupiterCount.value > 0);

// Cycle frequency (seconds) → "1d", "4h 30m", "30m" — DCA list display.
function fmtCycle(s: number): string {
  if (!Number.isFinite(s) || s <= 0) return '—';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

// Unix-seconds → relative "in 2h", "expired" — used for limit-order expiry
// and DCA next-cycle timestamps. Returns '—' when the input is null.
function fmtRelative(unixSec: number | null): string {
  if (unixSec === null) return '—';
  const now = Math.floor(Date.now() / 1000);
  const delta = unixSec - now;
  const absD = Math.abs(delta);
  const past = delta < 0;
  let s: string;
  if (absD < 60) s = `${absD}s`;
  else if (absD < 3600) s = `${Math.floor(absD / 60)}m`;
  else if (absD < 86400) s = `${Math.floor(absD / 3600)}h`;
  else s = `${Math.floor(absD / 86400)}d`;
  return past ? `${s} ago` : `in ${s}`;
}


// kind → human label
function lendKindLabel(k: KaminoLendPosition['kind']): string {
  if (k === 'klend_supply') return 'Supply';
  if (k === 'klend_borrow') return 'Borrow';
  if (k === 'klend_multiply') return 'Multiply';
  if (k === 'klend_long') return 'Long';
  if (k === 'klend_short') return 'Short';
  return k;
}
</script>

<template>
  <div class="defi-layout">
    <header class="layout-head">
      <span v-if="loading && data" class="updating">Updating…</span>
    </header>

    <div v-if="errorMessage" class="error card">
      <span>{{ errorMessage }}</span>
      <button class="link" type="button" @click="$emit('retry')">Retry</button>
    </div>

    <div v-else-if="!data && loading" class="card loading-card">
      <div class="skeleton-block"></div>
    </div>

    <div v-else-if="data && isEmpty" class="empty card">
      No DeFi positions found across your wallets.
    </div>

    <template v-else-if="data">
      <!-- Per-protocol grid — half-width slots; one card per protocol.
           Kamino is the only adapter today; Meteora et al. will append
           additional cards into the same grid. -->
      <div class="protocols-grid">
        <section v-if="hasKamino" class="protocol-card card">
          <header class="proto-head">
            <div class="proto-name">
              <img
                class="proto-logo"
                src="/images/partners/kamino.svg"
                alt="Kamino"
                width="96"
                height="22"
              />
              <span class="proto-count">
                {{ kaminoCount }} {{ kaminoCount === 1 ? 'position' : 'positions' }}
              </span>
            </div>
            <span class="proto-total mono">{{ fmtUsd(kaminoTotalUsd) }}</span>
          </header>

          <!-- ─── Lending ─────────────────────────────────────────────── -->
          <!-- klend obligations don't fit a flat table — they're two-sided
               (deposits + borrows), have per-leg APYs and a position-level
               LTV. Render each obligation as a compact mini-card. -->
          <section v-if="lending.length > 0" class="group">
            <div class="gh">
              <span class="gh-name">Lending</span>
              <span class="gh-count">{{ lending.length }}</span>
            </div>
            <div class="lend-grid">
              <article
                v-for="row in lending"
                :key="row.position.positionId"
                class="lend-card"
              >
                <header class="lend-head">
                  <div class="lend-meta">
                    <span class="market">{{ row.position.marketName ?? shortAddr(row.position.market) }}</span>
                    <span class="kind-pill">{{ lendKindLabel(row.position.kind) }}</span>
                  </div>
                  <div class="lend-wallet">
                    <span class="dot" :style="{ background: walletColor(row.walletId) }"></span>
                    {{ walletLabel(row.walletId) }}
                    <span class="addr mono">· {{ shortAddr(row.position.obligationAddress) }}</span>
                  </div>
                  <div class="lend-net mono">{{ fmtUsd(row.position.netAccountUsd) }}</div>
                </header>

                <div
                  v-if="row.position.ltv !== null"
                  class="lend-ltv"
                  :class="{ warn: row.position.liquidationLtv !== null && row.position.ltv > row.position.liquidationLtv * 0.85 }"
                  :title="row.position.liquidationLtv !== null
                    ? `LTV ${fmtPct(row.position.ltv)} of liquidation ${fmtPct(row.position.liquidationLtv)}`
                    : `LTV ${fmtPct(row.position.ltv)}`"
                >
                  <span class="ltv-bar">
                    <span
                      class="ltv-fill"
                      :style="{ width: Math.min(100, (row.position.ltv / (row.position.liquidationLtv ?? 1)) * 100) + '%' }"
                    ></span>
                  </span>
                  <span class="ltv-num mono">{{ fmtPct(row.position.ltv) }}<span v-if="row.position.liquidationLtv" class="ltv-cap"> / {{ fmtPct(row.position.liquidationLtv) }}</span></span>
                </div>

                <div class="lend-body">
                  <section v-if="row.position.deposits.length > 0" class="lend-side">
                    <div class="side-head earn">Deposits</div>
                    <div
                      v-for="d in row.position.deposits"
                      :key="'d' + d.mint"
                      class="lend-leg"
                    >
                      <span class="leg-amt mono">{{ fmtAmount(d.amount) }}</span>
                      <span class="leg-sym">{{ symbolForMint(d.mint) }}</span>
                      <span class="leg-usd mono">{{ fmtUsd(d.usd) }}</span>
                      <span class="leg-rate earn">
                        <template v-if="d.apy !== null && d.apy !== undefined">{{ fmtRate(d.apy) }}</template>
                        <span v-else class="muted">—</span>
                      </span>
                    </div>
                  </section>
                  <section v-if="row.position.borrows.length > 0" class="lend-side">
                    <div class="side-head pay">Borrows</div>
                    <div
                      v-for="b in row.position.borrows"
                      :key="'b' + b.mint"
                      class="lend-leg"
                    >
                      <span class="leg-amt mono">{{ fmtAmount(b.amount) }}</span>
                      <span class="leg-sym">{{ symbolForMint(b.mint) }}</span>
                      <span class="leg-usd mono neg">−{{ fmtUsd(b.usd) }}</span>
                      <span class="leg-rate pay">
                        <template v-if="b.apy !== null && b.apy !== undefined">{{ fmtRate(b.apy) }}</template>
                        <span v-else class="muted">—</span>
                      </span>
                    </div>
                  </section>
                </div>
              </article>
            </div>
          </section>

          <!-- ─── Vaults ──────────────────────────────────────────────── -->
          <section v-if="vaults.length > 0" class="group">
            <div class="gh">
              <span class="gh-name">Vaults</span>
              <span class="gh-count">{{ vaults.length }}</span>
            </div>
            <div class="table-wrap"><table>
          <thead>
            <tr>
              <th>Vault</th>
              <th>Wallet</th>
              <th>Underlying</th>
              <th class="num">APY</th>
              <th class="num">Value</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in vaults" :key="row.position.positionId">
              <td class="mono">{{ shortAddr(row.position.vaultAddress) }}</td>
              <td>
                <span class="dot" :style="{ background: walletColor(row.walletId) }"></span>
                {{ walletLabel(row.walletId) }}
              </td>
              <td>
                <span class="mono">{{ fmtAmount(row.position.underlyingAmount) }}</span>
                <span class="sym">{{ symbolForMint(row.position.underlyingMint) }}</span>
              </td>
              <td class="num mono">
                <template v-if="row.position.apy !== null">{{ fmtPct(row.position.apy) }}</template>
                <span v-else class="muted">—</span>
              </td>
              <td class="num mono value-strong">{{ fmtUsd(row.position.valueUsd) }}</td>
            </tr>
          </tbody>
            </table></div>
          </section>

          <!-- ─── CLMM ────────────────────────────────────────────────── -->
          <section v-if="clmm.length > 0" class="group">
            <div class="gh">
              <span class="gh-name">Liquidity (CLMM)</span>
              <span class="gh-count">{{ clmm.length }}</span>
            </div>
            <div class="table-wrap"><table>
          <thead>
            <tr>
              <th>DEX</th>
              <th>Wallet</th>
              <th>Balance</th>
              <th class="num">Value</th>
              <th>Range</th>
              <th class="num">Total</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in clmm" :key="row.position.positionId">
              <td>
                <span class="dex-badge">{{ row.position.dex }}</span>
                <div class="addr mono">{{ shortAddr(row.position.strategy) }}</div>
              </td>
              <td>
                <span class="dot" :style="{ background: walletColor(row.walletId) }"></span>
                {{ walletLabel(row.walletId) }}
              </td>
              <td class="legs">
                <div class="leg">
                  <span class="mono">{{ fmtAmount(row.position.tokenA.amount) }}</span>
                  <span class="sym">{{ symbolForMint(row.position.tokenA.mint) }}</span>
                </div>
                <div class="leg">
                  <span class="mono">{{ fmtAmount(row.position.tokenB.amount) }}</span>
                  <span class="sym">{{ symbolForMint(row.position.tokenB.mint) }}</span>
                </div>
              </td>
              <td class="num mono legs-value">
                <div>{{ fmtUsd(row.position.tokenA.usd) }}</div>
                <div>{{ fmtUsd(row.position.tokenB.usd) }}</div>
              </td>
              <td>
                <template v-if="row.position.range">
                  <span :class="['range', row.position.range.inRange ? 'in' : 'out']">
                    {{ row.position.range.inRange ? 'In range' : 'Out of range' }}
                  </span>
                </template>
                <span v-else class="muted">—</span>
              </td>
              <td class="num mono value-strong">{{ fmtUsd(row.position.valueUsd) }}</td>
            </tr>
          </tbody>
            </table></div>
          </section>

          <!-- ─── Farm stake ──────────────────────────────────────────── -->
          <section v-if="farms.length > 0" class="group">
            <div class="gh">
              <span class="gh-name">Farms</span>
              <span class="gh-count">{{ farms.length }}</span>
            </div>
            <div class="table-wrap"><table>
          <thead>
            <tr>
              <th>Farm</th>
              <th>Wallet</th>
              <th>Staked</th>
              <th>Pending rewards</th>
              <th class="num">Value</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in farms" :key="row.position.positionId">
              <td class="mono">{{ shortAddr(row.position.farmAddress) }}</td>
              <td>
                <span class="dot" :style="{ background: walletColor(row.walletId) }"></span>
                {{ walletLabel(row.walletId) }}
              </td>
              <td>
                <span class="mono">{{ fmtAmount(row.position.stakedAmount) }}</span>
                <span class="sym">{{ symbolForMint(row.position.stakedMint) }}</span>
              </td>
              <td class="legs">
                <div v-if="row.position.selfRewards && Number(row.position.selfRewards) > 0" class="leg">
                  <span class="mono">+{{ fmtAmount(row.position.selfRewards) }}</span>
                  <span class="sym">{{ symbolForMint(row.position.stakedMint) }}</span>
                </div>
                <div v-for="r in row.position.rewards" :key="r.mint" class="leg">
                  <span class="mono">+{{ fmtAmount(r.amount) }}</span>
                  <span class="sym">{{ symbolForMint(r.mint) }}</span>
                </div>
                <span v-if="(!row.position.selfRewards || Number(row.position.selfRewards) === 0) && row.position.rewards.length === 0" class="muted">—</span>
              </td>
              <td class="num mono value-strong">{{ fmtUsd(row.position.valueUsd) }}</td>
            </tr>
          </tbody>
            </table></div>
          </section>
        </section>

        <!-- ─── Meteora protocol card ─────────────────────────────────── -->
        <!-- Always visible — when no positions, shows an empty-state so
             the user can see the integration is wired even on a quiet
             account. Same for Jupiter below. -->
        <section class="protocol-card card">
          <header class="proto-head">
            <div class="proto-name">
              <img
                class="proto-logo"
                src="/images/partners/meteora.svg"
                alt="Meteora"
                width="96"
                height="22"
              />
              <span class="proto-count">
                {{ meteoraCount }} {{ meteoraCount === 1 ? 'position' : 'positions' }}
              </span>
            </div>
            <span class="proto-total mono">{{ fmtUsd(meteoraTotalUsd) }}</span>
          </header>

          <div v-if="!hasMeteora" class="proto-empty">No positions yet.</div>

          <!-- ─── DLMM ────────────────────────────────────────────────── -->
          <section v-if="dlmm.length > 0" class="group">
            <div class="gh">
              <span class="gh-name">DLMM</span>
              <span class="gh-count">{{ dlmm.length }}</span>
            </div>
            <div class="table-wrap"><table>
              <thead>
                <tr>
                  <th>Pair</th>
                  <th>Wallet</th>
                  <th>Balance</th>
                  <th class="num">Value</th>
                  <th>Range</th>
                  <th class="num">Total</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in dlmm" :key="row.position.positionId">
                  <td>
                    <div class="market">
                      {{ symbolForMint(row.position.tokenX.mint) }} / {{ symbolForMint(row.position.tokenY.mint) }}
                    </div>
                    <div class="addr mono">{{ shortAddr(row.position.lbPair) }}</div>
                  </td>
                  <td>
                    <span class="dot" :style="{ background: walletColor(row.walletId) }"></span>
                    {{ walletLabel(row.walletId) }}
                  </td>
                  <td class="legs">
                    <div class="leg">
                      <span class="mono">{{ fmtAmount(row.position.tokenX.amount) }}</span>
                      <span class="sym">{{ symbolForMint(row.position.tokenX.mint) }}</span>
                    </div>
                    <div class="leg">
                      <span class="mono">{{ fmtAmount(row.position.tokenY.amount) }}</span>
                      <span class="sym">{{ symbolForMint(row.position.tokenY.mint) }}</span>
                    </div>
                  </td>
                  <td class="num mono legs-value">
                    <div>{{ fmtUsd(row.position.tokenX.usd) }}</div>
                    <div>{{ fmtUsd(row.position.tokenY.usd) }}</div>
                  </td>
                  <td>
                    <template v-if="row.position.range">
                      <span :class="['range', row.position.range.inRange ? 'in' : 'out']">
                        {{ row.position.range.inRange ? 'In range' : 'Out of range' }}
                      </span>
                    </template>
                    <span v-else class="muted">—</span>
                  </td>
                  <td class="num mono value-strong">{{ fmtUsd(row.position.valueUsd) }}</td>
                </tr>
              </tbody>
            </table></div>
          </section>

          <!-- ─── DAMM v2 ─────────────────────────────────────────────── -->
          <section v-if="dammV2.length > 0" class="group">
            <div class="gh">
              <span class="gh-name">DAMM v2</span>
              <span class="gh-count">{{ dammV2.length }}</span>
            </div>
            <div class="table-wrap"><table>
              <thead>
                <tr>
                  <th>Pool</th>
                  <th>Wallet</th>
                  <th>Balance</th>
                  <th class="num">Value</th>
                  <th class="num">Total</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in dammV2" :key="row.position.positionId">
                  <td>
                    <div class="market">
                      {{ symbolForMint(row.position.tokenA.mint) }} / {{ symbolForMint(row.position.tokenB.mint) }}
                    </div>
                    <div class="addr mono">{{ shortAddr(row.position.pool) }}</div>
                  </td>
                  <td>
                    <span class="dot" :style="{ background: walletColor(row.walletId) }"></span>
                    {{ walletLabel(row.walletId) }}
                  </td>
                  <td class="legs">
                    <div class="leg">
                      <span class="mono">{{ fmtAmount(row.position.tokenA.amount) }}</span>
                      <span class="sym">{{ symbolForMint(row.position.tokenA.mint) }}</span>
                    </div>
                    <div class="leg">
                      <span class="mono">{{ fmtAmount(row.position.tokenB.amount) }}</span>
                      <span class="sym">{{ symbolForMint(row.position.tokenB.mint) }}</span>
                    </div>
                  </td>
                  <td class="num mono legs-value">
                    <div>{{ fmtUsd(row.position.tokenA.usd) }}</div>
                    <div>{{ fmtUsd(row.position.tokenB.usd) }}</div>
                  </td>
                  <td class="num mono value-strong">{{ fmtUsd(row.position.valueUsd) }}</td>
                </tr>
              </tbody>
            </table></div>
          </section>

          <!-- ─── m3m3 (Stake-for-fee) ────────────────────────────────── -->
          <section v-if="m3m3.length > 0" class="group">
            <div class="gh">
              <span class="gh-name">Stake-for-fee</span>
              <span class="gh-count">{{ m3m3.length }}</span>
            </div>
            <div class="table-wrap"><table>
              <thead>
                <tr>
                  <th>Vault</th>
                  <th>Wallet</th>
                  <th>Staked</th>
                  <th>Pending rewards</th>
                  <th class="num">Value</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in m3m3" :key="row.position.positionId">
                  <td class="mono">{{ shortAddr(row.position.vaultAddress) }}</td>
                  <td>
                    <span class="dot" :style="{ background: walletColor(row.walletId) }"></span>
                    {{ walletLabel(row.walletId) }}
                  </td>
                  <td>
                    <span class="mono">{{ fmtAmount(row.position.stakedAmount) }}</span>
                    <span class="sym">{{ symbolForMint(row.position.stakedMint) }}</span>
                  </td>
                  <td class="legs">
                    <div v-for="r in row.position.rewards" :key="r.mint" class="leg">
                      <span class="mono">+{{ fmtAmount(r.amount) }}</span>
                      <span class="sym">{{ symbolForMint(r.mint) }}</span>
                    </div>
                    <span v-if="row.position.rewards.length === 0" class="muted">—</span>
                  </td>
                  <td class="num mono value-strong">{{ fmtUsd(row.position.valueUsd) }}</td>
                </tr>
              </tbody>
            </table></div>
          </section>
        </section>

        <!-- ─── Jupiter ─────────────────────────────────────────────── -->
        <section class="protocol-card card">
          <header class="proto-head">
            <div class="proto-name">
              <span class="proto-fallback-name">Jupiter</span>
              <span class="proto-count">
                {{ jupiterCount }} {{ jupiterCount === 1 ? 'position' : 'positions' }}
              </span>
            </div>
            <span class="proto-total mono">{{ fmtUsd(jupiterTotalUsd) }}</span>
          </header>

          <div v-if="!hasJupiter" class="proto-empty">No positions yet.</div>

          <!-- ─── Perpetuals ────────────────────────────────────────── -->
          <section v-if="perps.length > 0" class="group">
            <div class="gh">
              <span class="gh-name">Perpetuals</span>
              <span class="gh-count">{{ perps.length }}</span>
            </div>
            <div class="table-wrap"><table>
              <thead>
                <tr>
                  <th>Side</th>
                  <th>Wallet</th>
                  <th>Asset</th>
                  <th class="num">Size</th>
                  <th class="num">Collateral</th>
                  <th class="num">Lev.</th>
                  <th class="num">PnL</th>
                  <th class="num">Liq. price</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in perps" :key="row.position.positionId">
                  <td>
                    <span :class="['side-badge', row.position.side]">{{ row.position.side === 'long' ? 'Long' : 'Short' }}</span>
                    <div class="addr mono">{{ shortAddr(row.position.positionAddress) }}</div>
                  </td>
                  <td>
                    <span class="dot" :style="{ background: walletColor(row.walletId) }"></span>
                    {{ walletLabel(row.walletId) }}
                  </td>
                  <td>
                    <span class="sym">{{ symbolForMint(row.position.sideMint) }}</span>
                  </td>
                  <td class="num mono">{{ fmtUsd(row.position.sizeUsd) }}</td>
                  <td class="num mono">{{ fmtUsd(row.position.collateralUsd) }}</td>
                  <td class="num mono">
                    <template v-if="row.position.leverage !== null">{{ row.position.leverage.toFixed(1) }}×</template>
                    <span v-else class="muted">—</span>
                  </td>
                  <td class="num mono" :class="{ pnl: true, gain: row.position.pnlUsd > 0, loss: row.position.pnlUsd < 0 }">{{ fmtUsd(row.position.pnlUsd) }}</td>
                  <td class="num mono">
                    <template v-if="row.position.liquidationPrice !== null">${{ row.position.liquidationPrice.toLocaleString('en-US', { maximumFractionDigits: 2 }) }}</template>
                    <span v-else class="muted">—</span>
                  </td>
                </tr>
              </tbody>
            </table></div>
          </section>

          <!-- ─── Limit Orders ──────────────────────────────────────── -->
          <section v-if="limitOrders.length > 0" class="group">
            <div class="gh">
              <span class="gh-name">Limit orders</span>
              <span class="gh-count">{{ limitOrders.length }}</span>
            </div>
            <div class="table-wrap"><table>
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Wallet</th>
                  <th>Sell</th>
                  <th>Buy</th>
                  <th class="num">Limit</th>
                  <th class="num">Expires</th>
                  <th class="num">Locked</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in limitOrders" :key="row.position.positionId">
                  <td class="mono">{{ shortAddr(row.position.orderAddress) }}</td>
                  <td>
                    <span class="dot" :style="{ background: walletColor(row.walletId) }"></span>
                    {{ walletLabel(row.walletId) }}
                  </td>
                  <td>
                    <span class="mono">{{ fmtAmount(row.position.inputAmount) }}</span>
                    <span class="sym">{{ symbolForMint(row.position.inputMint) }}</span>
                  </td>
                  <td>
                    <span class="mono">{{ fmtAmount(row.position.outputAmount) }}</span>
                    <span class="sym">{{ symbolForMint(row.position.outputMint) }}</span>
                  </td>
                  <td class="num mono">
                    <template v-if="row.position.limitPrice !== null">{{ fmtAmount(String(row.position.limitPrice)) }}</template>
                    <span v-else class="muted">—</span>
                  </td>
                  <td class="num mono">{{ fmtRelative(row.position.expiredAt) }}</td>
                  <td class="num mono value-strong">{{ fmtUsd(row.position.valueUsd) }}</td>
                </tr>
              </tbody>
            </table></div>
          </section>

          <!-- ─── DCA ───────────────────────────────────────────────── -->
          <section v-if="dcas.length > 0" class="group">
            <div class="gh">
              <span class="gh-name">DCA</span>
              <span class="gh-count">{{ dcas.length }}</span>
            </div>
            <div class="table-wrap"><table>
              <thead>
                <tr>
                  <th>DCA</th>
                  <th>Wallet</th>
                  <th>Cycle</th>
                  <th>Per cycle</th>
                  <th>Buying</th>
                  <th class="num">Next</th>
                  <th class="num">Locked</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in dcas" :key="row.position.positionId">
                  <td class="mono">{{ shortAddr(row.position.dcaAddress) }}</td>
                  <td>
                    <span class="dot" :style="{ background: walletColor(row.walletId) }"></span>
                    {{ walletLabel(row.walletId) }}
                  </td>
                  <td>{{ fmtCycle(row.position.cycleFrequencySeconds) }}</td>
                  <td>
                    <span class="mono">{{ fmtAmount(row.position.inAmountPerCycle) }}</span>
                    <span class="sym">{{ symbolForMint(row.position.inputMint) }}</span>
                  </td>
                  <td>
                    <span class="sym">{{ symbolForMint(row.position.outputMint) }}</span>
                  </td>
                  <td class="num mono">{{ fmtRelative(row.position.nextCycleAt) }}</td>
                  <td class="num mono value-strong">{{ fmtUsd(row.position.valueUsd) }}</td>
                </tr>
              </tbody>
            </table></div>
          </section>
        </section>
      </div>
    </template>
  </div>
</template>

<style scoped>
.defi-layout { display: grid; gap: 16px; }
.layout-head { display: flex; justify-content: flex-end; align-items: center; min-height: 0; }
.updating { font-size: 11px; color: var(--color-fg-faint); }

/* Card frame — used by both the loading/error/empty placeholders and by
 * each per-protocol card inside the grid. */
.card {
  background: var(--color-bg-elev);
  border: 12px solid var(--color-bg-elev);
  outline: 1px solid var(--color-border);
  border-radius: 10px;
  padding: 10px 12px;
  box-shadow: var(--shadow-card);
  position: relative;
}
.loading-card { min-height: 240px; }

/* Protocol grid — strict 2 columns so a single protocol card fills exactly
 * the left half of the page. New protocols (Meteora, Drift, …) drop into
 * the same grid. Drops to 1 column on narrow viewports. */
.protocols-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}
@media (max-width: 900px) {
  .protocols-grid { grid-template-columns: 1fr; }
}

/* Per-protocol card — branded header + per-kind groups underneath. */
.protocol-card { display: grid; gap: 14px; min-width: 0; }
.proto-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--color-border);
}
.proto-name { display: inline-flex; align-items: center; gap: 10px; min-width: 0; }
.proto-logo {
  display: block;
  height: 22px;
  width: auto;
  max-width: 140px;
  object-fit: contain;
  flex-shrink: 0;
}
.proto-count {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--color-surface-2);
  border: 1px solid var(--color-border);
  font-size: 11px;
  color: var(--color-fg-muted);
  font-weight: 500;
  letter-spacing: 0.01em;
  white-space: nowrap;
}
.proto-total {
  font-size: 16px;
  font-weight: 600;
  color: var(--color-fg);
}

.group { margin: 0; min-width: 0; }
.gh {
  display: flex; gap: 8px; align-items: baseline;
  margin-bottom: 6px;
}
.table-wrap { overflow-x: auto; }
.gh-name { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--color-fg-faint); font-weight: 600; }
.gh-count { font-size: 11px; color: var(--color-fg-faint); }

table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 12px; }
th { text-align: left; font-weight: 600; font-size: 10px; text-transform: uppercase; color: var(--color-fg-faint); padding: 14px 14px; border-bottom: 1px solid var(--color-border); }
td { padding: 14px 14px; border-bottom: 1px solid var(--color-border); vertical-align: top; }
tr:last-child td { border-bottom: 0; }
.num { text-align: right; }

.market { font-weight: 500; }
.addr { font-size: 11px; color: var(--color-fg-faint); margin-top: 2px; }

.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; vertical-align: middle; }

.legs { display: grid; gap: 4px; }
.leg { display: inline-flex; gap: 6px; align-items: baseline; flex-wrap: wrap; }
.leg-sign.in { color: var(--color-success); }
.leg-sign.out { color: var(--color-danger); }
.sym { color: var(--color-fg-muted); }
.legs-value { display: grid; gap: 4px; }
.legs-value div { white-space: nowrap; }
.rate.earn { color: var(--color-success); }
.rate.pay { color: var(--color-danger); }
/* Bold-USD column in non-lending tables (Vaults / CLMM / Farms) — same
 * weight as the lending card's Net USD so totals read consistently. */
.value-strong { font-weight: 600; color: var(--color-fg); }

/* ── Klend obligation cards ─────────────────────────────────────────
 * Replaces the 8-column lending table. Each obligation is a self-
 * contained mini-card: header (market + type pill, wallet, net USD),
 * an optional LTV gauge, and a 2-column deposits/borrows body. */
.lend-grid { display: grid; gap: 10px; }
.lend-card {
  display: grid;
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: transparent;
}
.lend-head {
  display: grid;
  grid-template-columns: 1fr auto auto;
  align-items: center;
  gap: 12px;
}
.lend-meta { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
.lend-meta .market {
  font-weight: 600;
  font-size: 13px;
  color: var(--color-fg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.kind-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--color-surface-2);
  font-size: 10px;
  font-weight: 600;
  color: var(--color-fg-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  flex-shrink: 0;
}
.lend-wallet {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--color-fg-muted);
  white-space: nowrap;
}
.lend-wallet .addr {
  font-size: 10px;
  color: var(--color-fg-faint);
}
.lend-net {
  font-weight: 600;
  font-size: 14px;
  color: var(--color-fg);
  text-align: right;
}

/* LTV gauge — fills toward liquidation. Turns warning-coloured when the
 * user is within 15% of liquidation (ltv > liqLtv * 0.85). */
.lend-ltv {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 8px;
  align-items: center;
}
.ltv-bar {
  height: 4px;
  background: var(--color-surface-2);
  border-radius: 999px;
  overflow: hidden;
}
.ltv-fill {
  display: block;
  height: 100%;
  background: var(--color-success);
  transition: width 200ms ease;
}
.lend-ltv.warn .ltv-fill { background: var(--color-warning); }
.ltv-num { font-size: 11px; color: var(--color-fg-muted); }
.lend-ltv.warn .ltv-num { color: var(--color-warning); font-weight: 600; }
.ltv-cap { color: var(--color-fg-faint); font-weight: normal; }

.lend-body {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
  border-top: 1px solid var(--color-border);
  padding-top: 8px;
}
@media (max-width: 720px) {
  .lend-body { grid-template-columns: 1fr; }
}
.lend-side { display: grid; gap: 4px; min-width: 0; }
.side-head {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  font-weight: 600;
  margin-bottom: 2px;
}
.side-head.earn { color: var(--color-success); }
.side-head.pay { color: var(--color-danger); }

.lend-leg {
  display: grid;
  grid-template-columns: auto auto 1fr auto;
  align-items: baseline;
  gap: 6px;
  font-size: 12px;
  white-space: nowrap;
  min-width: 0;
}
.leg-amt { font-weight: 500; }
.leg-sym { color: var(--color-fg-muted); font-size: 11px; }
.leg-usd { color: var(--color-fg); text-align: right; }
.leg-usd.neg { color: var(--color-danger); }
.leg-rate {
  font-size: 11px;
  font-weight: 500;
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  text-align: right;
  min-width: 50px;
}
.leg-rate.earn { color: var(--color-success); }
.leg-rate.pay { color: var(--color-danger); }

.ltv-cap { color: var(--color-fg-faint); font-size: 11px; margin-left: 2px; }
.warn { color: var(--color-warning); font-weight: 600; }
.muted { color: var(--color-fg-faint); }

.dex-badge {
  display: inline-block;
  padding: 1px 6px;
  background: var(--color-surface-2);
  border-radius: 4px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
}
.range {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
}
.range.in { background: var(--color-success-soft, rgba(40, 160, 80, 0.12)); color: var(--color-success); }
.range.out { background: var(--color-warning-soft, rgba(180, 100, 0, 0.12)); color: var(--color-warning); }

/* Jupiter perp side badge — long = green, short = red. Shape mirrors
 * .dex-badge / .range so it visually fits the same row. */
.side-badge {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
}
.side-badge.long { background: var(--color-success-soft, rgba(40, 160, 80, 0.12)); color: var(--color-success); }
.side-badge.short { background: var(--color-danger-soft, rgba(200, 60, 60, 0.12)); color: var(--color-danger); }
/* Plain-text Jupiter wordmark fallback when no /images/partners/jupiter
 * asset is shipped — keeps Jupiter card aligned with the Kamino logo
 * variant. */
.proto-fallback-name {
  font-size: 16px;
  font-weight: 700;
  letter-spacing: -0.01em;
  color: var(--color-fg);
}
.proto-empty {
  padding: 20px 4px;
  text-align: center;
  font-size: 12px;
  color: var(--color-fg-faint);
  font-style: normal;
}
.pnl.gain { color: var(--color-success); }
.pnl.loss { color: var(--color-danger); }


.skeleton-block {
  position: absolute; inset: 18px 20px;
  height: auto;
  border-radius: 8px;
  background: linear-gradient(90deg, var(--color-bg-elev) 0%, var(--color-surface) 50%, var(--color-bg-elev) 100%);
  background-size: 200% 100%;
  animation: shimmer 1.4s linear infinite;
}
@keyframes shimmer {
  0% { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
.empty { padding: 24px 0; text-align: center; color: var(--color-fg-faint); font-size: 13px; }
.error { display: flex; gap: 8px; align-items: center; padding: 16px 0; color: var(--color-danger); font-size: 13px; }
.link { background: none; border: 0; padding: 0; color: var(--color-accent); cursor: pointer; font-size: 12px; }
</style>
