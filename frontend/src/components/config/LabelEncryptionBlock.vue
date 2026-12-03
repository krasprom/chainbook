<script setup lang="ts">
import { ref, computed } from 'vue';
import { RouterLink } from 'vue-router';
import { useLabelCrypto } from '@/composables/useLabelCrypto';
import { passphraseError } from '@/lib/label-crypto';
import { useWallets } from '@/composables/useWallets';
import { useContacts } from '@/composables/useContacts';
import { useAuthStore } from '@/stores/auth';
import { labelEncryptionApi, type EncLabel, type PlainLabel } from '@/api/labelEncryption';

const lc = useLabelCrypto();
const { wallets, fetchAll: fetchWallets } = useWallets();
const { fetchAll: fetchContacts, fetchAllPages: fetchAllContactPages } = useContacts();
const auth = useAuthStore();

const busy = ref(false);
const error = ref('');

// Which modal is open: null = none. The recovery screen is its own state so
// it survives after the enable modal closes.
type Modal = null | 'enable' | 'recovery' | 'disable' | 'passphrase';
const modal = ref<Modal>(null);

// Shared form fields, reset on every open.
const pass1 = ref('');
const pass2 = ref('');
const unlockSecret = ref('');
const unlockWhich = ref<'pass' | 'recovery'>('pass');

// Recovery-code screen state.
const recoveryCode = ref('');
const recoveryAck = ref(false);
const copied = ref(false);

function resetForm(): void {
  pass1.value = '';
  pass2.value = '';
  unlockSecret.value = '';
  unlockWhich.value = 'pass';
  error.value = '';
}

function openEnable(): void { resetForm(); modal.value = 'enable'; }
function openDisable(): void { resetForm(); modal.value = 'disable'; }
function openPassphrase(): void { resetForm(); modal.value = 'passphrase'; }

// Backdrop / cancel close. The recovery screen NEVER closes this way — the user
// must tick the acknowledgement and click Done (mirrors WalletsTab Rebuild).
function closeModal(): void {
  if (busy.value || modal.value === 'recovery') return;
  modal.value = null;
  resetForm();
}

async function refetchLabels(): Promise<void> {
  // Reload so in-memory labels become the new server-side value (ciphertext
  // after enable, plaintext after disable) and prime the decrypt cache.
  await Promise.all([fetchWallets(), fetchContacts()]);
}

// ── Enable ───────────────────────────────────────────────────────────────
async function enable(): Promise<void> {
  error.value = '';
  const pErr = passphraseError(pass1.value, pass2.value);
  if (pErr) { error.value = pErr; return; }
  const userId = auth.user?.id;
  if (!userId) { error.value = 'Not signed in.'; return; }

  busy.value = true;
  try {
    const dek = await lc.generateDek();
    const recovery = lc.generateRecoveryCode();
    const wp = await lc.wrapDek(dek, pass1.value);
    const wr = await lc.wrapDek(dek, recovery);
    const verifier = await lc.makeVerifier(dek);

    // Encrypt every current wallet + contact label. encryptLabel('') → '' and
    // the server keeps it as-is, so empty labels travel through unchanged.
    // Pull ALL contact pages — the display list is server-capped at 100, but
    // encryption must cover every label or contacts 101+ leak as plaintext.
    const allContacts = await fetchAllContactPages();
    const labels: EncLabel[] = [];
    for (const w of wallets.value) {
      labels.push({ type: 'wallet', id: w.id, enc: await lc.encryptLabel(w.label, dek) });
    }
    for (const c of allContacts) {
      labels.push({ type: 'contact', id: c.id, enc: await lc.encryptLabel(c.label, dek) });
    }

    await labelEncryptionApi.enable({
      wrappedPass: wp.wrapped, wrappedRecovery: wr.wrapped,
      saltPass: wp.salt, saltRecovery: wr.salt,
      kdfParams: wp.params, verifier, labels,
    });

    await lc.adoptDek(userId, dek);
    await refetchLabels();

    // Hand off to the recovery-code screen (gated dismiss).
    recoveryCode.value = recovery;
    recoveryAck.value = false;
    copied.value = false;
    modal.value = 'recovery';
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not turn on encryption.';
  } finally {
    busy.value = false;
  }
}

async function copyRecovery(): Promise<void> {
  try {
    await navigator.clipboard.writeText(recoveryCode.value);
    copied.value = true;
    setTimeout(() => { copied.value = false; }, 2000);
  } catch { /* clipboard blocked — the code is on screen to copy by hand */ }
}

