<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter, useRoute } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import { ApiHttpError } from '@/api/client';
import { getErrorMessage } from '@/lib/errors';
import { loginWithGoogle } from '@/api/auth-providers';
import { googleConfigured, renderGoogleButton } from '@/api/google-gsi';
import { fetchProviders, type ProvidersConfig } from '@/api/auth-providers-config';
import SolanaWalletPicker from '@/components/auth/SolanaWalletPicker.vue';
import AppFooter from '@/components/layout/AppFooter.vue';
import type { AuthResponse } from '@/types/api';

const router = useRouter();
const route = useRoute();
const auth = useAuthStore();

const email = ref('');
const password = ref('');
const error = ref('');
const loading = ref(false);
const walletPickerOpen = ref(false);
const googleSlot = ref<HTMLDivElement | null>(null);
const providers = ref<ProvidersConfig>({ google: false, github: false });

function startGithub(): void {
  // Backend issues redirect to GitHub. Round-trip lands on /auth/oauth-return.
  window.location.href = '/api/auth/github/start';
}

async function gotoNext(): Promise<void> {
  const next = (route.query['next'] as string | undefined) ?? '/transfers';
  await router.push(next);
}

async function submit(): Promise<void> {
  error.value = '';
  loading.value = true;
  try {
    await auth.login(email.value, password.value);
    await gotoNext();
  } catch (err) {
    error.value = getErrorMessage(err);
  } finally {
    loading.value = false;
  }
}

function openWalletPicker(): void {
  error.value = '';
  walletPickerOpen.value = true;
}

async function onWalletSession(session: AuthResponse): Promise<void> {
  auth.adoptSession(session);
  await gotoNext();
}

onMounted(async () => {
  providers.value = await fetchProviders();
  // If the redirect flow returned an error, surface it.
  const errParam = route.query['error'];
  if (typeof errParam === 'string') error.value = errParam;
  if (googleConfigured() && googleSlot.value) {
    try {
      const credential = await renderGoogleButton(googleSlot.value);
      const session = await loginWithGoogle(credential);
      auth.adoptSession(session);
      await gotoNext();
    } catch (err) {
      // Email already belongs to a password account — hand off to the link
      // screen (confirm password or make a separate account). (AUTH-002)
      if (err instanceof ApiHttpError && err.status === 409) {
        const b = err.body as { linkRequired?: boolean; linkToken?: string; email?: string } | null;
        if (b?.linkRequired && b.linkToken) {
          await router.push({
            path: '/auth/oauth-return',
            hash: `#linkToken=${encodeURIComponent(b.linkToken)}&email=${encodeURIComponent(b.email ?? '')}`,
          });
          return;
        }
      }
      if (err instanceof ApiHttpError) error.value = err.message;
    }
  }
});
</script>

<template>
  <main class="auth">
    <div class="auth-frame">
      <div class="brand-block">
        <picture class="logo-pic">
          <source media="(max-width: 720px)" srcset="/images/chianbook-logo3-mobile.svg" />
          <img class="logo-mark" src="/images/chianbook-logo3.svg" alt="Chainbook" />
        </picture>
        <p class="tagline">Personal accounting for your Solana wallets.</p>
      </div>

      <form class="card" @submit.prevent="submit">
        <h1>Welcome back</h1>
        <p class="lead">Sign in to view your on-chain ledger.</p>

        <!-- Wallet first — Solana audience scans "Connect Wallet" before
             anything else. Email + OAuth remain available below the rule. -->
        <button type="button" class="wallet-cta" @click="openWalletPicker">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <rect x="2" y="6" width="20" height="14" rx="2" />
            <path d="M2 10h20" />
            <circle cx="17" cy="14" r="1.5" />
          </svg>
          Connect Solana wallet
        </button>

        <div class="divider"><span>or</span></div>

        <label>
          <span class="lbl">Email</span>
          <input v-model="email" type="email" required autocomplete="email" placeholder="you@example.com" />
        </label>
        <label>
          <span class="lbl">Password</span>
          <input v-model="password" type="password" required autocomplete="current-password" placeholder="••••••••" />
        </label>
        <p v-if="error" class="error">{{ error }}</p>
        <button type="submit" class="email-submit" :disabled="loading">
          {{ loading ? 'Signing in…' : 'Sign in with email' }}
        </button>

        <div v-if="googleConfigured() || providers.github" class="oauth-row">
          <div v-if="googleConfigured()" class="google" aria-label="Sign in with Google">
            <div ref="googleSlot"></div>
          </div>
          <button v-if="providers.github" type="button" class="oauth-pill" @click="startGithub" aria-label="Continue with GitHub">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M12 .5C5.7.5.5 5.6.5 12c0 5.1 3.3 9.4 7.9 10.9.6.1.8-.2.8-.5v-2c-3.2.7-3.9-1.4-3.9-1.4-.5-1.3-1.3-1.7-1.3-1.7-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.7 1.3 3.4 1 .1-.8.4-1.3.7-1.6-2.6-.3-5.3-1.3-5.3-5.7 0-1.3.5-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.1 0 0 1-.3 3.3 1.2 1-.3 2-.4 3-.4s2 .1 3 .4c2.3-1.5 3.3-1.2 3.3-1.2.6 1.6.2 2.8.1 3.1.8.8 1.2 1.9 1.2 3.1 0 4.4-2.7 5.4-5.3 5.7.4.4.8 1.1.8 2.2v3.2c0 .3.2.7.8.5 4.6-1.5 7.9-5.8 7.9-10.9C23.5 5.6 18.3.5 12 .5z"/>
            </svg>
            GitHub
          </button>
        </div>

        <p class="register-line">
          No account?
          <RouterLink to="/register">Create one</RouterLink>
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

    <SolanaWalletPicker
      :open="walletPickerOpen"
      @close="walletPickerOpen = false"
      @session="onWalletSession"
    />
  </main>
  <AppFooter />
