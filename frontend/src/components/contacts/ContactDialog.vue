<script setup lang="ts">
import { ref, watch } from 'vue';
import { api, ApiHttpError } from '@/api/client';
import { getErrorMessage } from '@/lib/errors';
import { useLabelCrypto } from '@/composables/useLabelCrypto';
import type { Contact } from '@/types/api';

const lc = useLabelCrypto();

const props = defineProps<{
  open: boolean;
  address: string;
  /** Pre-fill the label (e.g. when the address already has a known-address fallback). */
  initialLabel?: string | null;
}>();
const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'saved', contact: Contact): void;
}>();

const label = ref('');
const internal = ref(false);
const isSuspicious = ref(false);
const submitting = ref(false);
const error = ref('');

watch(
  () => props.open,
  (v) => {
    if (v) {
      label.value = props.initialLabel ?? '';
      internal.value = false;
      isSuspicious.value = false;
      error.value = '';
      submitting.value = false;
    }
  },
);

async function submit(): Promise<void> {
  error.value = '';
  submitting.value = true;
  try {
    // Encrypt the label before it leaves the client (no-op when off).
    const labelToSend = await lc.encryptForWrite(label.value.trim());
    const contact = await api.post<Contact>('/api/contacts', {
      address: props.address,
      label: labelToSend,
      internal: internal.value,
    });
    if (isSuspicious.value) {
      // Suspicious flag is only settable on update — do a follow-up PUT.
      await api.put<Contact>(`/api/contacts/${contact.id}`, { isSuspicious: true });
    }
    // Prime the new ciphertext so transfer rows show the decrypted name
    // immediately instead of "🔒 Encrypted" until the next contacts refetch.
    await lc.primeLabels([contact.label]);
    emit('saved', contact);
    emit('close');
  } catch (err) {
    if (err instanceof ApiHttpError && err.status === 409) {
      error.value = 'A contact with this address already exists. Open Address Book to edit it.';
    } else {
      error.value = getErrorMessage(err, 'Failed to save contact');
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div v-if="open" class="overlay" @click.self="emit('close')">
    <form class="card" @submit.prevent="submit">
      <h2>Save counterparty</h2>

      <label class="addr-row">
        <span class="lbl">Address</span>
        <span class="addr mono">{{ address }}</span>
      </label>

      <label>
        <span class="lbl">Label *</span>
        <input
          v-model="label"
          required
          maxlength="80"
          autofocus
          placeholder="e.g. Bob — OTC, Salary, Cold storage"
        />
      </label>

      <div class="checks">
        <label class="check">
          <input v-model="internal" type="checkbox" />
          <span>Internal</span>
        </label>
        <label class="check">
          <input v-model="isSuspicious" type="checkbox" />
          <span>Mark as suspicious</span>
        </label>
      </div>

      <p v-if="error" class="error">{{ error }}</p>

      <div class="actions">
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
  display: grid;
  place-items: center;
  z-index: 200;
  padding: 24px;
  -webkit-backdrop-filter: blur(2px);
  backdrop-filter: blur(2px);
}
.card {
  width: min(460px, 100%);
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  padding: 20px 22px 18px;
  box-shadow: var(--shadow-pop);
  display: grid;
  gap: 12px;
  /* Anchor every inline child to the start of the card so labels, inputs
     and pills stay left-aligned even when their parent layout makes the
     column wider than the content. */
  text-align: left;
  justify-items: stretch;
}
h2 {
  margin: 0 0 4px;
  font-size: 18px;
  font-weight: 500;
  letter-spacing: -0.01em;
}
.addr-row {
  display: grid;
  gap: 4px;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: 6px;
  padding: 8px 10px;
  text-align: left;
  justify-items: start;
}
.addr {
  font-size: 11px;
  color: var(--color-fg-muted);
  word-break: break-all;
  text-align: left;
}
label {
  display: grid;
  gap: 5px;
  justify-items: stretch;
  text-align: left;
}
.lbl {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-fg-faint);
  font-weight: 600;
  justify-self: start;
  text-align: left;
}
input,
textarea {
  font-size: 12.5px;
  padding: 7px 10px;
  resize: vertical;
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-bg);
  color: var(--color-fg);
  text-align: left;
}
input:focus,
textarea:focus {
  outline: none;
  border-color: var(--color-accent);
}

.checks {
  display: flex;
  gap: 14px;
  flex-wrap: wrap;
}
.check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--color-fg-muted);
}

.error {
  margin: 0;
  color: var(--color-danger);
  font-size: 12px;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}
.actions button {
  padding: 8px 14px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  border: 1px solid transparent;
}
.actions .primary {
  background: var(--color-button-bg);
  color: var(--color-button-fg);
  border-color: var(--color-button-bg);
}
.actions .primary:hover:not(:disabled) {
  background: var(--color-button-bg-hover);
  border-color: var(--color-button-bg-hover);
}
.actions .primary:disabled {
  opacity: 0.55;
}
.actions .ghost {
  background: var(--color-bg);
  color: var(--color-fg);
  border-color: var(--color-border);
}
.actions .ghost:hover {
  border-color: var(--color-border-strong);
}
</style>
