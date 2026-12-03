<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useContacts } from '@/composables/useContacts';
import { useCategoriesStore } from '@/stores/categories';
import { useLabelCrypto } from '@/composables/useLabelCrypto';
import WalletAddress from '@/components/common/WalletAddress.vue';
import TabBlock from '@/components/common/TabBlock.vue';
import { getErrorMessage } from '@/lib/errors';
import type { Contact } from '@/types/api';

const { contacts, loading, error, fetchAll, create, update, remove, addAddress, removeAddress } = useContacts();
const lc = useLabelCrypto();
const categoriesStore = useCategoriesStore();
const { leaves, byId: categoryById } = storeToRefs(categoriesStore);

/** Categories grouped by tree name for the optgroup-rendered <select>. */
const leavesByTree = computed(() => {
  const map = new Map<string, typeof leaves.value>();
  for (const l of leaves.value) {
    const arr = map.get(l.treeName) ?? [];
    arr.push(l);
    map.set(l.treeName, arr);
  }
  return [...map.entries()].map(([treeName, items]) => ({ treeName, items }));
});

function categoryPath(id: string | null | undefined): string | null {
  if (!id) return null;
  const leaf = categoryById.value.get(id);
  return leaf ? leaf.path : null;
}

const search = ref('');
const onlyMe = ref(false);
const onlySuspicious = ref(false);
const onlyBlocked = ref(false);

const form = ref({
  address: '',
  label: '',
  internal: false,
  isSuspicious: false,
  categoryId: '' as string,
});
const formError = ref('');

onMounted(() => {
  void fetchAll();
  void categoriesStore.fetch();
});

watch([search, onlyMe, onlySuspicious, onlyBlocked], () => {
  void fetchAll({
    search: search.value || undefined,
    internal: onlyMe.value || undefined,
    isSuspicious: onlySuspicious.value || undefined,
    isBlocked: onlyBlocked.value || undefined,
  });
});

async function add(): Promise<void> {
  formError.value = '';
  try {
    await create({
      address: form.value.address.trim(),
      label: form.value.label.trim(),
      internal: form.value.internal,
      isSuspicious: form.value.isSuspicious,
      categoryId: form.value.categoryId || null,
    });
    form.value = { address: '', label: '', internal: false, isSuspicious: false, categoryId: '' };
  } catch (err) {
    formError.value = getErrorMessage(err, 'Failed to add contact');
  }
}

async function toggle(
  id: string,
  key: 'internal' | 'isSuspicious' | 'isBlocked',
  value: boolean,
): Promise<void> {
  await update(id, { [key]: value });
}

async function confirmDelete(id: string, label: string): Promise<void> {
  if (!window.confirm(`Delete contact "${label}"?`)) return;
  await remove(id);
}

const editingId = ref<string | null>(null);
const editForm = ref({ label: '', categoryId: '' as string });
const editError = ref('');
const newAddrInput = ref('');
const newAddrError = ref('');

async function addExtraAddress(c: Contact): Promise<void> {
  const addr = newAddrInput.value.trim();
  newAddrError.value = '';
  if (!addr) return;
  if (addr.length < 32 || addr.length > 64) {
    newAddrError.value = 'Address must be 32–64 characters';
    return;
  }
  if (addr === c.address || c.additionalAddresses.includes(addr)) {
    newAddrError.value = 'Address is already on this contact';
    return;
  }
  try {
    await addAddress(c.id, addr);
    newAddrInput.value = '';
  } catch (err) {
    newAddrError.value = getErrorMessage(err, 'Failed to add address');
  }
}

async function removeExtraAddress(c: Contact, address: string): Promise<void> {
  try {
    await removeAddress(c.id, address);
  } catch (err) {
    editError.value = getErrorMessage(err, 'Failed to remove address');
  }
}

