<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api } from '@/api/client';
import type { CategoryNode, CategoryTree } from '@/types/api';

const trees = ref<CategoryTree[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);

const selectedTreeId = ref<string | null>(null);
const selectedRootId = ref<string | null>(null);

const newTreeName = ref('');
const newRootName = ref('');
const newChildName = ref('');

const selectedTree = computed(() => trees.value.find((t) => t.id === selectedTreeId.value) ?? null);
const rootCategories = computed(() => selectedTree.value?.categories ?? []);
const selectedRoot = computed(() =>
  rootCategories.value.find((c) => c.id === selectedRootId.value) ?? null,
);
const childCategories = computed(() => selectedRoot.value?.children ?? []);

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    trees.value = await api.get<CategoryTree[]>('/api/category-trees');
    if (trees.value.length > 0 && !selectedTreeId.value) {
      selectedTreeId.value = trees.value[0]!.id;
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Failed to load categories';
  } finally {
    loading.value = false;
  }
}

async function createTree(): Promise<void> {
  if (!newTreeName.value.trim()) return;
  await api.post<CategoryTree>('/api/category-trees', {
    name: newTreeName.value.trim(),
    treeType: 'custom',
  });
  newTreeName.value = '';
  await load();
}

async function deleteTree(id: string): Promise<void> {
  if (!window.confirm('Delete this tree?')) return;
  await api.delete(`/api/category-trees/${id}`);
  if (selectedTreeId.value === id) selectedTreeId.value = null;
  await load();
}

async function createRoot(): Promise<void> {
  if (!selectedTreeId.value || !newRootName.value.trim()) return;
  await api.post('/api/categories', {
    treeId: selectedTreeId.value,
    name: newRootName.value.trim(),
  });
  newRootName.value = '';
  await load();
}

async function createChild(): Promise<void> {
  if (!selectedTreeId.value || !selectedRootId.value || !newChildName.value.trim()) return;
  await api.post('/api/categories', {
    treeId: selectedTreeId.value,
    parentId: selectedRootId.value,
    name: newChildName.value.trim(),
  });
  newChildName.value = '';
  await load();
}

async function deleteCategory(id: string): Promise<void> {
  if (!window.confirm('Delete this category? Sub-categories and assignments are removed.')) return;
  await api.delete(`/api/categories/${id}`);
  await load();
}

// ─── Inline rename ────────────────────────────────────────────────────────
type EditTarget = { kind: 'tree' | 'category'; id: string } | null;
const editing = ref<EditTarget>(null);
const editName = ref('');
const editError = ref<string | null>(null);

function isEditing(kind: 'tree' | 'category', id: string): boolean {
  return editing.value?.kind === kind && editing.value.id === id;
}
function startEdit(kind: 'tree' | 'category', id: string, current: string): void {
  editing.value = { kind, id };
  editName.value = current;
  editError.value = null;
}
function cancelEdit(): void {
  editing.value = null;
  editName.value = '';
  editError.value = null;
}
async function saveEdit(): Promise<void> {
  const target = editing.value;
  const name = editName.value.trim();
  if (!target) return;
  if (!name) {
    // HTML `required` doesn't catch whitespace-only values — surface
    // an inline message instead of silently swallowing the submit.
    editError.value = 'Name cannot be empty';
    return;
  }
  const url = target.kind === 'tree'
    ? `/api/category-trees/${target.id}`
    : `/api/categories/${target.id}`;
  try {
    await api.put(url, { name });
    editing.value = null;
    editName.value = '';
    editError.value = null;
    await load();
  } catch (err) {
    editError.value = err instanceof Error ? err.message : 'Failed to rename';
  }
}

function selectTree(id: string): void {
  selectedTreeId.value = id;
  selectedRootId.value = null;
}

function selectRoot(id: string): void {
  selectedRootId.value = id;
}

function describe(node: CategoryNode): string {
  return node.children.length > 0 ? `${node.name} (${node.children.length})` : node.name;
}

onMounted(load);
</script>

