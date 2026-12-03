<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { getErrorMessage } from '@/lib/errors';
import AppFooter from '@/components/layout/AppFooter.vue';

const router = useRouter();
const auth = useAuthStore();

const email = ref('');
const password = ref('');
const name = ref('');
const error = ref('');
const loading = ref(false);

async function submit(): Promise<void> {
  error.value = '';
  loading.value = true;
  try {
    await auth.register(email.value, password.value, name.value);
    await router.push('/transfers');
  } catch (err) {
    error.value = getErrorMessage(err);
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <main class="auth">
    <div class="auth-frame">
      <div class="brand-block">
        <picture class="logo-pic">
          <source media="(max-width: 720px)" srcset="/images/chianbook-logo3-mobile.svg" />
          <img class="logo-mark" src="/images/chianbook-logo3.svg" alt="Chainbook" />
        </picture>
        <p class="tagline">
          Set up in under a minute — paste a wallet address, see your full
          on-chain ledger.
        </p>
      </div>

      <form class="card" @submit.prevent="submit">
        <h1>Create your account</h1>
        <p class="lead">Track wallets and reconcile your on-chain history.</p>

        <label>
          <span class="lbl">Name</span>
          <input v-model="name" required placeholder="What should we call you?" />
        </label>
        <label>
          <span class="lbl">Email</span>
          <input v-model="email" type="email" required autocomplete="email" placeholder="you@example.com" />
        </label>
        <label>
          <span class="lbl">Password <span class="hint">min 6 chars</span></span>
          <input v-model="password" type="password" required minlength="6" autocomplete="new-password" placeholder="••••••••" />
        </label>
        <p v-if="error" class="error">{{ error }}</p>
        <button type="submit" class="primary" :disabled="loading">
          {{ loading ? 'Creating…' : 'Create account' }}
        </button>

        <p class="footer">
          Already have an account?
          <RouterLink to="/login">Sign in</RouterLink>
        </p>
      </form>

      <ul class="trust-strip" aria-label="What you get">
        <li>Multi-wallet ledger</li>
        <li>Simplified transactions</li>
        <li>Anti-spoofing</li>
        <li>Spam filter</li>
        <li>Address book</li>
        <li>Auto categories</li>
        <li>Counterparty filters</li>
        <li>Full USD history</li>
        <li>Portfolio &amp; DeFi</li>
        <li>Snapshots</li>
        <li>Reports</li>
      </ul>
    </div>
  </main>
  <AppFooter />
</template>

<style scoped>
.logo-pic { display: contents; }
.auth {
  min-height: calc(100vh - 40px);
  display: grid;
  place-items: center;
  padding: 40px 16px;
  position: relative;
  isolation: isolate;
  /* Brand-yellow pool top-left + faint graphite hint bottom-right over the
     neutral cream base. Matches the logo accent without competing with
     the form card. */
  background:
    radial-gradient(circle at 8% 8%, color-mix(in srgb, var(--color-brand) 32%, transparent), transparent 48%),
    radial-gradient(circle at 92% 92%, color-mix(in srgb, var(--color-accent) 8%, transparent), transparent 42%),
    linear-gradient(180deg, var(--color-surface) 0%, var(--color-bg-elev) 100%);
}

.auth-frame {
  width: min(440px, 100%);
  display: grid;
  gap: 22px;
  justify-items: center;
}

.brand-block {
  display: grid;
  gap: 10px;
  justify-items: center;
  text-align: center;
}
.logo-mark {
  height: 36px;
  width: auto;
  display: block;
  object-fit: contain;
}
.tagline {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--color-fg-muted);
  max-width: 320px;
}

.card {
  width: 100%;
  display: grid;
  gap: 12px;
  padding: 28px 28px 22px;
  border: 1px solid var(--color-border);
  border-radius: 16px;
  background: var(--color-bg-elev);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04), 0 12px 32px rgba(0, 0, 0, 0.06);
}
h1 {
  margin: 0;
  font-size: 22px;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.lead {
  margin: 0 0 4px;
  color: var(--color-fg-muted);
  font-size: 12.5px;
}

label {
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
.lbl .hint {
  margin-left: 4px;
  color: var(--color-fg-faint);
  font-weight: 500;
  text-transform: none;
  letter-spacing: 0;
}
input {
  font-size: 13px;
}
.primary {
  margin-top: 4px;
  padding: 11px 14px;
  border: 0;
  border-radius: 9px;
  background: var(--color-button-bg);
  color: var(--color-button-fg);
  font-weight: 600;
  font-size: 13px;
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
  font-size: 12.5px;
}
.footer {
  margin: 6px 0 0;
  text-align: center;
  font-size: 12px;
  color: var(--color-fg-muted);
}
.footer a {
  color: var(--color-fg);
  font-weight: 600;
  text-decoration: none;
  border-bottom: 1px dotted color-mix(in srgb, var(--color-fg) 50%, transparent);
}
.footer a:hover {
  color: var(--color-accent);
  border-bottom-color: var(--color-accent);
}

/* Pill chips so the list wraps cleanly to multiple lines without
   orphaned separator dots. */
.trust-strip {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
  max-width: 100%;
}
.trust-strip li {
  font-size: 10.5px;
  letter-spacing: 0.02em;
  color: var(--color-fg-muted);
  padding: 3px 10px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-bg-elev) 80%, transparent);
  border: 1px solid var(--color-border);
  white-space: nowrap;
}

@media (max-width: 480px) {
  .auth { padding: 24px 14px; }
  .card { padding: 22px 22px 18px; }
  h1 { font-size: 20px; }
}
</style>