function finishRecovery(): void {
  if (!recoveryAck.value) return;
  modal.value = null;
  recoveryCode.value = '';
  recoveryAck.value = false;
}

// Cancel on the recovery screen = "changed my mind". Encryption is already ON
// at this point (enable succeeded), so we must fully roll it back — decrypt the
// labels and disable — not just close the modal. Otherwise the one-time recovery
// code is lost while encryption stays on.
async function cancelRecovery(): Promise<void> {
  busy.value = true;
  try {
    await decryptAllAndDisable();
    recoveryCode.value = '';
    recoveryAck.value = false;
    modal.value = null;
    resetForm();
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not roll back encryption.';
  } finally {
    busy.value = false;
  }
}

// Decrypt every label back to plaintext with the live DEK, then disable + clear.
// Pulls ALL contact pages (the display list is server-capped at 100, but the
// rollback must cover every label or contacts 101+ stay ciphertext on the server).
async function decryptAllAndDisable(): Promise<void> {
  const allContacts = await fetchAllContactPages();
  const labels: PlainLabel[] = [];
  for (const w of wallets.value) {
    labels.push({ type: 'wallet', id: w.id, plaintext: await lc.decryptCurrent(w.label) });
  }
  for (const c of allContacts) {
    labels.push({ type: 'contact', id: c.id, plaintext: await lc.decryptCurrent(c.label) });
  }
  await labelEncryptionApi.disable(labels);
  lc.clear();
  await refetchLabels();
}

// ── Disable ──────────────────────────────────────────────────────────────
async function disable(): Promise<void> {
  error.value = '';
  busy.value = true;
  try {
    if (lc.state.value === 'locked') {
      const ok = await lc.unlock(unlockSecret.value, unlockWhich.value);
      if (!ok) { error.value = 'Wrong passphrase or recovery code.'; return; }
    }
    await decryptAllAndDisable();
    modal.value = null;
    resetForm();
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not turn off encryption.';
  } finally {
    busy.value = false;
  }
}

// ── Change passphrase ──────────────────────────────────────────────────────
async function changePassphrase(): Promise<void> {
  error.value = '';
  const pErr = passphraseError(pass1.value, pass2.value);
  if (pErr) { error.value = pErr; return; }
  busy.value = true;
  try {
    if (lc.state.value === 'locked') {
      const ok = await lc.unlock(unlockSecret.value, unlockWhich.value);
      if (!ok) { error.value = 'Wrong current passphrase or recovery code.'; return; }
    }
    const dek = lc.currentDek();
    if (!dek) { error.value = 'Key is locked — unlock first.'; return; }

    // Re-wrap the same DEK under the new passphrase. Labels + recovery code are
    // untouched (the DEK never changes).
    const wp = await lc.wrapDek(dek, pass1.value);
    const verifier = await lc.makeVerifier(dek);
    await labelEncryptionApi.updatePassphrase({
      wrappedPass: wp.wrapped, saltPass: wp.salt, kdfParams: wp.params, verifier,
    });
    modal.value = null;
    resetForm();
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not change the passphrase.';
  } finally {
    busy.value = false;
  }
}

const locked = computed(() => lc.state.value === 'locked');
// Local top-level computed so the template can use it as a plain binding. Vue
// auto-unwraps top-level refs returned from <script setup>, but NOT a ref reached
// as a property of another object (`lc.isEnabled` in the template is the ref
// object itself — always truthy). Reading `.value` here gives the real boolean.
const isOn = computed(() => lc.isEnabled.value);
</script>

