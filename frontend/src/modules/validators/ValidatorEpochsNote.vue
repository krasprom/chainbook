<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue';
import type { Wallet } from '@/types/api';
import { useAuthStore } from '@/stores/auth';
import { useLabelCrypto } from '@/composables/useLabelCrypto';
import { useValidatorProgress } from './useValidatorProgress';

const props = defineProps<{ wallets: Wallet[] }>();
const auth = useAuthStore();
const lc = useLabelCrypto();
const entitled = computed(() => auth.hasFeature('validators'));

// One line per validator, named after its vote wallet; both wallet ids drive the "syncing" state.
const validators = computed(() => {
  const out: { id: string; name: string; walletIds: string[] }[] = [];
  for (const w of props.wallets) {
    if (!w.validatorId || out.some((v) => v.id === w.validatorId)) continue;
    const pair = props.wallets.filter((x) => x.validatorId === w.validatorId);
    const vote = pair.find((x) => x.kind === 'validator_vote') ?? w;
    out.push({ id: w.validatorId, name: lc.displayLabel(vote.label, vote.address), walletIds: pair.map((x) => x.id) });
  }
  return out;
});

const progress = useValidatorProgress(() => validators.value);
onMounted(progress.start);
onBeforeUnmount(progress.stop);
</script>

<template>
  <div class="vnote">
    <p v-for="v in validators" :key="v.id" class="line">
      <strong>{{ v.name }}</strong> — {{ progress.labelFor(v.id) }}<span v-if="!entitled" class="frozen" title="Validator accounting is not active on your plan. Data stays visible; syncing is paused.">Paused</span>
    </p>
    <p class="attribution">Validator vote and identity wallets sync together per epoch; removing one removes both. Historical block rewards and vote costs: <a href="https://svt.one" target="_blank" rel="noopener">SVT validators history</a>, with <a href="https://trillium.so" target="_blank" rel="noopener">Trillium</a> (CC BY 4.0) as fallback.</p>
  </div>
</template>

<style scoped>
.vnote { margin-top: 10px; font-size: 11.5px; color: var(--color-fg-muted); }
.line { margin: 0 0 2px; }
.line strong { color: var(--color-fg); font-weight: 600; }
.frozen { margin-left: 6px; font-size: 10px; letter-spacing: 0.04em; padding: 1px 6px; border: 1px solid var(--color-border); border-radius: 4px; }
.attribution { margin: 6px 0 0; font-size: 11px; }
</style>
