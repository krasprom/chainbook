<script setup lang="ts">
import { ref } from 'vue';
import { getToken } from '@/api/client';
import LabelEncryptionBlock from './LabelEncryptionBlock.vue';

interface RestoreSummary {
  wallets: number;
  validators?: number;
  validatorsSkipped?: number;
  walletsSkipped?: number;
  contacts: number;
  rules: number;
  categoryTrees: number;
  categories: number;
}

const exportLoading = ref(false);
const importLoading = ref(false);
const message = ref<{ kind: 'ok' | 'err'; text: string } | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);

function setOk(text: string): void {
  message.value = { kind: 'ok', text };
}
function setErr(text: string): void {
  message.value = { kind: 'err', text };
}

async function handleExport(): Promise<void> {
  exportLoading.value = true;
  message.value = null;
  try {
    const token = getToken();
    const res = await fetch('/api/backup/export', {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    // Try to use the server-provided filename; fall back to a sane default.
    const cd = res.headers.get('Content-Disposition') ?? '';
    const m = /filename="?([^"]+)"?/.exec(cd);
    const filename = m?.[1] ?? `chainbook-backup-${new Date().toISOString().slice(0, 10)}.json.gz`;

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    setOk(`Backup downloaded as ${filename}.`);
  } catch (err) {
    setErr(err instanceof Error ? err.message : 'Export failed');
  } finally {
    exportLoading.value = false;
  }
}

async function handleImportFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  // Reset the input value so picking the same file twice still triggers
  // the change event.
  input.value = '';

  const ok = window.confirm(
    `This will REPLACE all your current settings — wallets, contacts, categories, rules — with the contents of "${file.name}". Existing transfers will be wiped along with the wallets; you'll need to run Sync on each restored wallet to repopulate them. This action cannot be undone. Continue?`,
  );
  if (!ok) return;

  importLoading.value = true;
  message.value = null;
  try {
    const buffer = await file.arrayBuffer();
    const token = getToken();
    const res = await fetch('/api/backup/import', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/gzip',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: buffer,
    });
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      summary?: RestoreSummary;
      error?: string;
    };
    if (!res.ok || !body.ok) {
      if (body.error === 'wallet_limit_reached') throw new Error('This backup holds more wallets than one account may have. Remove some wallets from the file and try again.');
      if (body.error === 'wallet_check_unavailable') throw new Error('Could not verify the wallets in this backup right now. Nothing was changed — try again in a minute.');
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    const s = body.summary!;
    const validatorsPart = s.validators ? `, ${s.validators} validators` : '';
    const skippedParts = [
      s.validatorsSkipped ? `${s.validatorsSkipped} validator${s.validatorsSkipped === 1 ? '' : 's'} skipped (the validator plan is not active on this account, or the pair no longer matches the on-chain registry)` : '',
      s.walletsSkipped ? `${s.walletsSkipped} wallet${s.walletsSkipped === 1 ? '' : 's'} skipped (validator account or high-frequency wallet — not supported as a plain wallet)` : '',
    ].filter(Boolean);
    const skippedPart = skippedParts.length ? ` ${skippedParts.join('; ')}.` : '';
    setOk(
      `Settings restored — ${s.wallets} wallets${validatorsPart}, ${s.contacts} contacts, ${s.categories} categories, ${s.rules} rules.${skippedPart} Run Sync on each wallet to fetch transfers. Reloading…`,
    );
    // Hard reload so every Pinia store + the route refetch from scratch.
    setTimeout(() => window.location.reload(), 800);
  } catch (err) {
    setErr(err instanceof Error ? err.message : 'Import failed');
  } finally {
    importLoading.value = false;
  }
}
</script>