<template>
  <section class="le-block">
    <header class="le-head">
      <div>
        <strong>Label encryption</strong>
        <span v-if="isOn" class="badge on">On</span>
        <span v-else class="badge">Off</span>
      </div>
    </header>

    <p class="copy">
      Encrypt your wallet and contact labels in your browser before they reach
      the server, so Chainbook stores only ciphertext and can never read the
      names you give your addresses. The key is derived from a passphrase only
      you know — we never see it. This protects the server side; it does
      <strong>not</strong> hide labels in your own unlocked browser.
      <RouterLink to="/faq#label-encryption">Learn more</RouterLink>
    </p>

    <div class="actions">
      <button v-if="!isOn" class="primary" @click="openEnable">Enable encryption</button>
      <template v-else>
        <span class="status">Encryption is on.</span>
        <button class="secondary" @click="openPassphrase">Change passphrase</button>
        <button class="secondary danger-text" @click="openDisable">Disable</button>
      </template>
    </div>

    <!-- ── Modals ─────────────────────────────────────────────────────── -->
    <Teleport to="body">
      <transition name="fade">
        <div
          v-if="modal"
          class="le-overlay"
          role="dialog"
          aria-modal="true"
          @click.self="closeModal"
        >
          <!-- Enable -->
          <section v-if="modal === 'enable'" class="le-card">
            <h3>Turn on label encryption</h3>
            <p class="card-copy">
              Choose a passphrase. You'll also get a one-time recovery code on
              the next screen — keep both somewhere safe.
            </p>
            <label class="field">
              <span>Passphrase</span>
              <input v-model="pass1" type="password" autocomplete="new-password" :disabled="busy" />
            </label>
            <label class="field">
              <span>Confirm passphrase</span>
              <input v-model="pass2" type="password" autocomplete="new-password" :disabled="busy" @keyup.enter="enable" />
            </label>
            <p v-if="error" class="err">{{ error }}</p>
            <div class="card-actions">
              <button class="ghost" :disabled="busy" @click="closeModal">Cancel</button>
              <button class="confirm" :disabled="busy" @click="enable">{{ busy ? 'Encrypting…' : 'Continue' }}</button>
            </div>
          </section>

          <!-- Recovery code (required-acknowledgement gate) -->
          <section v-else-if="modal === 'recovery'" class="le-card">
            <h3>Save your recovery code</h3>
            <p class="card-copy">
              This is the only way back in if you forget your passphrase.
            </p>
            <div class="recovery-field">
              <span class="recovery-label">Recovery code</span>
              <div class="recovery-box">
                <code class="recovery-code mono">{{ recoveryCode }}</code>
                <button class="ghost mini" type="button" @click="copyRecovery">{{ copied ? 'Copied' : 'Copy' }}</button>
              </div>
            </div>
            <p class="warn">
              ⚠ Save this. If you lose both your passphrase and this code, your
              labels can't be recovered — not even by us. We never see your key.
            </p>
            <label class="ack">
              <input v-model="recoveryAck" type="checkbox" />
              <span>I've saved my recovery code somewhere safe.</span>
            </label>
            <div class="card-actions">
              <button class="ghost" :disabled="busy" @click="cancelRecovery">{{ busy ? 'Cancelling…' : 'Cancel' }}</button>
              <button class="confirm" :disabled="!recoveryAck || busy" @click="finishRecovery">Done</button>
            </div>
          </section>

          <!-- Disable -->
          <section v-else-if="modal === 'disable'" class="le-card">
            <h3>Turn off label encryption?</h3>
            <p class="card-copy">
              Your labels will be decrypted and stored as plaintext on the
              server again. This can't be partially undone — re-enabling starts
              fresh with a new key and recovery code.
            </p>
            <template v-if="locked">
              <p class="card-copy">Unlock first to decrypt your labels.</p>
              <div class="seg">
                <button type="button" :class="{ active: unlockWhich === 'pass' }" @click="unlockWhich = 'pass'">Passphrase</button>
                <button type="button" :class="{ active: unlockWhich === 'recovery' }" @click="unlockWhich = 'recovery'">Recovery code</button>
              </div>
              <label class="field">
                <span>{{ unlockWhich === 'pass' ? 'Passphrase' : 'Recovery code' }}</span>
                <input v-model="unlockSecret" :type="unlockWhich === 'pass' ? 'password' : 'text'" :disabled="busy" />
              </label>
            </template>
            <p v-if="error" class="err">{{ error }}</p>
            <div class="card-actions">
              <button class="ghost" :disabled="busy" @click="closeModal">Cancel</button>
              <button class="confirm danger-btn" :disabled="busy" @click="disable">{{ busy ? 'Disabling…' : 'Disable encryption' }}</button>
            </div>
          </section>

          <!-- Change passphrase -->
          <section v-else-if="modal === 'passphrase'" class="le-card">
            <h3>Change passphrase</h3>
            <p class="card-copy">
              Your encryption key and recovery code stay the same — only the
              passphrase that unlocks them changes.
            </p>
            <template v-if="locked">
              <div class="seg">
                <button type="button" :class="{ active: unlockWhich === 'pass' }" @click="unlockWhich = 'pass'">Current passphrase</button>
                <button type="button" :class="{ active: unlockWhich === 'recovery' }" @click="unlockWhich = 'recovery'">Recovery code</button>
              </div>
              <label class="field">
                <span>{{ unlockWhich === 'pass' ? 'Current passphrase' : 'Recovery code' }}</span>
                <input v-model="unlockSecret" :type="unlockWhich === 'pass' ? 'password' : 'text'" :disabled="busy" />
              </label>
            </template>
            <label class="field">
              <span>New passphrase</span>
              <input v-model="pass1" type="password" autocomplete="new-password" :disabled="busy" />
            </label>
            <label class="field">
              <span>Confirm new passphrase</span>
              <input v-model="pass2" type="password" autocomplete="new-password" :disabled="busy" @keyup.enter="changePassphrase" />
            </label>
            <p v-if="error" class="err">{{ error }}</p>
            <div class="card-actions">
              <button class="ghost" :disabled="busy" @click="closeModal">Cancel</button>
              <button class="confirm" :disabled="busy" @click="changePassphrase">{{ busy ? 'Saving…' : 'Save passphrase' }}</button>
            </div>
          </section>
        </div>
      </transition>
    </Teleport>
  </section>
