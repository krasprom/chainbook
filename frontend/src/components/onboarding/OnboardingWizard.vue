<script setup lang="ts">
import { defineAsyncComponent, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useWallets } from '@/composables/useWallets';
import { useAuthStore } from '@/stores/auth';
import ColorPickerButton from '@/components/common/ColorPickerButton.vue';
import { getErrorMessage, getWalletImportErrorMessage } from '@/lib/errors';
import { ApiHttpError } from '@/api/client';

const ValidatorConfirmDialog = defineAsyncComponent(() => import('@/modules/validators/ValidatorConfirmDialog.vue'));

const emit = defineEmits<{ (e: 'skipped'): void }>();

const { create, createValidator } = useWallets();
const router = useRouter();
const auth = useAuthStore();

// If the user signed in with a Solana wallet, the synthetic email is
// shaped like `<address>@wallet.chainbook.local` (see auth-providers
// SIWS flow). Lift the address out so we don't ask them to paste what
// we already know — and seed a sensible default label.
function walletAddressFromAuth(): string | null {
  const email = auth.user?.email ?? '';
  if (!email.endsWith('@wallet.chainbook.local')) return null;
  const local = email.split('@')[0];
  return local ? local : null;
}

const seededAddress = walletAddressFromAuth();

const address = ref(seededAddress ?? '');
const label = ref(seededAddress ? 'Main wallet' : '');
const color = ref('slate');
const error = ref('');
const submitting = ref(false);
const pendingValidator = ref<{ vote: string; identity: string } | null>(null);

async function submit(): Promise<void> {
  error.value = '';
  submitting.value = true;
  try {
    // The shared useWallets singleton pushes the new wallet into its ref
    // synchronously after the POST resolves, so AppLayout's onboarding
    // gate flips off before we navigate — no remount, no empty re-prompt.
    await create(address.value.trim(), label.value.trim(), color.value);
    await router.push('/transfers');
  } catch (err) {
    if (err instanceof ApiHttpError && err.status === 422 && err.body?.error === 'wallet_is_validator') {
      pendingValidator.value = (err.body as unknown as { validator: { vote: string; identity: string } }).validator;
      return;
    }
    error.value =
      getWalletImportErrorMessage(err) ??
      getErrorMessage(err, 'Could not add the wallet, please retry');
  } finally {
    submitting.value = false;
  }
}

async function confirmValidator(): Promise<void> {
  submitting.value = true;
  try {
    await createValidator(address.value.trim(), label.value.trim(), color.value);
    pendingValidator.value = null;
    await router.push('/transfers');
  } catch (err) {
    pendingValidator.value = null;
    error.value = getWalletImportErrorMessage(err) ?? getErrorMessage(err, 'Could not add the validator, please retry');
  } finally {
    submitting.value = false;
  }
}

function skip(): void {
  emit('skipped');
}
</script>

<template>
  <div class="overlay" role="dialog" aria-modal="true" aria-labelledby="onb-title">
    <section class="card">
      <header class="head">
        <span class="badge">Step 1 of 1</span>
        <h2 id="onb-title">Welcome to Chainbook</h2>
        <p>
          To unlock the ledger we need at least one wallet to track. Drop a Solana
          address below — Chainbook will pull its history, classify the transfers,
          and keep everything in sync.
        </p>
      </header>

      <form class="form" @submit.prevent="submit">
        <label class="field">
          <span class="lbl">Wallet address</span>
          <input
            v-model="address"
            required
            autofocus
            placeholder="e.g. HRvUxVzm…ddQyH5fy"
          />
        </label>

        <div class="row">
          <label class="field grow">
            <span class="lbl">Label</span>
            <input v-model="label" required maxlength="40" placeholder="Personal, Cold, OTC…" />
          </label>
          <label class="field">
            <span class="lbl">Colour</span>
            <ColorPickerButton v-model="color" />
          </label>
        </div>

        <p v-if="error" class="error">{{ error }}</p>
        <ValidatorConfirmDialog
          v-if="pendingValidator"
          :vote="pendingValidator.vote"
          :identity="pendingValidator.identity"
          :busy="submitting"
          @confirm="confirmValidator"
          @cancel="pendingValidator = null"
        />

        <div class="actions">
          <button type="button" class="ghost" @click="skip">I'll do it later</button>
          <button type="submit" class="primary" :disabled="submitting">
            {{ submitting ? 'Adding…' : 'Show me my transfers →' }}
          </button>
        </div>
      </form>

      <footer class="foot">
        <p>You can add more wallets, contacts and rules anytime from the Configuration tab.</p>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 250;
  display: grid;
  place-items: center;
  background: rgba(31, 30, 27, 0.55);
  -webkit-backdrop-filter: blur(3px);
  backdrop-filter: blur(3px);
  padding: 24px;
}
.card {
  width: min(560px, 100%);
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 14px;
  box-shadow: var(--shadow-pop);
  padding: 28px 30px 24px;
  display: grid;
  gap: 18px;
}
.head {
  display: grid;
  gap: 6px;
}
.badge {
  display: inline-block;
  width: max-content;
  font-size: 10px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  padding: 3px 8px;
  border-radius: 999px;
  color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent) 14%, var(--color-bg-elev));
}
h2 {
  margin: 0;
  font-size: 22px;
  font-weight: 500;
  letter-spacing: -0.01em;
}
.head p {
  margin: 0;
  font-size: 13px;
  line-height: 1.55;
  color: var(--color-fg-muted);
}
.form {
  display: grid;
  gap: 12px;
}
.field {
  display: grid;
  gap: 5px;
}
.field.grow { flex: 1 1 auto; }
.row {
  display: flex;
  gap: 10px;
  align-items: flex-end;
}
.lbl {
  font-size: 10px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--color-fg-faint);
  font-weight: 600;
}
input {
  font-size: 13px;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-bg);
  color: var(--color-fg);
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
  padding: 9px 16px;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 500;
  border: 1px solid transparent;
  cursor: pointer;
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
.primary:disabled { opacity: 0.6; cursor: progress; }
.ghost {
  background: transparent;
  color: var(--color-fg-faint);
  border-color: transparent;
  text-decoration: underline;
  text-underline-offset: 3px;
  padding: 9px 10px;
}
.ghost:hover {
  color: var(--color-fg-muted);
}
.foot p {
  margin: 0;
  font-size: 11.5px;
  color: var(--color-fg-faint);
}
</style>
