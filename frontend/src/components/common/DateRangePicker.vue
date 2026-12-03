<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

const props = defineProps<{
  /** YYYY-MM-DD or empty string. */
  from: string;
  to: string;
}>();
const emit = defineEmits<{
  (e: 'update:from', v: string): void;
  (e: 'update:to', v: string): void;
}>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);

interface Preset {
  id: string;
  label: string;
  apply: () => { from: string; to: string };
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function daysAgo(n: number): Date {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return d;
}

function monthsAgo(n: number): Date {
  const d = new Date();
  d.setUTCMonth(d.getUTCMonth() - n);
  return d;
}

const PRESETS: Preset[] = [
  { id: 'today',    label: 'Today',         apply: () => { const d = isoDate(new Date()); return { from: d, to: d }; } },
  { id: 'last7d',   label: 'Last 7 days',   apply: () => ({ from: isoDate(daysAgo(7)),  to: isoDate(new Date()) }) },
  { id: 'last30d',  label: 'Last 30 days',  apply: () => ({ from: isoDate(daysAgo(30)), to: isoDate(new Date()) }) },
  { id: 'last3m',   label: 'Last 3 months', apply: () => ({ from: isoDate(monthsAgo(3)),  to: isoDate(new Date()) }) },
  { id: 'last9m',   label: 'Last 9 months', apply: () => ({ from: isoDate(monthsAgo(9)),  to: isoDate(new Date()) }) },
  { id: 'last1y',   label: 'Last 12 months', apply: () => ({ from: isoDate(monthsAgo(12)), to: isoDate(new Date()) }) },
  { id: 'ytd',      label: 'Year to date',  apply: () => {
      const d = new Date();
      const start = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
      return { from: isoDate(start), to: isoDate(d) };
    } },
  { id: 'all',      label: 'All time',      apply: () => ({ from: '', to: '' }) },
];

// `YYYY-MM-DD` from <input type=date> → `YYYY.MM.DD` for display.
// Dots are slightly narrower than hyphens in our UI font (Inter) and
// read better as a date in the compact trigger.
const dotted = (iso: string): string => iso.replaceAll('-', '.');

const summary = computed(() => {
  if (!props.from && !props.to) return 'All time';
  if (props.from && props.to) return `${dotted(props.from)} → ${dotted(props.to)}`;
  if (props.from) return `from ${dotted(props.from)}`;
  return `until ${dotted(props.to)}`;
});

function applyPreset(p: Preset): void {
  const next = p.apply();
  emit('update:from', next.from);
  emit('update:to', next.to);
  open.value = false;
}

function handleClickOutside(e: MouseEvent): void {
  if (!root.value) return;
  if (!root.value.contains(e.target as Node)) open.value = false;
}

onMounted(() => document.addEventListener('click', handleClickOutside));
onBeforeUnmount(() => document.removeEventListener('click', handleClickOutside));
</script>

<template>
  <div ref="root" class="dr-root">
    <button class="trigger" type="button" :aria-expanded="open" @click="open = !open">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
        <rect x="3" y="4" width="18" height="18" rx="2" />
        <line x1="16" y1="2" x2="16" y2="6" />
        <line x1="8" y1="2" x2="8" y2="6" />
        <line x1="3" y1="10" x2="21" y2="10" />
      </svg>
      <span class="summary">{{ summary }}</span>
      <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
        <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>

    <transition name="fade">
      <div v-if="open" class="popover">
        <div class="presets">
          <button
            v-for="p in PRESETS"
            :key="p.id"
            type="button"
            class="preset"
            @click="applyPreset(p)"
          >{{ p.label }}</button>
        </div>
        <div class="custom">
          <label>
            <span class="lbl">From</span>
            <input
              type="date"
              :value="from"
              @input="emit('update:from', ($event.target as HTMLInputElement).value)"
            />
          </label>
          <label>
            <span class="lbl">To</span>
            <input
              type="date"
              :value="to"
              @input="emit('update:to', ($event.target as HTMLInputElement).value)"
            />
          </label>
        </div>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.dr-root {
  position: relative;
  display: inline-flex;
  width: 100%;
}
.trigger {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: var(--control-h);
  padding: 0 10px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-bg-elev);
  color: var(--color-fg);
  /* Full ISO range "YYYY.MM.DD → YYYY.MM.DD" is 23 chars; 11px keeps it
     on one line in the column width used by TransferFilters. */
  font-size: 11px;
  cursor: pointer;
  text-align: left;
  box-sizing: border-box;
}
.trigger:hover { border-color: var(--color-border-strong); }
.trigger svg { color: var(--color-fg-faint); flex-shrink: 0; }
.summary { flex: 1; color: var(--color-fg); }

.popover {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 70;
  width: 280px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  box-shadow: var(--shadow-pop);
  padding: 8px;
}
.presets {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--color-border);
}
.preset {
  background: transparent;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  padding: 6px 8px;
  font-size: 11.5px;
  cursor: pointer;
  color: var(--color-fg);
  text-align: left;
}
.preset:hover {
  background: var(--color-surface);
  border-color: var(--color-border-strong);
}
.custom {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  padding-top: 8px;
}
.custom label { display: grid; gap: 3px; }
.lbl {
  font-size: 9.5px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-fg-faint);
  font-weight: 600;
}
.custom input {
  font-size: 12px;
  padding: 5px 7px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-bg);
  color: var(--color-fg);
  width: 100%;
}

.fade-enter-active,
.fade-leave-active { transition: opacity 120ms, transform 120ms; }
.fade-enter-from,
.fade-leave-to { opacity: 0; transform: translateY(-4px); }
</style>
