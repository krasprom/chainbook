/**
 * Lazily-loaded categories store. Fetched once per session from
 * /api/category-trees and exposed in two shapes:
 *   - `trees` — original nested structure (for the configuration tab).
 *   - `leaves` — flattened list of leaf categories (no children) tagged
 *     with their tree name and dotted path. This is the shape the
 *     row-level CategoryAssign popover wants — only leaves are
 *     assignable.
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { api } from '@/api/client';
import type { CategoryNode, CategoryTree } from '@/types/api';

export interface CategoryLeaf {
  id: string;
  name: string;
  /** "Tree / Parent / Leaf" — for popover sectioning + tooltip. */
  path: string;
  treeId: string;
  treeName: string;
}

export const useCategoriesStore = defineStore('categories', () => {
  const trees = ref<CategoryTree[]>([]);
  const loaded = ref(false);
  const loading = ref(false);

  const leaves = computed<CategoryLeaf[]>(() => {
    const out: CategoryLeaf[] = [];
    for (const tree of trees.value) {
      walk(tree.categories, [], tree.id, tree.name, out);
    }
    return out;
  });

  /** Quick lookup map keyed by category id. */
  const byId = computed<Map<string, CategoryLeaf>>(() => {
    const m = new Map<string, CategoryLeaf>();
    for (const l of leaves.value) m.set(l.id, l);
    return m;
  });

  async function fetch(force = false): Promise<void> {
    if (loaded.value && !force) return;
    if (loading.value) return;
    loading.value = true;
    try {
      trees.value = await api.get<CategoryTree[]>('/api/category-trees');
      loaded.value = true;
    } finally {
      loading.value = false;
    }
  }

  /**
   * Drop cached state — called on auth changes so the next opener of
   * the popover refetches from the server for the new user. Categories
   * live in Postgres tied to user_id, so persistence is guaranteed
   * server-side; the only failure mode was the in-memory cache going
   * stale across login/logout.
   */
  function reset(): void {
    trees.value = [];
    loaded.value = false;
    loading.value = false;
  }

  return { trees, leaves, byId, loaded, loading, fetch, reset };
});

function walk(
  nodes: CategoryNode[],
  trail: string[],
  treeId: string,
  treeName: string,
  out: CategoryLeaf[],
): void {
  for (const n of nodes) {
    const path = [treeName, ...trail, n.name].join(' / ');
    if (n.children.length === 0) {
      out.push({ id: n.id, name: n.name, path, treeId, treeName });
    } else {
      walk(n.children, [...trail, n.name], treeId, treeName, out);
    }
  }
}
