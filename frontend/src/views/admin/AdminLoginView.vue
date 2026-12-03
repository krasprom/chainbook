<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';

const ADMIN_TOKEN_KEY = 'chainbook.admin.token';

const password = ref('');
const error = ref('');
const loading = ref(false);
const router = useRouter();

async function submit() {
  error.value = '';
  loading.value = true;
  try {
    const res = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: password.value }),
    });
    const data = await res.json();
    if (!res.ok) {
      error.value = data.error ?? 'Login failed';
      return;
    }
    localStorage.setItem(ADMIN_TOKEN_KEY, data.token);
    router.replace('/admin');
  } catch {
    error.value = 'Network error';
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="page">
    <form class="card" @submit.prevent="submit">
      <h1>Admin</h1>
      <input
        v-model="password"
        type="password"
        placeholder="Root password"
        autocomplete="off"
        required
      />
      <button type="submit" :disabled="loading">
        {{ loading ? 'Signing in...' : 'Sign in' }}
      </button>
      <p v-if="error" class="error">{{ error }}</p>
    </form>
  </div>
</template>

<style scoped>
.page {
  min-height: 100dvh;
  display: grid;
  place-items: center;
  background: var(--color-bg);
}
.card {
  width: 320px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 32px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  box-shadow: var(--shadow-card);
}
h1 {
  font-size: 18px;
  font-weight: 600;
  margin: 0 0 4px;
}
input {
  height: var(--control-h, 32px);
  padding: 0 10px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  font: inherit;
  background: var(--color-bg);
}
button {
  height: var(--control-h, 32px);
  border: none;
  border-radius: 6px;
  background: var(--color-button-bg);
  color: var(--color-button-fg);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
}
button:hover:not(:disabled) { background: var(--color-button-bg-hover); }
button:disabled { opacity: 0.5; cursor: default; }
.error { color: var(--color-danger); margin: 0; font-size: 13px; }
</style>
