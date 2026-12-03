<script setup lang="ts">
import { useRouter } from 'vue-router';

const router = useRouter();

function startSetup(): void {
  void router.push({ name: 'configuration' });
}
</script>

<template>
  <section class="empty">
    <div class="card">
      <div class="icon" aria-hidden="true">
        <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <rect x="2.5" y="6" width="19" height="13" rx="2.5" />
          <path d="M16 10h2.5a1.5 1.5 0 0 1 0 3H16z" />
          <path d="M2.5 9h13" />
        </svg>
      </div>

      <h2>Welcome to Chainbook</h2>
      <p class="lead">
        Your ledger is empty because no wallets are tracked yet. Add at least one Solana
        address and Chainbook will pull its on-chain history, classify each transfer, and
        keep it in sync.
      </p>

      <ol class="steps">
        <li>
          <span class="num">1</span>
          <div>
            <strong>Add a wallet</strong>
            <span>Paste a Solana address, give it a label and a colour.</span>
          </div>
        </li>
        <li>
          <span class="num">2</span>
          <div>
            <strong>Let Chainbook sync</strong>
            <span>The first import fetches recent transactions via Helius.</span>
          </div>
        </li>
        <li>
          <span class="num">3</span>
          <div>
            <strong>Tune the view</strong>
            <span>Add labels for counterparties, toggle anti-spam and dust rules.</span>
          </div>
        </li>
      </ol>

      <div class="cta">
        <button class="primary" type="button" @click="startSetup">
          Set up your first wallet
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="5" y1="12" x2="19" y2="12" />
            <polyline points="12 5 19 12 12 19" />
          </svg>
        </button>
        <p class="hint">You can track several wallets — personal, cold, OTC — under one ledger.</p>
      </div>
    </div>
  </section>
</template>

<style scoped>
.empty {
  display: grid;
  place-items: center;
  padding: 32px 0 64px;
}
.card {
  width: min(620px, 100%);
  padding: 28px 32px 32px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 14px;
  box-shadow: var(--shadow-pop);
  display: grid;
  gap: 14px;
}
.icon {
  width: 52px;
  height: 52px;
  display: grid;
  place-items: center;
  color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent) 12%, var(--color-bg-elev));
  border-radius: 12px;
}
h2 {
  margin: 0;
  font-size: 22px;
  font-weight: 500;
  letter-spacing: -0.01em;
}
.lead {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--color-fg-muted);
  max-width: 56ch;
}
.steps {
  list-style: none;
  padding: 0;
  margin: 6px 0 4px;
  display: grid;
  gap: 10px;
}
.steps li {
  display: grid;
  grid-template-columns: 28px 1fr;
  gap: 12px;
  align-items: start;
  padding: 10px 12px;
  border: 1px solid var(--color-border);
  border-radius: 9px;
  background: var(--color-bg);
}
.steps .num {
  width: 24px;
  height: 24px;
  display: inline-grid;
  place-items: center;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-accent) 14%, var(--color-bg-elev));
  color: var(--color-accent);
  font-size: 12px;
  font-weight: 600;
  font-family: 'JetBrains Mono', ui-monospace, monospace;
}
.steps strong {
  display: block;
  font-size: 13px;
  margin-bottom: 1px;
  color: var(--color-fg);
}
.steps span {
  font-size: 12px;
  color: var(--color-fg-muted);
}
.cta {
  margin-top: 6px;
  display: grid;
  gap: 8px;
}
.primary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 11px 18px;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 500;
  background: var(--color-button-bg);
  color: var(--color-button-fg);
  border: 1px solid var(--color-button-bg);
  cursor: pointer;
  transition: background-color 120ms;
  width: max-content;
}
.primary:hover {
  background: var(--color-button-bg-hover);
  border-color: var(--color-button-bg-hover);
}
.hint {
  margin: 0;
  font-size: 11.5px;
  color: var(--color-fg-faint);
}
</style>
