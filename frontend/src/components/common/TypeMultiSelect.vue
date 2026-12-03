<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { TRANSFER_TYPE_OPTIONS, findTypeOption, type TypeOption } from '@/lib/transfer-types';

const props = defineProps<{ modelValue: string[] }>();
const emit = defineEmits<{ (e: 'update:modelValue', v: string[]): void }>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);
const query = ref('');

const selected = computed(() => props.modelValue);

const filtered = computed<ReadonlyArray<TypeOption>>(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return TRANSFER_TYPE_OPTIONS;
  return TRANSFER_TYPE_OPTIONS.filter(
    (o) =>
      o.value.toLowerCase().includes(q) ||
      o.label.toLowerCase().includes(q) ||
      o.group.toLowerCase().includes(q),
  );
});

const grouped = computed(() => {
  const out = new Map<string, TypeOption[]>();
  for (const opt of filtered.value) {
    const g = out.get(opt.group) ?? [];
    g.push(opt);
    out.set(opt.group, g);
  }
  return [...out.entries()];
});

function toggleOpen(): void {
  open.value = !open.value;
}

function close(): void {
  open.value = false;
}

function isSelected(value: string): boolean {
  return selected.value.includes(value);
}

function pick(value: string): void {
  const next = isSelected(value)
    ? selected.value.filter((v) => v !== value)
    : [...selected.value, value];
  emit('update:modelValue', next);
}

function removeChip(value: string, ev: Event): void {
  ev.stopPropagation();
  emit('update:modelValue', selected.value.filter((v) => v !== value));
}

function clearAll(): void {
  emit('update:modelValue', []);
}

function handleClickOutside(e: MouseEvent): void {
  if (!root.value) return;
  if (!root.value.contains(e.target as Node)) close();
}

onMounted(() => document.addEventListener('click', handleClickOutside));
onBeforeUnmount(() => document.removeEventListener('click', handleClickOutside));
</script>

<template>
  <div ref="root" class="ms-root" :class="{ open }">
    <button class="trigger" type="button" :aria-expanded="open" @click="toggleOpen">
      <span v-if="selected.length === 0" class="placeholder">Any type</span>
      <span v-else class="chips">
        <span
          v-for="v in selected"
          :key="v"
          class="chip"
          @click.stop
        >
          {{ findTypeOption(v)?.label ?? v }}
          <button class="chip-x" type="button" @click="removeChip(v, $event)">×</button>
        </span>
      </span>
      <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
        <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>

    <transition name="fade">
      <div v-if="open" class="popover" role="listbox">
        <div class="search-wrap">
          <input v-model="query" placeholder="Search types…" />
          <button v-if="selected.length > 0" type="button" class="link" @click="clearAll">Clear</button>
        </div>
        <div v-if="filtered.length === 0" class="empty">No matches.</div>
        <div v-else class="groups">
          <div v-for="[group, opts] in grouped" :key="group" class="group">
            <div class="g-head">{{ group }}</div>
            <button
              v-for="o in opts"
              :key="o.value"
              type="button"
              class="opt"
              :class="{ active: isSelected(o.value) }"
              role="option"
              :aria-selected="isSelected(o.value)"
              @click="pick(o.value)"
            >
              <span class="check" aria-hidden="true">
                <svg v-if="isSelected(o.value)" width="11" height="11" viewBox="0 0 12 12" fill="none">
                  <path d="M2 6.5L5 9L10 3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </span>
              <span class="label">{{ o.label }}</span>
              <span class="value">{{ o.value }}</span>
            </button>
          </div>
        </div>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.ms-root {
  position: relative;
  display: inline-flex;
  width: 100%;
}
.trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: var(--control-h);
  padding: 4px 8px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-bg-elev);
  color: var(--color-fg);
  font-size: 12.5px;
  cursor: pointer;
  text-align: left;
  box-sizing: border-box;
}
.trigger:hover { border-color: var(--color-border-strong); }
.placeholder { color: var(--color-fg-faint); flex: 1; }
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  flex: 1;
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  padding: 2px 6px 2px 8px;
  border-radius: 999px;
  background: var(--color-surface-2);
  color: var(--color-fg);
  border: 1px solid var(--color-border);
}
.chip-x {
  background: transparent;
  border: 0;
  color: var(--color-fg-faint);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  padding: 0 2px;
}
.chip-x:hover { color: var(--color-danger); }

.popover {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 70;
  /* Wide enough to show "TRANSFER_CHECKED" without wrapping the
     human label across multiple lines. min-width pins the lower
     bound; max-width keeps it from blowing out on a wide trigger. */
  min-width: max(100%, 280px);
  max-width: 360px;
  max-height: 320px;
  display: flex;
  flex-direction: column;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  box-shadow: var(--shadow-pop);
  overflow: hidden;
}
.search-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-bg);
}
.search-wrap input {
  flex: 1;
  font-size: 12px;
  padding: 5px 8px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-bg-elev);
  color: var(--color-fg);
}
.link {
  background: transparent;
  border: 0;
  color: var(--color-accent);
  font-size: 11px;
  cursor: pointer;
  padding: 0 4px;
}
.link:hover { text-decoration: underline; }

.empty { padding: 14px; font-size: 12px; color: var(--color-fg-muted); text-align: center; }
.groups { overflow-y: auto; overflow-x: hidden; padding: 4px; }
.group + .group { margin-top: 2px; }
.g-head {
  padding: 6px 8px 3px;
  font-size: 9.5px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--color-fg-faint);
  font-weight: 600;
}
.opt {
  display: grid;
  /* Track 1: checkbox; track 2: human label (shrinks); track 3: code. */
  grid-template-columns: 16px minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
  width: 100%;
  padding: 6px 8px;
  border: 0;
  background: transparent;
  border-radius: 5px;
  cursor: pointer;
  font-size: 12px;
  color: var(--color-fg);
  text-align: left;
  min-width: 0;
}
.opt .label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.opt:hover { background: var(--color-surface); }
.opt.active { background: color-mix(in srgb, var(--color-accent) 8%, transparent); }
.check {
  width: 14px;
  height: 14px;
  display: inline-grid;
  place-items: center;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  color: var(--color-accent);
  background: var(--color-bg);
}
.opt.active .check { border-color: var(--color-accent); }
.opt .label { font-weight: 500; }
.opt .value {
  font-family: 'JetBrains Mono', ui-monospace, monospace;
  font-size: 10.5px;
  color: var(--color-fg-faint);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 140px;
}

.fade-enter-active,
.fade-leave-active { transition: opacity 120ms, transform 120ms; }
.fade-enter-from,
.fade-leave-to { opacity: 0; transform: translateY(-4px); }
</style>
