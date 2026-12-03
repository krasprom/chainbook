<script setup lang="ts">
import { computed, ref } from 'vue';
import type { Transfer } from '@/types/api';
import { syntheticEpoch } from '@/lib/synthetic';
import { scanEstimate } from './api';
import { useValidatorScans } from './useValidatorScans';
import { useWallets } from '@/composables/useWallets';

const props = defineProps<{ transfer: Transfer }>();
const { wallets } = useWallets();
const scans = useValidatorScans();
const localError = ref('');

const target = computed(() => {
  const epoch = syntheticEpoch(props.transfer.signature);
  const w = wallets.value.find((x) => x.id === props.transfer.walletId);
  if (epoch == null || !w?.validatorId) return null;
  return { validatorId: w.validatorId, epoch, which: (w.kind === 'validator_vote' ? 'vote' : 'identity') as 'vote' | 'identity' };
});
const state = computed(() => (target.value ? scans.stateFor(target.value.validatorId, target.value.epoch, target.value.which) : undefined));

async function run(): Promise<void> {
  const t = target.value;
  if (!t) return;
  localError.value = '';
  try {
    const { credits } = await scanEstimate(t.validatorId, t.epoch);
    if (!window.confirm(`Scan every transaction of epoch ${t.epoch} (~${credits.toLocaleString()} data-provider credits, a few minutes)?`)) return;
    await scans.start(t.validatorId, t.epoch, t.which);
  } catch (err) {
    localError.value = scans.describe(err);
  }
}
</script>

<template>
  <button type="button" class="item" role="menuitem" :disabled="state?.status === 'running'" @click="run">
    {{ state?.status === 'running' ? 'Scanning…' : state ? state.message : localError || 'Find transactions' }}
  </button>
</template>