</template>

<style scoped>
.le-block {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-bg-elev);
}
.le-head > div {
  display: flex;
  align-items: center;
  gap: 8px;
}
.le-head strong {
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
.badge.on {
  background: var(--color-success-soft);
  border-color: rgba(62, 106, 64, 0.3);
  color: var(--color-success);
}
.copy {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
  color: var(--color-fg-muted);
  max-width: 720px;
}
.actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.status {
  font-size: 12px;
  color: var(--color-fg-muted);
  margin-right: 4px;
}
button {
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
button.secondary:hover:not(:disabled) {
  background: var(--color-surface);
  border-color: var(--color-fg-muted);
}
button.danger-text {
  color: var(--color-danger);
}
button:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

/* ── Modal ────────────────────────────────────────────────────────────── */
.le-overlay {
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
.le-card {
  width: min(440px, 100%);
  padding: 22px 22px 18px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 14px;
  box-shadow: var(--shadow-pop);
  display: grid;
  gap: 12px;
}
.le-card h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.005em;
}
.card-copy {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--color-fg-muted);
}
.field {
  display: grid;
  gap: 4px;
  font-size: 12px;
  color: var(--color-fg);
}
.field span {
  color: var(--color-fg-muted);
}
.field input {
  height: var(--control-h);
  padding: 0 10px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-bg);
  color: var(--color-fg);
  font-size: 13px;
}
.seg {
  display: inline-flex;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  overflow: hidden;
  width: fit-content;
}
.seg button {
  height: 28px;
  padding: 0 12px;
  border: 0;
  border-radius: 0;
  background: var(--color-bg-elev);
  color: var(--color-fg-muted);
  font-size: 12px;
}
.seg button.active {
  background: var(--color-surface-2);
  color: var(--color-fg);
}
.recovery-field {
  display: grid;
  gap: 4px;
}
.recovery-label {
  font-size: 12px;
  color: var(--color-fg-muted);
}
.recovery-box {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: 8px;
}
.recovery-code {
  flex: 1;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: 0.06em;
  color: var(--color-fg);
  word-break: break-all;
}
.warn {
  margin: 0;
  padding: 10px 12px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--color-warning);
  background: color-mix(in srgb, var(--color-warning) 8%, var(--color-bg-elev));
  border: 1px solid color-mix(in srgb, var(--color-warning) 30%, var(--color-border));
  border-radius: 8px;
}
.ack {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--color-fg);
  padding: 4px 0;
}
.ack input {
  flex-shrink: 0;
}
.err {
  margin: 0;
  font-size: 12px;
  color: var(--color-danger);
}
.card-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}
.card-actions .ghost {
  padding: 8px 14px;
  font-size: 12.5px;
  background: var(--color-bg);
  border: 1px solid var(--color-border);
}
.card-actions .ghost.mini {
  height: 28px;
  padding: 0 10px;
  font-size: 11px;
}
.ghost.mini {
  height: 28px;
  padding: 0 10px;
  font-size: 11px;
  background: var(--color-bg);
  border: 1px solid var(--color-border);
}
.confirm {
  padding: 8px 14px;
  border: 1px solid var(--color-button-bg);
  background: var(--color-button-bg);
  color: var(--color-button-fg);
  border-radius: 6px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.confirm:hover:not(:disabled) {
  background: var(--color-button-bg-hover);
  border-color: var(--color-button-bg-hover);
}
.confirm.danger-btn {
  border-color: var(--color-danger);
  background: var(--color-danger);
}
.confirm.danger-btn:hover:not(:disabled) {
  filter: brightness(0.95);
}
.confirm:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.mono {
  font-family: 'JetBrains Mono', ui-monospace, 'SFMono-Regular', Menlo, monospace;
}
.fade-enter-active, .fade-leave-active {
  transition: opacity 120ms;
}
.fade-enter-from, .fade-leave-to {
  opacity: 0;
}
</style>
