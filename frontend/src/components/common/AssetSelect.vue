<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { Holding } from '@/types/api';
import { isKaminoSyntheticMint, isJupiterSyntheticMint } from '@/types/api';
import {
  SOL_MINT, STABLECOIN_MINTS, colorForMint, shortMint,
} from '@/lib/dashboard-defaults';

const props = defineProps<{
  holdings: Holding[];
  historicalMints: { mint: string; symbol: string | null }[];
  modelValue: string;
  /** When true, an "All assets" option clears the selection (modelValue=''). */
  allowEmpty?: boolean;
  /** Trigger label when modelValue is empty (only meaningful with allowEmpty). */
  emptyLabel?: string;
}>();
const emit = defineEmits<{ (e: 'update:modelValue', v: string): void }>();

const open = ref(false);
const query = ref('');
const root = ref<HTMLElement | null>(null);
const showHistorical = ref(false);

interface GroupItem { mint: string; symbol: string | null; logoUri?: string | null; discovered?: boolean }
interface Group { name: string; items: GroupItem[] }

const groups = computed<Group[]>(() => {
  const q = query.value.trim().toLowerCase();
  const filter = (it: GroupItem) => {
    if (!q) return true;
    return (it.symbol ?? '').toLowerCase().includes(q) || it.mint.toLowerCase().includes(q);
  };

  // Synthetic Kamino rows (mint = `__kamino__:<obligation>`) carry
  // multi-asset net values that aren't selectable as a single underlying.
  // They live exclusively in the Holdings card as standalone rows.
  const heldByMint = new Map<string, Holding>();
  for (const h of props.holdings) {
    if ((isKaminoSyntheticMint(h.mint) || isJupiterSyntheticMint(h.mint))) continue;
    heldByMint.set(h.mint, h);
  }
  const histByMint = new Map<string, { mint: string; symbol: string | null }>();
  for (const h of props.historicalMints) histByMint.set(h.mint, h);

  const solHeld = heldByMint.get(SOL_MINT);
  const sol: GroupItem = solHeld
    ? { mint: solHeld.mint, symbol: solHeld.symbol, logoUri: solHeld.logoUri }
    : { mint: SOL_MINT, symbol: 'SOL' };

  // Stablecoins: include any mint in our STABLECOIN_MINTS that the user
  // has either currently held OR ever transacted. This way USDC/USDT/etc.
  // remain visible in their dedicated group even after the user has spent
  // them all (instead of getting hidden under the collapsed Historical).
  const stablecoins: GroupItem[] = STABLECOIN_MINTS
    .map((m): GroupItem | null => {
      const held = heldByMint.get(m);
      if (held) return { mint: held.mint, symbol: held.symbol, logoUri: held.logoUri };
      const hist = histByMint.get(m);
      if (hist) return { mint: hist.mint, symbol: hist.symbol };
      return null;
    })
    .filter((x): x is GroupItem => x !== null);

  const heldOther: GroupItem[] = props.holdings
    .filter((h) => h.mint !== SOL_MINT && !STABLECOIN_MINTS.includes(h.mint) && h.source === 'ledger' && !(isKaminoSyntheticMint(h.mint) || isJupiterSyntheticMint(h.mint)))
    .sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1))
    .map((h) => ({ mint: h.mint, symbol: h.symbol, logoUri: h.logoUri }));

  const discovered: GroupItem[] = props.holdings
    .filter((h) => h.source === 'onchain' && !(isKaminoSyntheticMint(h.mint) || isJupiterSyntheticMint(h.mint)))
    .sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1))
    .map((h) => ({ mint: h.mint, symbol: h.symbol, logoUri: h.logoUri, discovered: true }));

  const out: Group[] = [
    { name: 'SOL', items: [sol].filter(filter) },
    { name: 'Stablecoins', items: stablecoins.filter(filter) },
    { name: 'Held now', items: heldOther.filter(filter) },
    { name: 'Discovered (not in ledger)', items: discovered.filter(filter) },
  ];
  if (showHistorical.value) {
    // Historical: everything ever-touched minus what's already promoted
    // above (SOL and stablecoins).
    const promotedSet = new Set<string>([SOL_MINT, ...STABLECOIN_MINTS]);
    out.push({
      name: 'Historical',
      items: props.historicalMints
        .filter((h) => !promotedSet.has(h.mint))
        .filter(filter)
        .map((it) => ({ mint: it.mint, symbol: it.symbol })),
    });
  }
  return out.filter((g) => g.items.length > 0);
});

function pick(mint: string): void {
  emit('update:modelValue', mint);
  open.value = false;
}

function close(): void { open.value = false; }
function handleClickOutside(e: MouseEvent): void {
  if (!root.value) return;
  if (!root.value.contains(e.target as Node)) close();
}
onMounted(() => document.addEventListener('click', handleClickOutside));
onBeforeUnmount(() => document.removeEventListener('click', handleClickOutside));

function symbolFor(mint: string): string {
  if (mint === SOL_MINT) return 'SOL';
  const held = props.holdings.find((h) => h.mint === mint);
  if (held?.symbol) return held.symbol;
  const hist = props.historicalMints.find((h) => h.mint === mint);
  if (hist?.symbol) return hist.symbol;
  return shortMint(mint);
}

const isEmpty = computed(() => props.allowEmpty && !props.modelValue);
const selectedSymbol = computed(() =>
  isEmpty.value ? (props.emptyLabel ?? 'All assets') : symbolFor(props.modelValue),
);
const selectedColor = computed(() => colorForMint(props.modelValue));
const selectedLogo = computed(() => {
  const m = props.modelValue;
  return props.holdings.find((h) => h.mint === m)?.logoUri ?? null;
});
</script>

