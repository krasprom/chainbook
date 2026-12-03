<script setup lang="ts">
import { ref } from 'vue';
import { useLabelCrypto } from '@/composables/useLabelCrypto';

const lc = useLabelCrypto();
const open = ref(false);
const mode = ref<'pass' | 'recovery'>('pass');
const secret = ref('');
const error = ref('');
const busy = ref(false);

async function submit(): Promise<void> {
  if (busy.value || !secret.value) return;
  busy.value = true;
  error.value = '';
  const ok = await lc.unlock(secret.value, mode.value);
  busy.value = false;
  if (ok) {
    open.value = false;
    secret.value = '';
  } else {
    error.value = mode.value === 'pass' ? 'Wrong passphrase' : 'Wrong recovery code';
  }
}

function close(): void {
  open.value = false;
  secret.value = '';
  error.value = '';
}

function toggleMode(): void {
  mode.value = mode.value === 'pass' ? 'recovery' : 'pass';
  error.value = '';
}
</script>

<template>
  <div v-if="lc.state.value === 'locked'" class="lock-banner">
    <span class="lb-text">🔒 Labels are encrypted — unlock to see names</span>
    <button class="lb-btn" type="button" @click="open = true">Unlock</button>
  </div>

  <div v-if="open" class="overlay" @click.self="close">
    <form class="card" @submit.prevent="submit">
      <h2>Unlock encrypted labels</h2>

      <label>
        <span class="lbl">{{ mode === 'pass' ? 'Label passphrase' : 'Recovery code' }}</span>
        <input
          v-model="secret"
          type="password"
          autofocus
          :placeholder="mode === 'pass' ? 'Label passphrase' : 'Recovery code'"
          @keyup.enter="submit"
        />
      </label>

      <p v-if="error" class="error">{{ error }}</p>

      <div class="actions">
        <button type="button" class="lb-link" @click="toggleMode">
          {{ mode === 'pass' ? 'Use recovery code instead' : 'Use passphrase instead' }}
        </button>
        <button type="submit" class="primary" :disabled="busy || !secret">
          {{ busy ? 'Unlocking…' : 'Unlock' }}
        </button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.lock-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 16px;
  margin-bottom: 16px;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  font-size: 13px;
  color: var(--color-fg);
}
.lb-text {
  text-align: left;
}
.lb-btn {
  height: var(--control-h);
  padding: 0 14px;
  border: 1px solid var(--color-button-bg);
  border-radius: 8px;
  background: var(--color-button-bg);
  color: var(--color-button-fg);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  flex-shrink: 0;
}
.lb-btn:hover {
  background: var(--color-button-bg-hover);
  border-color: var(--color-button-bg-hover);
}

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
  width: min(380px, 100%);
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  padding: 20px 22px 18px;
  box-shadow: var(--shadow-pop);
  display: grid;
  gap: 12px;
  text-align: left;
  justify-items: stretch;
}
h2 {
  margin: 0 0 4px;
  font-size: 18px;
  font-weight: 500;
  letter-spacing: -0.01em;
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
}
input {
  font-size: 12.5px;
  padding: 7px 10px;
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-bg);
  color: var(--color-fg);
  text-align: left;
}
input:focus {
  outline: none;
  border-color: var(--color-accent);
}
.error {
  margin: 0;
  color: var(--color-danger);
  font-size: 12px;
}
.actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 4px;
}
.lb-link {
  background: none;
  border: none;
  color: var(--color-accent);
  font-size: 12px;
  cursor: pointer;
  padding: 0;
}
.lb-link:hover {
  color: var(--color-accent-hover);
}
.primary {
  padding: 8px 14px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  border: 1px solid var(--color-button-bg);
  background: var(--color-button-bg);
  color: var(--color-button-fg);
}
.primary:hover:not(:disabled) {
  background: var(--color-button-bg-hover);
  border-color: var(--color-button-bg-hover);
}
.primary:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
</style>
