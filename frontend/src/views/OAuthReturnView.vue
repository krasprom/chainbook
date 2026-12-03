<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { linkAccount } from '@/api/auth-providers';
import { ApiHttpError } from '@/api/client';
import type { AuthResponse } from '@/types/api';

const router = useRouter();
const auth = useAuthStore();
const error = ref('');

// AUTH-002 link mode: the OAuth email already belongs to a password account.
const linkToken = ref('');
const linkEmail = ref('');
const password = ref('');
const busy = ref(false);
const next = ref('/transfers');

onMounted(() => {
  // Backend redirects with data in the URL fragment so it never appears in
  // access logs or referer headers.
  const hash = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
  const params = new URLSearchParams(hash);
  next.value = params.get('next') ?? '/transfers';

  const token = params.get('token');
  const userRaw = params.get('user');
  const lt = params.get('linkToken');

  if (lt) {
    // Link flow: show the confirm-password / make-separate choice.
    linkToken.value = lt;
    linkEmail.value = params.get('email') ?? '';
    history.replaceState(null, '', '/');
    return;
  }
  if (!token || !userRaw) {
    error.value = 'Sign-in did not return a session';
    return;
  }
  try {
    const session: AuthResponse = { token, user: JSON.parse(userRaw) };
    auth.adoptSession(session);
    history.replaceState(null, '', '/');
    void router.replace(next.value);
  } catch {
    error.value = 'Could not parse the sign-in response';
  }
});

async function finish(session: AuthResponse): Promise<void> {
  auth.adoptSession(session);
  await router.replace(next.value);
}

async function confirmLink(): Promise<void> {
  if (busy.value) return;
  error.value = '';
  busy.value = true;
  try {
    await finish(await linkAccount(linkToken.value, { password: password.value }));
  } catch (err) {
    error.value = err instanceof ApiHttpError ? err.message : 'Could not link the account';
  } finally {
    busy.value = false;
  }
}

async function useSeparate(): Promise<void> {
  if (busy.value) return;
  error.value = '';
  busy.value = true;
  try {
    await finish(await linkAccount(linkToken.value, { separate: true }));
  } catch (err) {
    error.value = err instanceof ApiHttpError ? err.message : 'Could not create the account';
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <main class="auth">
    <div class="card">
      <template v-if="linkToken">
        <h2>Link your account</h2>
        <p class="hint">
          An account with{{ linkEmail ? ` ${linkEmail}` : ' this email' }} already exists.
          Enter its password to link this sign-in method, or continue with a separate account.
        </p>
        <form @submit.prevent="confirmLink">
          <input
            v-model="password"
            type="password"
            autocomplete="current-password"
            placeholder="Password"
            :disabled="busy"
          />
          <button type="submit" :disabled="busy || !password">Link account</button>
        </form>
        <button type="button" class="secondary" :disabled="busy" @click="useSeparate">
          Use a separate account instead
        </button>
        <p v-if="error" class="error">{{ error }}</p>
      </template>
      <template v-else>
        <p v-if="error" class="error">{{ error }} — <RouterLink to="/login">go back to sign in</RouterLink></p>
        <p v-else class="hint">Signing you in…</p>
      </template>
    </div>
  </main>
</template>

<style scoped>
.auth {
  min-height: 100vh;
  display: grid;
  place-items: center;
  background: var(--color-bg);
}
.card {
  padding: 28px 32px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  text-align: center;
  font-size: 13px;
  max-width: 360px;
}
h2 { font-size: 15px; margin: 0 0 8px; }
form { display: flex; flex-direction: column; gap: 8px; margin: 12px 0; }
input {
  height: var(--control-h);
  padding: 0 10px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-bg);
  color: var(--color-fg);
}
button {
  height: var(--control-h);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-accent);
  color: #fff;
  cursor: pointer;
}
button:disabled { opacity: 0.5; cursor: default; }
button.secondary { background: transparent; color: var(--color-fg-muted); margin-top: 4px; }
.error { color: var(--color-danger); margin-top: 10px; }
.hint { color: var(--color-fg-muted); }
</style>