<template>
  <div ref="root" class="ams-root" :class="{ open }">
    <button class="trigger" type="button" :aria-expanded="open" @click="open = !open">
      <template v-if="isEmpty">
        <span class="placeholder">{{ selectedSymbol }}</span>
      </template>
      <template v-else>
        <img v-if="selectedLogo" class="logo" :src="selectedLogo" :alt="selectedSymbol" />
        <span v-else class="dot" :style="{ background: selectedColor }"></span>
        <span class="sym">{{ selectedSymbol }}</span>
        <span class="mint mono">{{ shortMint(modelValue) }}</span>
      </template>
      <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
        <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5"
              stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>
    <transition name="fade">
      <div v-if="open" class="popover" role="listbox">
        <div class="search-wrap">
          <input v-model="query" placeholder="Search asset…" autofocus />
        </div>
        <button
          v-if="allowEmpty"
          class="opt all-assets"
          :class="{ active: !modelValue }"
          type="button"
          @click="pick('')"
        >
          <span class="dot" style="background: var(--color-border-strong)"></span>
          <span class="lbl">{{ emptyLabel ?? 'All assets' }}</span>
        </button>
        <div v-if="groups.length === 0" class="empty">No matches.</div>
        <div v-for="g in groups" :key="g.name" class="group">
          <div class="g-head">{{ g.name }}</div>
          <button
            v-for="it in g.items"
            :key="it.mint"
            class="opt"
            :class="{ active: modelValue === it.mint }"
            type="button"
            role="option"
            :aria-selected="modelValue === it.mint"
            @click="pick(it.mint)"
          >
            <img v-if="it.logoUri" class="logo-sm" :src="it.logoUri" :alt="it.symbol ?? ''" />
            <span v-else class="dot" :style="{ background: colorForMint(it.mint) }"></span>
            <span class="lbl">{{ it.symbol ?? shortMint(it.mint) }}</span>
            <span v-if="it.discovered" class="badge" title="Discovered on-chain — not yet in transfer ledger">discovered</span>
            <span class="mint mono">{{ shortMint(it.mint) }}</span>
          </button>
        </div>
        <button class="hist-toggle" type="button" @click="showHistorical = !showHistorical">
          {{ showHistorical ? 'Hide historical' : 'Show historical' }}
        </button>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.ams-root { position: relative; display: inline-block; }
.trigger {
  display: flex; align-items: center; gap: 8px;
  height: var(--control-h);
  padding: 0 11px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-bg-elev);
  font-size: 13px; color: var(--color-fg);
}
.trigger:hover { border-color: var(--color-border-strong); }
.dot { width: 10px; height: 10px; border-radius: 50%; }
.logo { width: 16px; height: 16px; border-radius: 50%; object-fit: cover; background: var(--color-surface); }
.logo-sm { width: 12px; height: 12px; border-radius: 50%; object-fit: cover; background: var(--color-surface); }
.sym { font-weight: 500; }
.mint { font-size: 11px; color: var(--color-fg-faint); }
.badge {
  font-size: 9px; text-transform: uppercase; letter-spacing: 0.04em;
  padding: 1px 5px; border-radius: 999px;
  background: var(--color-accent-soft); color: var(--color-accent);
}
.popover {
  position: absolute; top: calc(var(--control-h) + 4px); left: 0;
  width: 320px; max-height: 380px;
  overflow-y: auto; overflow-x: hidden;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  box-shadow: var(--shadow-pop);
  padding: 8px; z-index: 50;
}
.search-wrap { padding: 0 4px 6px; }
.search-wrap input { width: 100%; height: 28px; }
.empty { padding: 12px; color: var(--color-fg-faint); font-size: 12px; }
.group { padding: 4px 0; }
.g-head {
  padding: 4px 8px;
  font-size: 10px; text-transform: uppercase;
  letter-spacing: 0.06em; color: var(--color-fg-faint);
}
.opt {
  display: grid;
  grid-template-columns: 14px minmax(0, 1fr) auto auto;
  gap: 8px; align-items: center;
  width: 100%; padding: 6px 8px;
  background: transparent; border: 0;
  border-radius: 6px; cursor: pointer;
  font-size: 13px; color: var(--color-fg); text-align: left;
}
.opt:hover { background: var(--color-surface-2); }
.opt.active { background: var(--color-accent-soft); }
.opt .lbl { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.opt .mint { flex-shrink: 0; }
.placeholder {
  color: var(--color-fg-muted);
  flex: 1;
  text-align: left;
  font-weight: 500;
}
.all-assets {
  margin: 0 4px 4px;
  padding: 7px 8px;
  border-bottom: 1px solid var(--color-border);
  border-radius: 6px 6px 0 0;
}
.hist-toggle {
  display: block; width: 100%; margin-top: 4px;
  background: none; border: 0; padding: 6px 8px;
  font-size: 12px; color: var(--color-fg-muted); cursor: pointer;
}
.hist-toggle:hover { color: var(--color-fg); }
.fade-enter-active, .fade-leave-active { transition: opacity 0.12s ease; }
.fade-enter-from, .fade-leave-to { opacity: 0; }

/* Phone: symbol only — the mint tail eats half the column — and a
   near-full-width popover so options are comfortably tappable. */
@media (max-width: 720px) {
  .trigger .mint,
  .opt .mint { display: none; }
  .popover { width: calc(100vw - 48px); max-width: 400px; }
}
</style>