</template>

<style scoped>
.logo-pic { display: contents; }
/* Single-column wallet-first layout. The whole viewport is one centred
 * column with the form card as the hero. Soft accent blobs in the
 * background pull the eye toward centre without competing with the form. */
.auth {
  min-height: calc(100vh - 40px);
  display: grid;
  place-items: center;
  padding: 40px 16px;
  position: relative;
  isolation: isolate;
  /* Soft brand-yellow pool top-left + a faint graphite hint bottom-right,
     dropped over the neutral cream gradient,
     without dominating the form. */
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
  /* Slightly stronger shadow than the regular surface card — pulls the
     login form forward from the gradient background without going loud. */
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

/* The Connect-Solana-wallet button is the recommended path — give it the
   full dark-button treatment plus a touch more padding so it visually
   dominates the email field below it. */
.wallet-cta {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 14px 16px;
  border: 0;
  border-radius: 10px;
  background: var(--color-button-bg);
  color: var(--color-button-fg);
  font-weight: 600;
  font-size: 14px;
  cursor: pointer;
  transition: background-color 120ms, transform 120ms;
}
.wallet-cta:hover:not(:disabled) {
  background: var(--color-button-bg-hover);
}
.wallet-cta:active:not(:disabled) {
  transform: translateY(1px);
}

.divider {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 12px;
  margin: 2px 0;
}
.divider::before,
.divider::after {
  content: '';
  height: 1px;
  background: var(--color-border);
}
.divider span {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.12em;
  color: var(--color-fg-faint);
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
input {
  font-size: 13px;
}
.email-submit {
  margin-top: 2px;
  padding: 10px 14px;
  border: 1px solid var(--color-border-strong);
  border-radius: 8px;
  background: var(--color-surface);
  color: var(--color-fg);
  font-weight: 500;
  font-size: 13px;
  cursor: pointer;
  transition: background-color 120ms, border-color 120ms;
}
.email-submit:hover:not(:disabled) {
  background: var(--color-surface-2);
  border-color: var(--color-fg-muted);
}
.email-submit:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.oauth-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}
.google {
  flex: 1;
  min-height: 38px;
  display: block;
}
.google > div { width: 100% !important; }
.google iframe { width: 100% !important; }
.oauth-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 9px 14px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-bg-elev);
  color: var(--color-fg);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  height: 38px;
  white-space: nowrap;
}
.oauth-pill:hover {
  border-color: var(--color-border-strong);
  background: var(--color-surface);
}
.oauth-pill svg { color: var(--color-fg); }

.register-line {
  margin: 6px 0 0;
  text-align: center;
  font-size: 12px;
  color: var(--color-fg-muted);
}
.register-line a {
  color: var(--color-fg);
  font-weight: 600;
  text-decoration: none;
  border-bottom: 1px dotted color-mix(in srgb, var(--color-fg) 50%, transparent);
}
.register-line a:hover {
  color: var(--color-accent);
  border-bottom-color: var(--color-accent);
}

.error {
  margin: 0;
  color: var(--color-danger);
  font-size: 12.5px;
}

/* Capability badges below the card — self-contained pill chips, so they
   wrap to multiple lines cleanly without orphaned separator dots. */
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
  .wallet-cta { padding: 13px 14px; font-size: 13.5px; }
}
</style>
