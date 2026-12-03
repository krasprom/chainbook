<script setup lang="ts">
import { ref, watch } from 'vue';
import { api, ApiHttpError } from '@/api/client';
import type { Transfer } from '@/types/api';

const props = defineProps<{
  open: boolean;
  transfer: Transfer | null;
}>();
const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'saved', note: string | null): void;
}>();

const note = ref('');
const submitting = ref(false);
const error = ref('');

watch(
  () => props.open,
  (open) => {
    if (open) {
      note.value = props.transfer?.note ?? '';
      error.value = '';
      submitting.value = false;
    }
  },
);

async function submit(): Promise<void> {
  if (!props.transfer) return;
  error.value = '';
  submitting.value = true;
  try {
    const trimmed = note.value.trim();
    await api.put<Transfer>(`/api/transfers/${props.transfer.id}`, {
      note: trimmed || null,
    });
    emit('saved', trimmed || null);
    emit('close');
  } catch (err) {
    error.value = err instanceof ApiHttpError ? err.message : 'Failed to save note';
  } finally {
    submitting.value = false;
  }
}

async function clear(): Promise<void> {
  if (!props.transfer) return;
  submitting.value = true;
  try {
    await api.put<Transfer>(`/api/transfers/${props.transfer.id}`, { note: null });
    emit('saved', null);
    emit('close');
  } catch (err) {
    error.value = err instanceof ApiHttpError ? err.message : 'Failed to clear note';
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div v-if="open" class="overlay" @click.self="emit('close')">
    <form class="card" @submit.prevent="submit">
      <h2>Note for this transfer</h2>
      <p class="lead">
        Stays attached to this row only — useful for bookkeeping (whose payment
        was this, what was the invoice, salary period…).
      </p>

      <label>
        <span class="lbl">Note</span>
        <textarea
          v-model="note"
          rows="4"
          maxlength="500"
          autofocus
          placeholder="e.g. October consulting invoice — Acme Corp"
        ></textarea>
        <span class="count">{{ note.length }}/500</span>
      </label>

      <p v-if="error" class="error">{{ error }}</p>

      <div class="actions">
        <button
          v-if="transfer?.note"
          type="button"
          class="ghost danger"
          :disabled="submitting"
          @click="clear"
        >
          Remove note
        </button>
        <span class="spacer"></span>
        <button type="button" class="ghost" @click="emit('close')">Cancel</button>
        <button type="submit" class="primary" :disabled="submitting">
          {{ submitting ? 'Saving…' : 'Save' }}
        </button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  background: rgba(31, 30, 27, 0.45);
  /* Flex (not grid place-items) so the card's intrinsic content can't
     stretch the track — child width respects max-width strictly. */
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 200;
  padding: 24px;
  -webkit-backdrop-filter: blur(2px);
  backdrop-filter: blur(2px);
}
.card {
  width: 100%;
  max-width: 560px;
  min-width: 0;
  box-sizing: border-box;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  padding: 22px 24px 20px;
  box-shadow: var(--shadow-pop);
  display: grid;
  /* minmax(0, 1fr) prevents grid items (textarea, action row) from
     expanding the track beyond the card's max width. */
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
  text-align: left;
}
h2 {
  margin: 0;
  font-size: 18px;
  font-weight: 500;
  letter-spacing: -0.01em;
}
.lead {
  margin: 0;
  min-width: 0;
  font-size: 12.5px;
  color: var(--color-fg-muted);
  overflow-wrap: anywhere;
}
label {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 5px;
  position: relative;
  min-width: 0;
}
.lbl {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-fg-faint);
  font-weight: 600;
}
textarea {
  font-family: inherit;
  font-size: 13px;
  padding: 9px 11px 22px;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-bg);
  color: var(--color-fg);
  resize: vertical;
  text-align: left;
  display: block;
}
textarea:focus {
  outline: none;
  border-color: var(--color-accent);
}
.count {
  position: absolute;
  bottom: 8px;
  right: 12px;
  font-size: 10.5px;
  color: var(--color-fg-faint);
  pointer-events: none;
  background: var(--color-bg);
  padding: 0 2px;
}
.error {
  margin: 0;
  color: var(--color-danger);
  font-size: 12px;
}
.actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
  width: 100%;
  flex-wrap: wrap;
}
.spacer { flex: 1; min-width: 8px; }
.actions button {
  padding: 8px 14px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  border: 1px solid transparent;
}
.primary {
  background: var(--color-button-bg);
  color: var(--color-button-fg);
  border-color: var(--color-button-bg);
}
.primary:hover:not(:disabled) {
  background: var(--color-button-bg-hover);
  border-color: var(--color-button-bg-hover);
}
.primary:disabled { opacity: 0.55; }
.ghost {
  background: var(--color-bg);
  color: var(--color-fg);
  border-color: var(--color-border);
}
.ghost.danger { color: var(--color-danger); border-color: var(--color-danger); }
.ghost:hover { border-color: var(--color-border-strong); }
</style>
