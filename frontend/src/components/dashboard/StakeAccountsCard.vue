<script setup lang="ts">
import { computed } from 'vue';
import type { StakeResponse } from '@/types/api';

const props = defineProps<{
  data: StakeResponse | null;
  loading: boolean;
  errorMessage: string | null;
}>();
defineEmits<{ (e: 'retry'): void }>();

const fmtSol = (n: number) =>
  n.toLocaleString('en-US', { maximumFractionDigits: 4 }) + ' SOL';

const totalDelegated = computed(() => {
  const t = props.data?.totals;
  if (!t) return 0;
  return t.activeSol + t.activatingSol + t.deactivatingSol;
});

function shortAddr(addr: string): string {
  return addr.length <= 10 ? addr : `${addr.slice(0, 4)}…${addr.slice(-4)}`;
}

function stateLabel(s: string): string {
  if (s === 'active') return 'Active';
  if (s === 'activating') return 'Activating';
  if (s === 'deactivating') return 'Deactivating';
  if (s === 'inactive') return 'Withdrawable';
  return 'Undelegated';
}
function stateColor(s: string): string {
  if (s === 'active') return 'var(--color-success)';
  if (s === 'activating' || s === 'deactivating') return 'var(--color-warning)';
  return 'var(--color-fg-muted)';
}
</script>

<template>
  <section class="card">
    <header class="head">
      <h3 class="title">Staked SOL</h3>
      <span v-if="loading && data" class="updating">Updating…</span>
    </header>

    <div v-if="errorMessage" class="error">
      <span>{{ errorMessage }}</span>
      <button class="link" type="button" @click="$emit('retry')">Retry</button>
    </div>

    <div v-else-if="!data && loading" class="skeleton-block"></div>

    <div v-else-if="data && data.accounts.length === 0" class="empty">
      No stake accounts found across your wallets.
    </div>

    <template v-else-if="data">
      <div class="totals">
        <div class="tile big">
          <div class="lbl">Total delegated</div>
          <div class="val mono">{{ fmtSol(totalDelegated) }}</div>
        </div>
        <div class="tile">
          <div class="lbl">Active</div>
          <div class="val mono">{{ fmtSol(data.totals.activeSol) }}</div>
        </div>
        <div v-if="data.totals.activatingSol > 0" class="tile">
          <div class="lbl">Activating</div>
          <div class="val mono">{{ fmtSol(data.totals.activatingSol) }}</div>
        </div>
        <div v-if="data.totals.deactivatingSol > 0" class="tile">
          <div class="lbl">Deactivating</div>
          <div class="val mono">{{ fmtSol(data.totals.deactivatingSol) }}</div>
        </div>
        <div v-if="data.totals.inactiveSol > 0" class="tile">
          <div class="lbl">Withdrawable</div>
          <div class="val mono warn">{{ fmtSol(data.totals.inactiveSol) }}</div>
        </div>
        <div v-if="data.totals.undelegatedSol > 0" class="tile">
          <div class="lbl">Undelegated</div>
          <div class="val mono">{{ fmtSol(data.totals.undelegatedSol) }}</div>
        </div>
      </div>

      <div v-if="data.byValidator.length > 0" class="validators">
        <div class="vh">By validator</div>
        <div v-for="v in data.byValidator" :key="v.voter" class="vrow">
          <span class="vname mono">{{ shortAddr(v.voter) }}</span>
          <span class="vbar">
            <span class="vfill" :style="{ width: `${(v.stakeSol / totalDelegated) * 100}%` }"></span>
          </span>
          <span class="vval mono">{{ fmtSol(v.stakeSol) }}</span>
          <span class="vpct">{{ ((v.stakeSol / totalDelegated) * 100).toFixed(1) }}%</span>
        </div>
      </div>

      <details v-if="data.accounts.length > 0" class="acc-list">
        <summary>{{ data.accounts.length }} stake {{ data.accounts.length === 1 ? 'account' : 'accounts' }}</summary>
        <table>
          <thead>
            <tr>
              <th>State</th>
              <th>Validator</th>
              <th>Account</th>
              <th class="num">Stake</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="a in data.accounts" :key="a.pubkey">
              <td>
                <span class="dot" :style="{ background: stateColor(a.state) }"></span>
                {{ stateLabel(a.state) }}
              </td>
              <td class="mono">{{ a.voter ? shortAddr(a.voter) : '—' }}</td>
              <td class="mono">{{ shortAddr(a.pubkey) }}</td>
              <td class="num mono">{{ fmtSol(a.stakeSol > 0 ? a.stakeSol : a.totalSol) }}</td>
            </tr>
          </tbody>
        </table>
      </details>
    </template>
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
}
.head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
.title { margin: 0; font-size: 16px; font-weight: 600; }
.updating { font-size: 11px; color: var(--color-fg-faint); }

.totals { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 16px; }
.tile {
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  padding: 10px 12px;
}
.tile.big { grid-column: span 2; background: var(--color-accent-soft); border-color: transparent; }
.tile .lbl { font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--color-fg-faint); font-weight: 600; }
.tile .val { font-size: 18px; font-weight: 500; margin-top: 4px; }
.tile.big .val { font-size: 22px; color: var(--color-accent); }
.tile .val.warn { color: var(--color-warning); }
/* Phone: Total delegated and Active share one row — drop the big tile's
   2-column span and scale the numbers down. */
@media (max-width: 720px) {
  .totals { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .tile { padding: 8px 10px; }
  .tile.big { grid-column: auto; }
  .tile .val { font-size: 15px; }
  .tile.big .val { font-size: 17px; }
}

.validators { margin-bottom: 12px; }
.vh { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--color-fg-faint); font-weight: 600; margin-bottom: 6px; }
.vrow {
  display: grid;
  grid-template-columns: 90px 1fr auto auto;
  gap: 10px;
  align-items: center;
  padding: 6px 0;
  font-size: 12px;
}
.vname { color: var(--color-fg-muted); }
.vbar { display: block; height: 6px; background: var(--color-surface-2); border-radius: 999px; overflow: hidden; }
.vfill { display: block; height: 100%; background: var(--color-accent); }
.vval { font-size: 12px; }
.vpct { font-size: 11px; color: var(--color-fg-faint); min-width: 44px; text-align: right; }

.acc-list { font-size: 12px; color: var(--color-fg-muted); }
.acc-list summary { cursor: pointer; padding: 6px 0; }
.acc-list table { width: 100%; border-collapse: separate; border-spacing: 0; margin-top: 6px; }
.acc-list th { text-align: left; font-weight: 600; font-size: 10px; text-transform: uppercase; color: var(--color-fg-faint); padding: 14px 14px; border-bottom: 1px solid var(--color-border); }
.acc-list td { padding: 14px 14px; border-bottom: 1px solid var(--color-border); }
.acc-list tr:last-child td { border-bottom: 0; }
.num { text-align: right; }
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; vertical-align: middle; }

/* Loader overlays the card body via absolute positioning so it doesn't
 * displace surrounding content as it appears/disappears. The card itself
 * keeps a min-height matching typical content size, so the page doesn't
 * collapse to nothing on first load. */
.card { position: relative; min-height: 240px; }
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
.empty { padding: 24px 0; text-align: center; color: var(--color-fg-faint); font-size: 13px; }
.error { display: flex; gap: 8px; align-items: center; padding: 16px 0; color: var(--color-danger); font-size: 13px; }
.link { background: none; border: 0; padding: 0; color: var(--color-accent); cursor: pointer; font-size: 12px; }
</style>
