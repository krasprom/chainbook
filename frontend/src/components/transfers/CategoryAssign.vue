<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { api } from '@/api/client';
import { useCategoriesStore, type CategoryLeaf } from '@/stores/categories';
import { useTransfersStore } from '@/stores/transfers';
import type { CategoryNode, Transfer } from '@/types/api';

const props = defineProps<{ transfer: Transfer }>();

const categories = useCategoriesStore();
const transfers = useTransfersStore();

const open = ref(false);
const root = ref<HTMLElement | null>(null);
const saving = ref(false);

interface FlatNode {
  id: string;
  name: string;
  depth: number;
  isLeaf: boolean;
}
function flatten(nodes: CategoryNode[], depth = 0, out: FlatNode[] = []): FlatNode[] {
  for (const n of nodes) {
    out.push({ id: n.id, name: n.name, depth, isLeaf: n.children.length === 0 });
    if (n.children.length > 0) flatten(n.children, depth + 1, out);
  }
  return out;
}

const treeRows = computed(() =>
  categories.trees.map((t) => ({
    treeId: t.id,
    treeName: t.name,
    rows: flatten(t.categories),
  })),
);

const current = computed<CategoryLeaf | null>(() => {
  // The transfer may already have multiple categories assigned (legacy);
  // surface the first leaf we recognise. Anything else is hidden — the
  // single-select intent of this control supersedes prior multi-assigns.
  for (const c of props.transfer.categories) {
    const leaf = categories.byId.get(c.id);
    if (leaf) return leaf;
  }
  return null;
});


function toggleOpen(): void {
  open.value = !open.value;
  if (open.value) void categories.fetch();
}

function close(): void {
  open.value = false;
}

async function pick(id: string): Promise<void> {
  if (saving.value) return;
  saving.value = true;
  try {
    await api.put<Transfer>(`/api/transfers/${props.transfer.id}`, {
      categoryIds: [id],
    });
    await transfers.fetchPage();
  } finally {
    saving.value = false;
    close();
  }
}

async function clearAssignment(): Promise<void> {
  if (saving.value) return;
  saving.value = true;
  try {
    await api.put<Transfer>(`/api/transfers/${props.transfer.id}`, {
      categoryIds: [],
    });
    await transfers.fetchPage();
  } finally {
    saving.value = false;
    close();
  }
}

function handleClickOutside(e: MouseEvent): void {
  if (!root.value) return;
  if (!root.value.contains(e.target as Node)) close();
}

// Attach the document listener ONLY while the dropdown is open. With one of
// these controls per ledger row, an always-on listener meant a listener per
// row (all firing on every page click). Now at most one is registered.
watch(open, (isOpen) => {
  if (isOpen) document.addEventListener('click', handleClickOutside);
  else document.removeEventListener('click', handleClickOutside);
});

onMounted(() => {
  void categories.fetch();
});
onBeforeUnmount(() => document.removeEventListener('click', handleClickOutside));
</script>

<template>
  <div ref="root" class="cat-root">
    <button
      type="button"
      class="trigger"
      :class="{ assigned: !!current, open }"
      :title="current ? `Category: ${current.path}` : 'Assign a category'"
      :aria-expanded="open"
      @click="toggleOpen"
    >
      <span class="lbl">{{ current ? current.name : 'Not assigned.' }}</span>
      <svg width="9" height="9" viewBox="0 0 12 12" fill="none">
        <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>

    <transition name="fade">
      <div v-if="open" class="popover" role="listbox">
        <div v-if="categories.loading && categories.trees.length === 0" class="empty">
          Loading…
        </div>
        <div v-else-if="categories.trees.length === 0" class="empty">
          No categories yet — set them up in Configuration → Categories.
        </div>
        <div v-else class="trees">
          <section v-for="t in treeRows" :key="t.treeId" class="tree">
            <header class="t-head">{{ t.treeName }}</header>
            <ul>
              <li
                v-for="row in t.rows"
                :key="row.id"
                :class="['node', `d-${Math.min(row.depth, 5)}`, { leaf: row.isLeaf, parent: !row.isLeaf }]"
              >
                <button
                  v-if="row.isLeaf"
                  type="button"
                  class="leaf-btn"
                  :class="{ active: current?.id === row.id }"
                  :aria-selected="current?.id === row.id"
                  :disabled="saving"
                  @click="pick(row.id)"
                >
                  {{ row.name }}
                </button>
                <span v-else class="parent-label">{{ row.name }}</span>
              </li>
            </ul>
          </section>
        </div>

        <button
          v-if="current"
          type="button"
          class="clear"
          :disabled="saving"
          @click="clearAssignment"
        >
          Remove category
        </button>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.cat-root {
  position: relative;
  display: inline-flex;
}
.trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px 4px 11px;
  font-size: 10.5px;
  font-weight: 500;
  line-height: 1.3;
  /* Empty state: faint, italic, dashed border so it reads as "not yet
     filled in" rather than as an active label. */
  color: var(--color-fg-faint);
  background: transparent;
  border: 1px dashed var(--color-border);
  border-radius: 999px;
  cursor: pointer;
  transition: border-color 120ms, color 120ms, background-color 120ms;
  min-width: 170px;
  max-width: 220px;
  justify-content: space-between;
}
.trigger:hover,
.trigger.open {
  border-color: var(--color-border-strong);
  color: var(--color-fg-muted);
}
/* Assigned state — soft, low-contrast pastel so the row stays readable
   and the chip never visually shouts. */