<template>
  <section class="tab">
    <h2>Categories</h2>
    <p v-if="loading" class="hint">Loading…</p>
    <p v-else-if="error" class="error">{{ error }}</p>

    <div v-else class="cols">
      <!-- Trees -->
      <div class="col">
        <header>
          <strong>Trees</strong>
        </header>
        <ul class="list">
          <li
            v-for="t in trees"
            :key="t.id"
            :class="{ active: selectedTreeId === t.id, editing: isEditing('tree', t.id) }"
            @click="!isEditing('tree', t.id) && selectTree(t.id)"
          >
            <template v-if="isEditing('tree', t.id)">
              <form class="rename" @submit.prevent="saveEdit" @click.stop>
                <input v-model="editName" :placeholder="t.name" required maxlength="80" autofocus />
                <button type="submit" class="ok" title="Save" aria-label="Save">✓</button>
                <button type="button" class="x" title="Cancel" aria-label="Cancel rename" @click.stop="cancelEdit()">×</button>
                <span v-if="editError" class="rename-error">{{ editError }}</span>
              </form>
            </template>
            <template v-else>
              <span>{{ t.name }}</span>
              <span class="row-actions">
                <button class="edit" title="Rename tree" aria-label="Rename tree" @click.stop="startEdit('tree', t.id, t.name)">✎</button>
                <button class="x" title="Delete tree" aria-label="Delete tree" @click.stop="deleteTree(t.id)">×</button>
              </span>
            </template>
          </li>
        </ul>
        <form class="add" @submit.prevent="createTree">
          <input v-model="newTreeName" placeholder="New tree…" />
          <button type="submit">+</button>
        </form>
      </div>

      <!-- Root categories -->
      <div class="col">
        <header>
          <strong>{{ selectedTree?.name ?? '—' }}</strong>
        </header>
        <ul v-if="selectedTree" class="list">
          <li
            v-for="c in rootCategories"
            :key="c.id"
            :class="{ active: selectedRootId === c.id, editing: isEditing('category', c.id) }"
            @click="!isEditing('category', c.id) && selectRoot(c.id)"
          >
            <template v-if="isEditing('category', c.id)">
              <form class="rename" @submit.prevent="saveEdit" @click.stop>
                <input v-model="editName" :placeholder="c.name" required maxlength="80" autofocus />
                <button type="submit" class="ok" title="Save" aria-label="Save">✓</button>
                <button type="button" class="x" title="Cancel" aria-label="Cancel rename" @click.stop="cancelEdit()">×</button>
                <span v-if="editError" class="rename-error">{{ editError }}</span>
              </form>
            </template>
            <template v-else>
              <span>{{ describe(c) }}</span>
              <span class="row-actions">
                <button class="edit" title="Rename category" aria-label="Rename category" @click.stop="startEdit('category', c.id, c.name)">✎</button>
                <button class="x" title="Delete category" aria-label="Delete category" @click.stop="deleteCategory(c.id)">×</button>
              </span>
            </template>
          </li>
        </ul>
        <form v-if="selectedTree" class="add" @submit.prevent="createRoot">
          <input v-model="newRootName" placeholder="Root category…" />
          <button type="submit">+</button>
        </form>
      </div>

      <!-- Sub categories -->
      <div class="col">
        <header>
          <strong>{{ selectedRoot?.name ?? '—' }}</strong>
        </header>
        <ul v-if="selectedRoot" class="list">
          <li
            v-for="c in childCategories"
            :key="c.id"
            :class="{ editing: isEditing('category', c.id) }"
          >
            <template v-if="isEditing('category', c.id)">
              <form class="rename" @submit.prevent="saveEdit" @click.stop>
                <input v-model="editName" :placeholder="c.name" required maxlength="80" autofocus />
                <button type="submit" class="ok" title="Save" aria-label="Save">✓</button>
                <button type="button" class="x" title="Cancel" aria-label="Cancel rename" @click.stop="cancelEdit()">×</button>
                <span v-if="editError" class="rename-error">{{ editError }}</span>
              </form>
            </template>
            <template v-else>
              <span>{{ c.name }}</span>
              <span class="row-actions">
                <button class="edit" title="Rename sub-category" aria-label="Rename sub-category" @click="startEdit('category', c.id, c.name)">✎</button>
                <button class="x" title="Delete sub-category" aria-label="Delete sub-category" @click="deleteCategory(c.id)">×</button>
              </span>
            </template>
          </li>
        </ul>
        <form v-if="selectedRoot" class="add" @submit.prevent="createChild">
          <input v-model="newChildName" placeholder="Sub-category…" />
          <button type="submit">+</button>
        </form>
      </div>
    </div>
  </section>
</template>

<style scoped>
.tab {
  display: grid;
  gap: 14px;
}
h2 {
  margin: 0;
  font-size: 16px;
}
.cols {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 12px;
  height: 360px;
}
/* Tree → category → sub-category columns stack on a phone; each keeps its
   own scrollable list instead of squeezing three panes into 390px. */
@media (max-width: 720px) {
  .cols { grid-template-columns: minmax(0, 1fr); height: auto; }
  .col .list { max-height: 200px; }
}
.col {
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-bg-elev);
  display: flex;
  flex-direction: column;
}
.col header {
  padding: 8px 10px;
  border-bottom: 1px solid var(--color-border);
  font-size: 11px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--color-fg-muted);
}
.list {
  list-style: none;
  margin: 0;
  padding: 6px;
  flex: 1;
  overflow: auto;
}
.list li {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 6px 8px;
  border-radius: 4px;
  cursor: pointer;
  font-size: 12px;
}
.list li:hover {
  background: var(--color-bg);
}
.list li.active {
  background: var(--color-accent);
  color: #fff;
}
.row-actions {
  display: inline-flex;
  gap: 2px;
  align-items: center;
}
.x,
.edit,
.ok {
  background: transparent;
  border: 0;
  color: inherit;
  font-size: 13px;
  cursor: pointer;
  opacity: 0.5;
  padding: 0 4px;
  line-height: 1;
}
.x:hover,
.edit:hover,
.ok:hover {
  opacity: 1;
}
.list li.editing {
  background: var(--color-bg);
  cursor: default;
}
.rename {
  display: flex;
  flex: 1;
  gap: 4px;
  align-items: center;
}
.rename input {
  flex: 1;
  padding: 4px 6px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: var(--color-bg);
  color: var(--color-fg);
  font-size: 12px;
  min-width: 0;
}
.rename-error {
  flex-basis: 100%;
  font-size: 10px;
  color: var(--color-danger);
  margin-top: 2px;
}
.add {
  display: flex;
  border-top: 1px solid var(--color-border);
}
.add input {
  flex: 1;
  padding: 7px 10px;
  border: 0;
  background: var(--color-bg);
  color: var(--color-fg);
  font-size: 12px;
  outline: none;
}
.add button {
  border: 0;
  border-left: 1px solid var(--color-border);
  background: var(--color-bg);
  color: var(--color-accent);
  padding: 0 12px;
  cursor: pointer;
  font-size: 16px;
}
.hint {
  color: var(--color-fg-muted);
  font-size: 12px;
  margin: 0;
}
.error {
  color: var(--color-danger);
  font-size: 12px;
  margin: 0;
}
</style>
