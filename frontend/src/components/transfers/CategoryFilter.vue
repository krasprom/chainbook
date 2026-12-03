<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useCategoriesStore } from '@/stores/categories';
import type { CategoryNode } from '@/types/api';

const props = defineProps<{ modelValue: string[] }>();
const emit = defineEmits<{ (e: 'update:modelValue', v: string[]): void }>();

const categories = useCategoriesStore();

/** Sentinel id meaning "transfers with NO category assigned at all". The
 * backend recognises this exact string in the categoryIds CSV and treats
 * it as a NOT-IN-assignments branch. */
const NONE_SENTINEL = '__none__';

const open = ref(false);
const root = ref<HTMLElement | null>(null);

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

const summary = computed(() => {
  const n = props.modelValue.length;
  if (n === 0) return 'Any category';
  if (n === 1) {
    const id = props.modelValue[0]!;
    if (id === NONE_SENTINEL) return 'Not assigned';
    const leaf = categories.byId.get(id);
    return leaf?.name ?? '1 selected';
  }
  return `${n} selected`;
});

function isSelected(id: string): boolean {
  return props.modelValue.includes(id);
}

function toggle(id: string): void {
  if (isSelected(id)) {
    emit('update:modelValue', props.modelValue.filter((v) => v !== id));
  } else {
    emit('update:modelValue', [...props.modelValue, id]);
  }
}

function clearAll(): void {
  emit('update:modelValue', []);
}

function toggleOpen(): void {
  open.value = !open.value;
  if (open.value) void categories.fetch();
}

function handleClickOutside(e: MouseEvent): void {
  if (!root.value) return;
  if (!root.value.contains(e.target as Node)) open.value = false;
}

onMounted(() => {
  document.addEventListener('click', handleClickOutside);
  void categories.fetch();
});
onBeforeUnmount(() => document.removeEventListener('click', handleClickOutside));
</script>

<template>
  <div ref="root" class="cat-root">
    <button
      type="button"
      class="trigger"
      :aria-expanded="open"
      @click="toggleOpen"
    >
      <span class="lbl" :class="{ placeholder: modelValue.length === 0 }">{{ summary }}</span>
      <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
        <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>

    <transition name="fade">
      <div v-if="open" class="popover">
        <div v-if="categories.loading && categories.trees.length === 0" class="empty">Loading…</div>
        <div v-else-if="categories.trees.length === 0" class="empty">
          No categories yet — set them up in Configuration → Categories.
        </div>
        <div v-else class="trees">
          <!-- Sentinel option: transfers with NO category assigned. -->
          <button
            type="button"
            class="leaf-btn d-0 sentinel"
            :class="{ active: isSelected(NONE_SENTINEL) }"
            @click="toggle(NONE_SENTINEL)"
          >
            <span class="cb" aria-hidden="true">
              <svg v-if="isSelected(NONE_SENTINEL)" width="11" height="11" viewBox="0 0 12 12" fill="none">
                <path d="M2 6.5L5 9L10 3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
            </span>
            Not assigned
          </button>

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
                  :class="{ active: isSelected(row.id) }"
                  :aria-selected="isSelected(row.id)"
                  @click="toggle(row.id)"
                >
                  <span class="cb" aria-hidden="true">
                    <svg v-if="isSelected(row.id)" width="11" height="11" viewBox="0 0 12 12" fill="none">
                      <path d="M2 6.5L5 9L10 3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                  </span>
                  {{ row.name }}
                </button>
                <span v-else class="parent-label">{{ row.name }}</span>
              </li>
            </ul>
          </section>
        </div>

        <button v-if="modelValue.length > 0" type="button" class="clear" @click="clearAll">
          Clear selection
        </button>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.cat-root {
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
  font-size: 12.5px;
  cursor: pointer;
  text-align: left;
  box-sizing: border-box;
  justify-content: space-between;
}
.trigger:hover { border-color: var(--color-border-strong); }
.lbl { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lbl.placeholder { color: var(--color-fg-faint); }

.popover {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  /* Popover sits inside a narrow filter cell — let it ignore parent
   * width and grow to its natural content size, capped by the viewport. */
  min-width: 320px;
  max-width: min(420px, calc(100vw - 24px));
  z-index: 70;
  max-height: 420px;
  display: flex;
  flex-direction: column;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  box-shadow: var(--shadow-pop);
  overflow: hidden;
}
.empty { padding: 14px; font-size: 12px; color: var(--color-fg-muted); text-align: center; }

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
  display: flex;
  align-items: center;
  gap: 8px;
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
.leaf-btn.active { background: color-mix(in srgb, var(--color-accent) 8%, transparent); }
.cb {
  width: 14px;
  height: 14px;
  display: inline-grid;
  place-items: center;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  color: var(--color-accent);
  background: var(--color-bg);
  flex-shrink: 0;
}
.leaf-btn.active .cb { border-color: var(--color-accent); }

.clear {
  border: 0;
  border-top: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-accent);
  font-size: 11.5px;
  padding: 8px;
  cursor: pointer;
  width: 100%;
  text-align: left;
}
.clear:hover { background: var(--color-surface); }

.sentinel {
  color: var(--color-fg-muted);
}
.sentinel.active { color: var(--color-fg); }

.fade-enter-active, .fade-leave-active { transition: opacity 120ms, transform 120ms; }
.fade-enter-from, .fade-leave-to { opacity: 0; transform: translateY(-4px); }
</style>