function startEdit(c: Contact): void {
  editingId.value = c.id;
  // Prefill the edit input with the decrypted plaintext; useContacts.update
  // re-encrypts on save. No-op when encryption is off.
  editForm.value = { label: lc.displayLabel(c.label, c.address), categoryId: c.categoryId ?? '' };
  editError.value = '';
  newAddrInput.value = '';
  newAddrError.value = '';
}
function cancelEdit(): void {
  editingId.value = null;
  editError.value = '';
  newAddrInput.value = '';
  newAddrError.value = '';
}
async function saveEdit(c: Contact): Promise<void> {
  const label = editForm.value.label.trim();
  if (!label) {
    editError.value = 'Label is required';
    return;
  }
  // Flush a pending address from the inline "+ add address" input — it
  // would otherwise be silently lost when the user clicks Save instead
  // of pressing Enter inside the chip input. Bail on validation/server
  // error so the user can fix it without losing the typed value.
  if (newAddrInput.value.trim()) {
    await addExtraAddress(c);
    if (newAddrError.value) return;
  }
  const payload: { label?: string; categoryId?: string | null } = {};
  // c.label may be ciphertext; compare the plaintext form to decide if the
  // label actually changed. useContacts.update encrypts before sending.
  if (label !== lc.displayLabel(c.label, c.address)) payload.label = label;
  const newCategoryId = editForm.value.categoryId || null;
  if (newCategoryId !== (c.categoryId ?? null)) payload.categoryId = newCategoryId;
  if (Object.keys(payload).length === 0) {
    editingId.value = null;
    editError.value = '';
    return;
  }
  try {
    await update(c.id, payload);
    editingId.value = null;
    editError.value = '';
  } catch (err) {
    editError.value = getErrorMessage(err, 'Failed to save contact');
  }
}
</script>