<template>
  <section class="tab">
    <h2>Privacy</h2>
    <p class="hint">
      Keep your own names for wallets and contacts private — encrypted in your
      browser so the server stores only ciphertext.
    </p>
    <LabelEncryptionBlock />

    <h2 class="section-gap">Backup</h2>
    <p class="hint">
      Download a single file containing your Chainbook settings — wallets,
      the address book, categories, and rules. Transfers themselves are
      <strong>not</strong> exported; they're rebuilt by running Sync on each
      restored wallet (which pulls fresh history from chain).
    </p>

    <div class="grid">
      <article class="card">
        <header>
          <strong>Export</strong>
          <span class="badge">.json.gz</span>
        </header>
        <p class="copy">
          A gzipped JSON snapshot of the current account's settings.
          Identity (email, OAuth links) and on-chain transfers are not
          included — the file is portable across logged-in accounts and
          stays tiny.
        </p>
        <button class="primary" :disabled="exportLoading" @click="handleExport">
          {{ exportLoading ? 'Preparing…' : 'Download backup' }}
        </button>
      </article>

      <article class="card danger">
        <header>
          <strong>Import</strong>
          <span class="badge warn">replaces everything</span>
        </header>
        <p class="copy">
          Choose a previously downloaded <code>.json.gz</code> file. Your
          current settings (and the transfers attached to existing wallets)
          will be wiped and replaced. Run Sync on each restored wallet
          afterwards to re-fetch on-chain history. You'll be asked to
          confirm before anything happens.
        </p>
        <button
          class="secondary"
          :disabled="importLoading"
          @click="fileInput?.click()"
        >
          {{ importLoading ? 'Restoring…' : 'Restore from backup…' }}
        </button>
        <input
          ref="fileInput"
          class="file-hidden"
          type="file"
          accept=".gz,.json,application/gzip,application/json"
          @change="handleImportFile"
        />
      </article>
    </div>

    <p
      v-if="message"
      class="msg"
      :class="message.kind"
      role="status"
    >
      {{ message.text }}
    </p>
  </section>
</template>

<style scoped>
.tab {
  display: grid;
  gap: 14px;
}
h2 {
  margin: 0;
  font-size: 16px;
}
h2.section-gap {
  margin-top: 10px;
}
.hint {
  color: var(--color-fg-muted);
  font-size: 12px;
  margin: 0;
  line-height: 1.55;
  max-width: 720px;
}
.grid {
  display: grid;
  gap: 12px;
  grid-template-columns: 1fr 1fr;
}
@media (max-width: 720px) {
  .grid {
    grid-template-columns: 1fr;
  }
}
.card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-bg-elev);
}
.card.danger {
  border-color: rgba(184, 90, 80, 0.35);
}
.card header {
  display: flex;
  align-items: center;
  gap: 8px;
}
.card header strong {
  font-size: 13.5px;
  font-weight: 600;
}
.badge {
  font-size: 10px;
  padding: 2px 7px;
  border-radius: 4px;
  background: var(--color-surface-2);
  border: 1px solid var(--color-border);
  color: var(--color-fg-muted);
  letter-spacing: 0.04em;
  font-weight: 500;
  text-transform: uppercase;
}
.badge.warn {
  background: var(--color-danger-soft);
  border-color: rgba(184, 90, 80, 0.3);
  color: var(--color-danger);
}
.copy {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
  color: var(--color-fg-muted);
}
code {
  font-family: 'JetBrains Mono', ui-monospace, 'SFMono-Regular', Menlo, monospace;
  font-size: 11.5px;
  padding: 1px 4px;
  background: var(--color-surface-2);
  border-radius: 3px;
}
button {
  align-self: flex-start;
  height: var(--control-h);
  padding: 0 14px;
  border: 1px solid var(--color-border-strong);
  border-radius: 6px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  background: var(--color-bg-elev);
  color: var(--color-fg);
  transition: background-color 120ms, border-color 120ms;
}
button.primary {
  background: var(--color-button-bg);
  color: var(--color-button-fg);
  border-color: var(--color-button-bg);
}
button.primary:hover:not(:disabled) {
  background: var(--color-button-bg-hover);
  border-color: var(--color-button-bg-hover);
}
button.secondary {
  background: var(--color-bg-elev);
  color: var(--color-fg);
}
button.secondary:hover:not(:disabled) {
  background: var(--color-surface);
  border-color: var(--color-fg-muted);
}
button:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.file-hidden {
  display: none;
}
.msg {
  margin: 0;
  padding: 10px 12px;
  border-radius: 6px;
  font-size: 12.5px;
  line-height: 1.5;
}
.msg.ok {
  background: var(--color-success-soft);
  color: var(--color-success);
  border: 1px solid rgba(93, 139, 110, 0.3);
}
.msg.err {
  background: var(--color-danger-soft);
  color: var(--color-danger);
  border: 1px solid rgba(184, 90, 80, 0.3);
}
</style>
