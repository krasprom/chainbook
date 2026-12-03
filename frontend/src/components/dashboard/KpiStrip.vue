<script setup lang="ts">
defineProps<{
  totalUsd: number;
  holdingsCount: number;
  walletsCount: number;
  loading?: boolean;
}>();

const fmtUsd = (n: number) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
</script>

<template>
  <section class="kpi">
    <div class="tile">
      <div class="lbl">Total USD</div>
      <div v-if="loading" class="skeleton skeleton-lg"></div>
      <div v-else class="val mono">{{ fmtUsd(totalUsd) }}</div>
    </div>
    <div class="tile">
      <div class="lbl">Holdings</div>
      <div v-if="loading" class="skeleton skeleton-md"></div>
      <div v-else class="val">{{ holdingsCount }} <span class="muted">assets</span></div>
    </div>
    <div class="tile">
      <div class="lbl">Wallets</div>
      <div v-if="loading" class="skeleton skeleton-md"></div>
      <div v-else class="val">{{ walletsCount }}</div>
    </div>
  </section>
</template>

<style scoped>
.kpi {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
}
.tile {
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  padding: 8px 10px;
  box-shadow: var(--shadow-card);
}
.lbl {
  font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em;
  color: var(--color-fg-faint); font-weight: 600;
}
.val {
  margin-top: 2px;
  font-size: 16px; font-weight: 500;
  color: var(--color-fg);
}
.muted { color: var(--color-fg-faint); font-size: 11px; font-weight: 400; }
.skeleton {
  margin-top: 6px; height: 22px; border-radius: 6px;
  background: linear-gradient(90deg, var(--color-bg-elev) 0%, var(--color-surface) 50%, var(--color-bg-elev) 100%);
  background-size: 200% 100%;
  animation: shimmer 1.2s linear infinite;
}
.skeleton-lg { width: 60%; }
.skeleton-md { width: 30%; height: 18px; }
@keyframes shimmer {
  0%   { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
@media (max-width: 640px) {
  .kpi { grid-template-columns: 1fr 1fr; }
}
</style>