<template>
  <section class="tab">
    <header class="page-head">
      <h2>Address book</h2>
      <p class="hint">Personal labels for counterparty addresses. Labels appear in the Transfers list.</p>
    </header>

    <TabBlock title="New contact" description="Pin a label to a wallet address. Optional category auto-applies to every transfer to/from this contact.">
      <form class="add" @submit.prevent="add">
        <input v-model="form.address" placeholder="Address" required />
        <input v-model="form.label" placeholder="Label" required />
        <select v-model="form.categoryId" class="category-select" :title="form.categoryId ? (categoryPath(form.categoryId) ?? 'Category') : 'Default category (optional)'">
          <option value="">No category</option>
          <optgroup v-for="g in leavesByTree" :key="g.treeName" :label="g.treeName">
            <option v-for="l in g.items" :key="l.id" :value="l.id">{{ l.path }}</option>
          </optgroup>
        </select>
        <label class="check"><input v-model="form.internal" type="checkbox" /> Internal</label>
        <label class="check"><input v-model="form.isSuspicious" type="checkbox" /> suspicious</label>
        <button type="submit" class="primary">+ Add contact</button>
      </form>
      <p v-if="formError" class="error">{{ formError }}</p>
    </TabBlock>

    <TabBlock title="Browse" :description="`${contacts.length} ${contacts.length === 1 ? 'contact' : 'contacts'}.`">
      <div class="filters">
        <input v-model="search" placeholder="Search by label or address" />
        <label class="check"><input v-model="onlyMe" type="checkbox" /> only mine</label>
        <label class="check"><input v-model="onlySuspicious" type="checkbox" /> only suspicious</label>
        <label class="check"><input v-model="onlyBlocked" type="checkbox" /> only blocked</label>
      </div>

      <p v-if="loading" class="hint">Loading…</p>
      <p v-else-if="error" class="error">{{ error }}</p>
      <p v-else-if="contacts.length === 0" class="hint">No contacts match.</p>

      <ul v-else class="list">
      <li v-for="c in contacts" :key="c.id" :class="{ editing: editingId === c.id }">
        <template v-if="editingId === c.id">
          <form class="edit-form" @submit.prevent="saveEdit(c)">
            <div class="edit-row">
              <div class="edit-name">
                <span class="addr-list-lbl">Name</span>
                <input v-model="editForm.label" placeholder="Label" required maxlength="80" autofocus />
                <span class="addr-list-lbl" style="margin-top:6px;">Default category</span>
                <select v-model="editForm.categoryId" class="category-select">
                  <option value="">No category</option>
                  <optgroup v-for="g in leavesByTree" :key="g.treeName" :label="g.treeName">
                    <option v-for="l in g.items" :key="l.id" :value="l.id">{{ l.path }}</option>
                  </optgroup>
                </select>
              </div>
              <div class="addr-list">
                <span class="addr-list-lbl">Addresses</span>
                <div class="chips">
                  <span class="addr-chip primary" :title="c.address">
                    <WalletAddress :address="c.address" />
                    <span class="primary-tag">primary</span>
                  </span>
                  <span
                    v-for="a in c.additionalAddresses"
                    :key="a"
                    class="addr-chip"
                    :title="a"
                  >
                    <WalletAddress :address="a" />
                    <button
                      type="button"
                      class="chip-remove"
                      aria-label="Remove address"
                      @click="removeExtraAddress(c, a)"
                    >×</button>
                  </span>
                  <input
                    v-model="newAddrInput"
                    class="addr-add-input"
                    placeholder="+ add address"
                    @keydown.enter.prevent="addExtraAddress(c)"
                  />
                </div>
                <p v-if="newAddrError" class="error addr-error">{{ newAddrError }}</p>
              </div>
            </div>
            <div class="edit-actions">
              <button type="submit" class="primary">Save</button>
              <button type="button" class="ghost" @click="cancelEdit()">Cancel</button>
            </div>
            <p v-if="editError" class="error">{{ editError }}</p>
          </form>
        </template>
        <template v-else>
          <div>
            <strong>{{ lc.displayLabel(c.label, c.address) }}</strong>
            <span class="addr-row">
              <WalletAddress :address="c.address" />
              <span
                v-if="c.additionalAddresses.length > 0"
                class="more-badge"
                :title="c.additionalAddresses.join('\n')"
              >+{{ c.additionalAddresses.length }} more</span>
              <span
                v-if="c.categoryId && categoryPath(c.categoryId)"
                class="category-pill"
                :title="`Default category — auto-applied to every transfer to/from this contact: ${categoryPath(c.categoryId)}`"
              >▸ {{ categoryPath(c.categoryId) }}</span>
            </span>
          </div>
          <div class="actions">
            <button type="button" class="ghost" @click="startEdit(c)">Edit</button>
            <label class="check">
              <input
                :checked="c.internal"
                type="checkbox"
                @change="(e) => toggle(c.id, 'internal', (e.target as HTMLInputElement).checked)"
              /> Internal
            </label>
            <label class="check">
              <input
                :checked="c.isSuspicious"
                type="checkbox"
                @change="(e) => toggle(c.id, 'isSuspicious', (e.target as HTMLInputElement).checked)"
              /> suspicious
            </label>
            <label class="check">
              <input
                :checked="c.isBlocked"
                type="checkbox"
                @change="(e) => toggle(c.id, 'isBlocked', (e.target as HTMLInputElement).checked)"
              /> blocked
            </label>
            <button class="danger" @click="confirmDelete(c.id, lc.displayLabel(c.label, c.address))">Delete</button>
          </div>
        </template>
      </li>
    </ul>
    </TabBlock>
  </section>
</template>

<style scoped>
.tab {
  display: grid;
  gap: 18px;
}
.page-head h2 {
  margin: 0;
  font-size: 16px;
}
.page-head .hint {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--color-fg-muted);
}

