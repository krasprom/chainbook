<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api } from '@/api/client';
import { useAuthStore } from '@/stores/auth';
import TabBlock from '@/components/common/TabBlock.vue';
import { getErrorMessage } from '@/lib/errors';
import type { UserPublic } from '@/types/api';

interface IdentitiesResponse {
  identities: Array<{ provider: string; subject: string }>;
  hasPassword: boolean;
}

const auth = useAuthStore();

// Profile form mirrors the current user; the store is the source of truth
// (gets updated after save).
const name = ref('');
const email = ref('');
const profileSaving = ref(false);
const profileError = ref('');
const profileToast = ref('');

// Password section state — separate flow with its own busy/error.
const currentPassword = ref('');
const newPassword = ref('');
const confirmPassword = ref('');
const passwordSaving = ref(false);
const passwordError = ref('');
const passwordToast = ref('');

const identities = ref<IdentitiesResponse | null>(null);
const loadingIdentities = ref(true);

const hasPassword = computed(() => identities.value?.hasPassword ?? false);
const linkedProviders = computed(() =>
  // Dedup: a user can sit on multiple identity rows for the same provider
  // (e.g. an email-provider row plus a Google row using the same email);
  // we only want to show "email", "google", "wallet" once each.
  Array.from(new Set((identities.value?.identities ?? []).map((i) => i.provider))),
);

// Placeholder email used for wallet-only signups
// (`<address>@wallet.chainbook.local`). Surfaced in copy so the user
// understands why the field still looks synthetic.
const isPlaceholderEmail = computed(() =>
  Boolean(email.value && email.value.endsWith('@wallet.chainbook.local')),
);

function syncForm(user: UserPublic | null): void {
  name.value = user?.name ?? '';
  email.value = user?.email ?? '';
}

async function reloadIdentities(): Promise<void> {
  loadingIdentities.value = true;
  try {
    identities.value = await api.get<IdentitiesResponse>('/api/auth/identities');
  } catch {
    identities.value = { identities: [], hasPassword: false };
  } finally {
    loadingIdentities.value = false;
  }
}

onMounted(async () => {
  syncForm(auth.user);
  await reloadIdentities();
});

async function saveProfile(): Promise<void> {
  profileError.value = '';
  profileToast.value = '';
  const trimmedName = name.value.trim();
  const trimmedEmail = email.value.trim();
  if (!trimmedName) {
    profileError.value = 'Name is required';
    return;
  }
  if (!trimmedEmail) {
    profileError.value = 'Email is required';
    return;
  }
  // Only send fields that actually changed — the backend treats omission
  // as "leave alone" and we don't want to bump updatedAt for nothing.
  const payload: { name?: string; email?: string } = {};
  if (trimmedName !== (auth.user?.name ?? '')) payload.name = trimmedName;
  if (trimmedEmail !== (auth.user?.email ?? '')) payload.email = trimmedEmail;
  if (Object.keys(payload).length === 0) {
    profileToast.value = 'Nothing to save.';
    return;
  }

  profileSaving.value = true;
  try {
    const res = await api.put<{ user: UserPublic; token?: string }>('/api/auth/profile', payload);
    auth.setUser(res.user);
    // An email change reissues the token (old sessions revoked) — adopt it.
    if (res.token) auth.applyToken(res.token);
    syncForm(res.user);
    profileToast.value = 'Saved.';
  } catch (err) {
    profileError.value = getErrorMessage(err, 'Failed to save profile');
  } finally {
    profileSaving.value = false;
  }
}

async function savePassword(): Promise<void> {
  passwordError.value = '';
  passwordToast.value = '';
  if (newPassword.value.length < 6) {
    passwordError.value = 'Password must be at least 6 characters';
    return;
  }
  if (newPassword.value !== confirmPassword.value) {
    passwordError.value = 'New password and confirmation do not match';
    return;
  }
  // First-time set on a wallet/OAuth account doesn't need a current
  // password — the backend recognises this from the missing field.
  if (hasPassword.value && !currentPassword.value) {
    passwordError.value = 'Current password is required';
    return;
  }

  const payload: { currentPassword?: string; newPassword: string } = {
    newPassword: newPassword.value,
  };
  if (hasPassword.value) payload.currentPassword = currentPassword.value;

  passwordSaving.value = true;
  try {
    const res = await api.post<{ ok: boolean; token?: string }>('/api/auth/password', payload);
    // The password change revokes old tokens; adopt the reissued one so the
    // current session survives.
    if (res.token) auth.applyToken(res.token);
    currentPassword.value = '';
    newPassword.value = '';
    confirmPassword.value = '';
    passwordToast.value = hasPassword.value
      ? 'Password updated.'
      : 'Password set. You can now sign in with email + password.';
    await reloadIdentities();
  } catch (err) {
    passwordError.value = getErrorMessage(err, 'Failed to update password');
  } finally {
    passwordSaving.value = false;
  }
}

function providerLabel(p: string): string {
  switch (p) {
    case 'email':
      return 'Email + password';
    case 'google':
      return 'Google';
    case 'github':
      return 'GitHub';
    case 'wallet':
      return 'Solana wallet';
    case 'apple':
      return 'Apple';
    default:
      return p;
  }
}
</script>