/* Assigned state — soft surface-2 pill with a slightly darker solid
   border so the chip reads as a low-contrast, already-filled control. */
.trigger.assigned {
  background: var(--color-surface-2);
  border: 1px solid var(--color-border-strong);
  color: var(--color-fg-muted);
}
.trigger.assigned:hover,
.trigger.assigned.open {
  border-color: color-mix(in srgb, var(--color-border-strong) 70%, var(--color-fg-muted));
  color: var(--color-fg);
}
.trigger .lbl {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.popover {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 70;
  width: 240px;
  max-height: 340px;
  display: flex;
  flex-direction: column;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  box-shadow: var(--shadow-pop);
  overflow: hidden;
}
.empty {
  padding: 16px 12px;
  text-align: center;
  font-size: 12px;
  color: var(--color-fg-muted);
}

/* Tree view — every tree is a section with a header and a flat list of
   nested nodes; depth is rendered via a left-padding step so the
   parent → child relationship reads at a glance. Parent rows are
   non-interactive labels; leaves are click-to-assign buttons. */
.trees { overflow-y: auto; padding: 6px; flex: 1; }
.tree + .tree { margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--color-border); }
.t-head {
  font-size: 9.5px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--color-fg-faint);
  font-weight: 600;
  padding: 4px 6px;
}
.tree ul { list-style: none; padding: 0; margin: 0; }
.node { padding: 0; }
.d-0 .leaf-btn,
.d-0 .parent-label { padding-left: 8px; }
.d-1 .leaf-btn,
.d-1 .parent-label { padding-left: 22px; }
.d-2 .leaf-btn,
.d-2 .parent-label { padding-left: 36px; }
.d-3 .leaf-btn,
.d-3 .parent-label { padding-left: 50px; }
.d-4 .leaf-btn,
.d-4 .parent-label { padding-left: 64px; }
.d-5 .leaf-btn,
.d-5 .parent-label { padding-left: 78px; }

.parent-label {
  display: block;
  padding-top: 5px;
  padding-bottom: 5px;
  padding-right: 8px;
  font-size: 12px;
  color: var(--color-fg-muted);
  font-weight: 500;
  cursor: default;
}
.leaf-btn {
  display: block;
  width: 100%;
  text-align: left;
  background: transparent;
  border: 0;
  border-radius: 5px;
  padding-top: 5px;
  padding-bottom: 5px;
  padding-right: 8px;
  font-size: 12px;
  color: var(--color-fg);
  cursor: pointer;
}
.leaf-btn:hover { background: var(--color-surface); }
.leaf-btn.active {
  background: color-mix(in srgb, var(--color-accent) 12%, transparent);
  color: var(--color-fg);
  font-weight: 600;
}
.leaf-btn:disabled { opacity: 0.5; cursor: progress; }

.clear {
  border: 0;
  border-top: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-danger);
  font-size: 11.5px;
  padding: 8px;
  cursor: pointer;
  width: 100%;
  text-align: left;
}
.clear:hover { background: var(--color-surface); }
.clear:disabled { opacity: 0.5; cursor: progress; }

.fade-enter-active,
.fade-leave-active { transition: opacity 120ms, transform 120ms; }
.fade-enter-from,
.fade-leave-to { opacity: 0; transform: translateY(-4px); }
</style>