.add {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.add input {
  padding: 7px 10px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-bg);
  color: var(--color-fg);
  font-size: 12px;
  flex: 1 1 140px;
}
.category-select {
  padding: 7px 10px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-bg);
  color: var(--color-fg);
  font-size: 12px;
  flex: 1 1 180px;
  min-width: 0;
}
.category-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  background: var(--color-accent-soft);
  color: var(--color-accent);
  font-size: 10.5px;
  font-weight: 500;
  letter-spacing: 0.01em;
  cursor: help;
  white-space: nowrap;
}
.add .primary {
  padding: 7px 12px;
  border: 1px solid var(--color-button-bg);
  background: var(--color-button-bg);
  color: var(--color-button-fg);
  border-radius: 5px;
  font-size: 12px;
}
.filters {
  display: flex;
  gap: 12px;
  align-items: center;
}
.filters input {
  padding: 6px 10px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-bg);
  color: var(--color-fg);
  font-size: 12px;
  flex: 1;
}
.list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: grid;
  gap: 6px;
}
.list li {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 12px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-bg-elev);
  gap: 12px;
}
.list li > div:first-child {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.list strong {
  font-size: 13px;
}
.actions {
  display: flex;
  gap: 8px;
  align-items: center;
}
.check {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--color-fg-muted);
}
.danger {
  background: transparent;
  color: var(--color-danger);
  border: 1px solid var(--color-danger);
  padding: 4px 8px;
  border-radius: 4px;
  font-size: 11px;
  cursor: pointer;
}
.actions .ghost,
.edit-actions .ghost,
.edit-actions .primary {
  padding: 4px 10px;
  border-radius: 4px;
  font-size: 11px;
  cursor: pointer;
  border: 1px solid var(--color-border);
  background: var(--color-bg);
  color: var(--color-fg);
}
.edit-actions .primary {
  border-color: var(--color-button-bg);
  background: var(--color-button-bg);
  color: var(--color-button-fg);
}
.list li.editing {
  flex-direction: column;
  align-items: stretch;
}
.edit-form {
  display: grid;
  gap: 8px;
  width: 100%;
}
/* Name on the left (compact, fixed-ish width), addresses fill the rest. */
.edit-row {
  display: grid;
  grid-template-columns: minmax(180px, 280px) 1fr;
  gap: 16px;
  align-items: start;
}
@media (max-width: 720px) {
  .edit-row { grid-template-columns: 1fr; }
}
.edit-name {
  display: grid;
  gap: 4px;
}
.edit-name input {
  padding: 6px 10px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-bg);
  color: var(--color-fg);
  font-size: 12px;
}
.addr-readonly {
  font-size: 11px;
  color: var(--color-fg-faint);
  word-break: break-all;
}

/* Multiple-addresses-per-contact UI. View mode: primary address +
 * small "+N more" pill. Edit mode: a flat chip-row that mixes the
 * primary chip, removable extras, and an inline "+ add address" input
 * — no nested card / dashed frame, all on the same baseline. */
.addr-row {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.more-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--color-surface-2);
  border: 1px solid var(--color-border);
  font-size: 10px;
  font-weight: 500;
  color: var(--color-fg-muted);
  white-space: pre;
  cursor: help;
}
.addr-list { display: grid; gap: 4px; }
.addr-list-lbl {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-fg-faint);
  font-weight: 600;
}
.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.addr-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: var(--control-h);
  padding: 0 12px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: transparent;
  font-size: 12px;
}
.addr-chip.primary {
  background: var(--color-accent-soft);
  border-color: transparent;
}
.primary-tag {
  font-size: 9px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-button-bg);
  font-weight: 600;
}
.chip-remove {
  border: 0;
  background: transparent;
  color: var(--color-fg-faint);
  font-size: 14px;
  line-height: 1;
  padding: 0;
  margin-left: 2px;
  cursor: pointer;
}
.chip-remove:hover { color: var(--color-danger); }
.addr-add-input {
  flex: 0 1 220px;
  min-width: 0;
  height: var(--control-h);
  padding: 0 12px;
  border: 1px dashed var(--color-border);
  border-radius: 999px;
  background: transparent;
  color: var(--color-fg);
  font-size: 12px;
  outline: none;
}
.addr-add-input::placeholder { color: var(--color-fg-faint); }
.addr-add-input:focus {
  border-style: solid;
  border-color: var(--color-accent);
}
.addr-error { margin-top: 2px; }
.edit-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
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

@media (max-width: 720px) {
  /* Contact rows: info on top, action cluster wraps underneath instead of
     forcing a 460px-wide row. */
  .list li { flex-wrap: wrap; }
  .actions { flex-wrap: wrap; row-gap: 6px; }
  .filters { flex-wrap: wrap; }
  .filters input[type="text"],
  .filters input:not([type]) { flex: 1 1 100%; }
  /* The three "only …" checkboxes: compact, one row. */
  .filters .check { white-space: nowrap; font-size: 11px; }
  .filters .check input[type="checkbox"] {
    width: 14px;
    height: 14px;
    margin: 0;
    flex: 0 0 auto;
  }
}
</style>