<template>
  <section class="tab">
    <header class="page-head">
      <h2>Profile</h2>
      <p class="hint">Your display name, email and how you sign in.</p>
    </header>

    <TabBlock title="Account" description="Email is also your login identifier.">
      <form class="form" @submit.prevent="saveProfile">
        <label class="row">
          <span class="lbl">Name</span>
          <input v-model="name" maxlength="80" required />
        </label>
        <label class="row">
          <span class="lbl">Email</span>
          <input v-model="email" type="email" required />
        </label>
        <p v-if="isPlaceholderEmail" class="hint placeholder-hint">
          Your account was created with a Solana wallet — the email above is
          a placeholder. Change it to a real address to use as a recovery
          channel and sign in with email + password.
        </p>
        <p v-if="profileError" class="error">{{ profileError }}</p>
        <p v-if="profileToast" class="toast">{{ profileToast }}</p>
        <div class="actions">
          <button type="submit" class="primary" :disabled="profileSaving">
            {{ profileSaving ? 'Saving…' : 'Save changes' }}
          </button>
        </div>
      </form>
    </TabBlock>

    <TabBlock
      :title="hasPassword ? 'Change password' : 'Set a password'"
      :description="
        hasPassword
          ? 'You\'ll need your current password to confirm.'
          : 'Add a password so you can sign in with email even if your wallet or social account is unavailable.'
      "
    >
      <form class="form" @submit.prevent="savePassword">
        <label v-if="hasPassword" class="row">
          <span class="lbl">Current password</span>
          <input v-model="currentPassword" type="password" autocomplete="current-password" required />
        </label>
        <label class="row">
          <span class="lbl">New password <span class="aside">min 6 chars</span></span>
          <input v-model="newPassword" type="password" autocomplete="new-password" minlength="6" required />
        </label>
        <label class="row">
          <span class="lbl">Confirm new password</span>
          <input v-model="confirmPassword" type="password" autocomplete="new-password" minlength="6" required />
        </label>
        <p v-if="passwordError" class="error">{{ passwordError }}</p>
        <p v-if="passwordToast" class="toast">{{ passwordToast }}</p>
        <div class="actions">
          <button type="submit" class="primary" :disabled="passwordSaving">
            {{ passwordSaving ? 'Saving…' : hasPassword ? 'Update password' : 'Set password' }}
          </button>
        </div>
      </form>
    </TabBlock>

    <TabBlock
      title="Sign-in methods"
      description="Providers linked to this account. Multiple identities can co-exist."
    >
      <p v-if="loadingIdentities" class="hint">Loading…</p>
      <ul v-else-if="linkedProviders.length > 0" class="providers">
        <li v-for="p in linkedProviders" :key="p">
          <span class="provider-dot" :class="`provider-${p}`"></span>
          {{ providerLabel(p) }}
        </li>
      </ul>
      <p v-else class="hint">No identities linked yet.</p>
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
.form {
  display: grid;
  gap: 12px;
  max-width: 460px;
}
.row {
  display: grid;
  gap: 5px;
}
.lbl {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--color-fg-faint);
  font-weight: 600;
}
.lbl .aside {
  margin-left: 4px;
  text-transform: none;
  letter-spacing: 0;
  color: var(--color-fg-faint);
  font-weight: 500;
}
input {
  padding: 7px 10px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-bg);
  color: var(--color-fg);
  font-size: 12.5px;
}
input:focus {
  outline: none;
  border-color: var(--color-accent);
}
.actions {
  display: flex;
  justify-content: flex-start;
  gap: 8px;
}
.primary {
  padding: 8px 14px;
  border: 0;
  border-radius: 6px;
  background: var(--color-button-bg);
  color: var(--color-button-fg);
  font-weight: 600;
  font-size: 12.5px;
  cursor: pointer;
}
.primary:hover:not(:disabled) {
  background: var(--color-button-bg-hover);
}
.primary:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.error {
  margin: 0;
  color: var(--color-danger);
  font-size: 12px;
}
.toast {
  margin: 0;
  color: var(--color-success);
  font-size: 12px;
}
.hint {
  margin: 0;
  color: var(--color-fg-muted);
  font-size: 12px;
}
.placeholder-hint {
  padding: 8px 12px;
  background: color-mix(in srgb, var(--color-warning) 8%, var(--color-bg-elev));
  border: 1px solid color-mix(in srgb, var(--color-warning) 30%, var(--color-border));
  border-radius: 6px;
  color: var(--color-fg-muted);
  line-height: 1.45;
}

.providers {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 6px;
}
.providers li {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--color-fg);
}
.provider-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--color-fg-faint);
}
.provider-email   { background: #7e57c2; }
.provider-google  { background: #ea4335; }
.provider-github  { background: #24292f; }
.provider-wallet  { background: #14f195; }
.provider-apple   { background: #000000; }
.provider-dot.provider-email   { background: #7e57c2; }
.provider-dot.provider-google  { background: #ea4335; }
.provider-dot.provider-github  { background: #24292f; }
.provider-dot.provider-wallet  { background: #14f195; }
.provider-dot.provider-apple   { background: #000000; }
</style>
