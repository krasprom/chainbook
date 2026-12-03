<script setup lang="ts">
defineProps<{ vote: string; identity: string; busy: boolean }>();
const emit = defineEmits<{ (e: 'confirm'): void; (e: 'cancel'): void }>();
</script>

<template>
  <div class="overlay" role="dialog" aria-modal="true" @click.self="emit('cancel')">
    <div class="dialog">
      <h3>Add as a validator?</h3>
      <p>This address belongs to a Solana validator. Chainbook will add two wallets — vote and identity — that sync together and book the validator's income per epoch: inflation commission, block rewards, MEV and vote fees, without importing vote transactions. Each wallet keeps its own label and colour.</p>
      <dl class="pair">
        <dt>Vote</dt><dd class="mono">{{ vote }}</dd>
        <dt>Identity</dt><dd class="mono">{{ identity }}</dd>
      </dl>
      <div class="actions">
        <button type="button" class="ghost" :disabled="busy" @click="emit('cancel')">Cancel</button>
        <button type="button" class="primary" :disabled="busy" @click="emit('confirm')">{{ busy ? 'Adding…' : 'Add validator' }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.35); display: grid; place-items: center; z-index: 60; padding: 16px; }
.dialog { background: var(--color-bg-elev); border: 1px solid var(--color-border); border-radius: 12px; padding: 20px; max-width: 520px; width: 100%; max-height: 100%; overflow-y: auto; }
h3 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
p { margin: 0 0 12px; font-size: 13px; color: var(--color-fg-muted); }
.pair { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 12px; font-size: 12px; margin: 0 0 16px; }
.pair dd { margin: 0; word-break: break-all; }
.ghost, .primary { height: var(--control-h, 32px); padding: 0 14px; border-radius: 6px; font-size: 12.5px; cursor: pointer; border: 1px solid var(--color-border); background: var(--color-bg); color: var(--color-fg); }
.primary { background: var(--color-accent, #525252); border-color: var(--color-accent, #525252); color: #fff; }
.ghost.danger { color: var(--color-danger); border-color: var(--color-danger); background: transparent; }
button:disabled { opacity: 0.55; cursor: not-allowed; }
.actions { display: flex; justify-content: flex-end; gap: 8px; }
</style>
