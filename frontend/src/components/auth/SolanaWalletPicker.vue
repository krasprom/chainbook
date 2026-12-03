<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { Wallet } from '@wallet-standard/base';
import { useSolanaWallets } from '@/composables/useSolanaWallets';
import { connectSolanaWallet, loginWithSolanaWallet } from '@/api/auth-providers';
import { getErrorMessage } from '@/lib/errors';
import type { AuthResponse } from '@/types/api';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'session', session: AuthResponse): void;
}>();

const { wallets } = useSolanaWallets();
const connecting = ref<string | null>(null);
const error = ref('');

// Recommend the most common Solana wallets when none are detected. The
// Wallet Standard discovery handles every other extension on its own
// once installed — no need to enumerate them here.
interface RecommendedWallet {
  name: string;
  url: string;
}
const RECOMMENDED: RecommendedWallet[] = [
  { name: 'Phantom', url: 'https://phantom.app/download' },
  { name: 'Solflare', url: 'https://solflare.com/download' },
  { name: 'Backpack', url: 'https://backpack.app/download' },
];

const detected = computed(() => wallets.value);
const missing = computed(() => {
  const installed = new Set(detected.value.map((w) => w.name.toLowerCase()));
  return RECOMMENDED.filter((r) => !installed.has(r.name.toLowerCase()));
});

async function pick(wallet: Wallet): Promise<void> {
  error.value = '';
  connecting.value = wallet.name;
  try {
    const entry = await connectSolanaWallet(wallet);
    const session = await loginWithSolanaWallet(entry);
    emit('session', session);
    emit('close');
  } catch (err) {
    error.value = getErrorMessage(err, `Could not connect ${wallet.name}`);
  } finally {
    connecting.value = null;
  }
}

function close(): void {
  if (connecting.value) return;
  emit('close');
}

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') close();
}

watch(
  () => props.open,
  (open) => {
    if (open) {
      error.value = '';
      document.addEventListener('keydown', onKey);
    } else {
      document.removeEventListener('keydown', onKey);
    }
  },
);
</script>

<template>
  <Teleport to="body">
    <transition name="fade">
      <div
        v-if="open"
        class="overlay"
        role="dialog"
        aria-modal="true"
        aria-labelledby="swp-title"
        @click.self="close"
      >
        <section class="card">
          <header class="head">
            <h3 id="swp-title">Connect a wallet</h3>
            <button
              type="button"
              class="close"
              :disabled="!!connecting"
              aria-label="Close"
              @click="close"
            >×</button>
          </header>
          <p class="lead">
            Pick a Solana wallet to sign in with. We'll ask for one signature
            of a one-time message — no on-chain transaction.
          </p>

          <ul v-if="detected.length > 0" class="list">
            <li v-for="w in detected" :key="w.name">
              <button
                type="button"
                class="row"
                :disabled="!!connecting"
                @click="pick(w)"
              >
                <img v-if="w.icon" class="icon" :src="w.icon" :alt="w.name" />
                <span v-else class="icon placeholder">{{ w.name.charAt(0) }}</span>
                <span class="name">{{ w.name }}</span>
                <span v-if="connecting === w.name" class="status busy">
                  <span class="spinner" aria-hidden="true"></span>
                  Connecting…
                </span>
                <span v-else class="status">Detected</span>
              </button>
            </li>
          </ul>
          <p v-else class="empty">No Solana wallets detected in this browser.</p>

          <p v-if="error" class="error">{{ error }}</p>

          <div v-if="missing.length > 0" class="missing">
            <p class="missing-label">Don't have one yet?</p>
            <ul class="install">
              <li v-for="r in missing" :key="r.name">
                <a :href="r.url" target="_blank" rel="noopener">
                  Install {{ r.name }} →
                </a>
              </li>
            </ul>
          </div>
        </section>
      </div>
    </transition>
  </Teleport>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  z-index: 300;
  display: grid;
  place-items: center;
  background: rgba(31, 30, 27, 0.55);
  -webkit-backdrop-filter: blur(3px);
  backdrop-filter: blur(3px);
  padding: 24px;
}
.card {
  width: min(440px, 100%);
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 14px;
  box-shadow: var(--shadow-pop);
  padding: 22px 22px 18px;
  display: grid;
  gap: 14px;
}
.head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -0.005em;
}
.close {
  background: transparent;
  border: 0;
  font-size: 22px;
  line-height: 1;
  color: var(--color-fg-muted);
  cursor: pointer;
  padding: 0 4px;
}
.close:hover:not(:disabled) { color: var(--color-fg); }
.close:disabled { opacity: 0.4; cursor: not-allowed; }
.lead {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--color-fg-muted);
}
.list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: grid;
  gap: 6px;
}
.row {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  padding: 10px 12px;
  border: 1px solid var(--color-border);
  border-radius: 10px;
  background: var(--color-bg);
  color: var(--color-fg);
  cursor: pointer;
  font-size: 13px;
  text-align: left;
  transition: border-color 120ms, background-color 120ms;
}
.row:hover:not(:disabled) {
  border-color: var(--color-border-strong);
  background: var(--color-surface);
}
.row:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.icon {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  object-fit: contain;
  flex-shrink: 0;
}
.icon.placeholder {
  display: grid;
  place-items: center;
  background: var(--color-surface-2);
  color: var(--color-fg-muted);
  font-weight: 600;
  font-size: 13px;
}
.name {
  flex: 1 1 auto;
  font-weight: 500;
}
.status {
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-fg-faint);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.status.busy { color: var(--color-accent); }
.spinner {
  display: inline-block;
  width: 10px;
  height: 10px;
  border: 1.5px solid var(--color-border-strong);
  border-top-color: var(--color-accent);
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
.empty {
  margin: 0;
  padding: 16px 12px;
  text-align: center;
  font-size: 12.5px;
  color: var(--color-fg-muted);
  border: 1px dashed var(--color-border);
  border-radius: 10px;
}
.error {
  margin: 0;
  font-size: 12px;
  color: var(--color-danger);
}
.missing {
  border-top: 1px solid var(--color-border);
  padding-top: 12px;
  display: grid;
  gap: 6px;
}
.missing-label {
  margin: 0;
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-fg-faint);
  font-weight: 600;
}
.install {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
}
.install a {
  font-size: 12.5px;
  color: var(--color-accent);
  text-decoration: none;
}
.install a:hover { text-decoration: underline; }

.fade-enter-active, .fade-leave-active {
  transition: opacity 140ms ease;
}
.fade-enter-from, .fade-leave-to { opacity: 0; }
</style>
