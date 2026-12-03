<script setup lang="ts">
import { ref } from 'vue';
import { useTransfersStore } from '@/stores/transfers';
import { getErrorMessage } from '@/lib/errors';
import { useLabelCrypto } from '@/composables/useLabelCrypto';
import type { Wallet } from '@/types/api';

const props = defineProps<{ wallets: Wallet[]; open: boolean }>();

const lc = useLabelCrypto();
const emit = defineEmits<{ (e: 'close'): void }>();

const walletId = ref('');
const direction = ref<'in' | 'out'>('in');
const amount = ref('');
const amountRaw = ref('');
const decimals = ref('0');
const mint = ref('');
const symbol = ref('');
const type = ref('TRANSFER');
const fromAddress = ref('');
const toAddress = ref('');
const blockTime = ref('');
const priceUsd = ref('');
const error = ref('');
const submitting = ref(false);

const store = useTransfersStore();

async function submit(): Promise<void> {
  error.value = '';
  submitting.value = true;
  try {
    await store.addManual({
      walletId: walletId.value || props.wallets[0]?.id,
      direction: direction.value,
      amount: amount.value,
      amountRaw: amountRaw.value || amount.value,
      mint: mint.value,
      symbol: symbol.value || undefined,
      decimals: parseInt(decimals.value),
      type: type.value || 'TRANSFER',
      fromAddress: fromAddress.value,
      toAddress: toAddress.value,
      blockTime: blockTime.value || new Date().toISOString(),
      priceUsd: priceUsd.value || undefined,
    });
    emit('close');
  } catch (err) {
    error.value = getErrorMessage(err, 'Failed to create transfer');
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div v-if="open" class="overlay" @click.self="emit('close')">
    <form class="card" @submit.prevent="submit">
      <h2>Add manual transfer</h2>
      <div class="grid">
        <label>
          Wallet
          <select v-model="walletId" required>
            <option value="">— select —</option>
            <option v-for="w in wallets" :key="w.id" :value="w.id">
              {{ w.label ? lc.displayLabel(w.label, w.address) : `${w.address.slice(0, 6)}…` }}
            </option>
          </select>
        </label>
        <label>
          Direction
          <select v-model="direction">
            <option value="in">In</option>
            <option value="out">Out</option>
          </select>
        </label>
        <label>
          Amount
          <input v-model="amount" required />
        </label>
        <label>
          Decimals
          <input v-model="decimals" type="number" min="0" max="18" />
        </label>
        <label>
          Symbol
          <input v-model="symbol" placeholder="USDC" />
        </label>
        <label>
          Mint
          <input v-model="mint" required />
        </label>
        <label>
          From
          <input v-model="fromAddress" required />
        </label>
        <label>
          To
          <input v-model="toAddress" required />
        </label>
        <label>
          Type
          <input v-model="type" placeholder="TRANSFER" />
        </label>
        <label>
          Date/time
          <input v-model="blockTime" type="datetime-local" />
        </label>
        <label>
          Price USD (optional)
          <input v-model="priceUsd" type="number" step="0.0001" />
        </label>
        <label>
          Amount raw (optional)
          <input v-model="amountRaw" placeholder="defaults to amount" />
        </label>
      </div>
      <p v-if="error" class="error">{{ error }}</p>
      <div class="actions">
        <button type="button" class="ghost" @click="emit('close')">Cancel</button>
        <button type="submit" :disabled="submitting">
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
  background: rgba(10, 13, 18, 0.5);
  display: grid;
  place-items: center;
  z-index: 100;
  padding: 24px;
  overflow-y: auto;
}
.card {
  width: min(680px, 100%);
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  padding: 20px 24px;
}
h2 {
  margin: 0 0 16px;
  font-size: 16px;
}
.grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 14px;
}
.grid input,
.grid select {
  width: 100%;
  min-width: 0;
}
@media (max-width: 480px) {
  .grid { grid-template-columns: minmax(0, 1fr); }
}
label {
  display: grid;
  gap: 4px;
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-fg-muted);
}
input,
select {
  padding: 6px 8px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-bg-elev);
  color: var(--color-fg);
  font-size: 12px;
}
/* Reserve room for the global chevron background, otherwise the option
   text crashes into it. */
select { padding-right: 26px; background-position: right 8px center; }
.error {
  color: var(--color-danger);
  font-size: 13px;
}
.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}
.actions button {
  padding: 7px 14px;
  border-radius: 6px;
  border: 1px solid var(--color-accent);
  background: var(--color-accent);
  color: #fff;
  font-size: 12px;
}
.actions .ghost {
  background: var(--color-bg);
  color: var(--color-fg);
  border-color: var(--color-border);
}
</style>
