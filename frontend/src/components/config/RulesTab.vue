<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { api } from '@/api/client';
import type { Rule } from '@/types/api';

const rules = ref<Rule[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);

const labels: Record<string, { title: string; help: string }> = {
  hide_below_amount: {
    title: 'Hide low-USD transfers',
    help:
      'Filters out transfers whose USD value at the moment of the transaction was below the ' +
      'threshold. Useful for clearing dust (tiny incoming spam transfers worth fractions of a ' +
      'cent) and rounding noise. Off by default — small transfers are real money and we don\'t ' +
      'silently drop them without your say-so.',
  },
  hide_nft: {
    title: 'Hide NFT activity',
    help:
      'Hides rows whose transaction type is NFT-related: BUY_NFT, SELL_NFT, BUY_BID_NFT, ' +
      'SELL_BID_NFT, NFT_TRANSFER. NFT (non-fungible token) trades on marketplaces like ' +
      'Magic Eden and Tensor produce many entries that bookkeepers usually want to track ' +
      'separately from regular fungible-token movements.',
  },
  hide_type: {
    title: 'Hide a specific type',
    help:
      'Removes one transaction type from the listing — type the exact label as it appears in ' +
      'the Type column (for example STAKE, UNSTAKE_SOL, ADD_POOL_LIQUIDITY, BURN, INSTANT_UNSTAKE). ' +
      'Leave empty to disable the filter.',
  },
  group_transfers: {
    title: 'Group transfer types',
    help:
      'Visually labels the four basic transfer kinds (TRANSFER, SOL_TRANSFER, SPL_TRANSFER, ' +
      'TRANSFER_CHECKED) as a single category in the Type column. SOL_TRANSFER means native SOL; ' +
      'SPL_TRANSFER means a fungible token like USDC; TRANSFER_CHECKED is the same operation with ' +
      'extra verification. Grouping makes the table easier to scan when you don\'t care about the ' +
      'low-level distinction.',
  },
  group_nft: {
    title: 'Group NFT types',
    help:
      'Folds all NFT-related types (BUY_NFT, SELL_NFT, BUY_BID_NFT, SELL_BID_NFT, NFT_TRANSFER) ' +
      'under one "NFT" label in the Type column. Sub-types are still visible if you click into a ' +
      'transaction\'s details — this only affects the listing.',
  },
  mark_spam_mint: {
    title: 'Mark tokens as spam',
    help:
      'Add token mints (full base58 address) and / or symbols (e.g. "MLDAO") that should be ' +
      'auto-flagged as spam. Matching transfers are hidden from the main feed when the ' +
      'Anti-spoofing toggle on Transfers is on. Saving updates existing transfers retroactively. ' +
      'Symbols match case-insensitively; mints match exactly.',
  },
};

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    rules.value = await api.get<Rule[]>('/api/rules');
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Failed to load rules';
  } finally {
    loading.value = false;
  }
}

async function toggle(rule: Rule): Promise<void> {
  const next = !rule.enabled;
  const updated = await api.put<Rule>(`/api/rules/${rule.id}`, { enabled: next });
  Object.assign(rule, updated);
}

async function saveConfig(rule: Rule, config: Record<string, unknown>): Promise<void> {
  const updated = await api.put<Rule>(`/api/rules/${rule.id}`, { config });
  Object.assign(rule, updated);
}

function thresholdValue(rule: Rule): number | string {
  return (rule.config as { threshold_usd?: number }).threshold_usd ?? '';
}

function typeValue(rule: Rule): string {
  return (rule.config as { type?: string }).type ?? '';
}

/** "mint1, mint2" → array. Empty input → empty array. */
function parseList(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function spamMintsValue(rule: Rule): string {
  const list = (rule.config as { mints?: string[] }).mints ?? [];
  return list.join(', ');
}
function spamSymbolsValue(rule: Rule): string {
  const list = (rule.config as { symbols?: string[] }).symbols ?? [];
  return list.join(', ');
}
async function saveSpamMints(rule: Rule, raw: string): Promise<void> {
  const symbols = (rule.config as { symbols?: string[] }).symbols ?? [];
  await saveConfig(rule, { mints: parseList(raw), symbols });
}
async function saveSpamSymbols(rule: Rule, raw: string): Promise<void> {
  const mints = (rule.config as { mints?: string[] }).mints ?? [];
  await saveConfig(rule, { mints, symbols: parseList(raw) });
}

/** Rules whose UI label we recognise — others (legacy hide_fee) are hidden. */
import { computed } from 'vue';
const visibleRules = computed(() => rules.value.filter((r) => labels[r.ruleType]));

onMounted(load);
</script>

<template>
  <section class="tab">
    <h2>Display rules</h2>
    <p class="hint">Toggles control how transfers appear on the Transfers page.</p>

    <p v-if="loading" class="hint">Loading…</p>
    <p v-else-if="error" class="error">{{ error }}</p>

    <ul v-else class="list">
      <li v-for="rule in visibleRules" :key="rule.id">
        <div class="info">
          <strong>{{ labels[rule.ruleType]?.title ?? rule.ruleType }}</strong>
          <span class="help">{{ labels[rule.ruleType]?.help ?? '' }}</span>
          <div v-if="rule.ruleType === 'hide_below_amount'" class="cfg">
            Threshold ($):
            <input
              :value="thresholdValue(rule)"
              type="number"
              step="0.01"
              min="0"
              @change="(e) => saveConfig(rule, { threshold_usd: Number((e.target as HTMLInputElement).value) })"
            />
          </div>
          <div v-if="rule.ruleType === 'hide_type'" class="cfg">
            Type:
            <input
              :value="typeValue(rule)"
              placeholder="e.g. FEE"
              @change="(e) => saveConfig(rule, { type: (e.target as HTMLInputElement).value })"
            />
          </div>
          <div v-if="rule.ruleType === 'mark_spam_mint'" class="cfg cfg-spam">
            <label class="cfg-row">
              <span class="cfg-lbl">Symbols:</span>
              <input
                class="grow"
                :value="spamSymbolsValue(rule)"
                placeholder="MLDAO, RUGCOIN"
                @change="(e) => saveSpamSymbols(rule, (e.target as HTMLInputElement).value)"
              />
            </label>
            <label class="cfg-row">
              <span class="cfg-lbl">Mints:</span>
              <input
                class="grow mono"
                :value="spamMintsValue(rule)"
                placeholder="comma-separated base58"
                @change="(e) => saveSpamMints(rule, (e.target as HTMLInputElement).value)"
              />
            </label>
          </div>
        </div>
        <label class="switch">
          <input :checked="rule.enabled" type="checkbox" @change="toggle(rule)" />
          <span class="slider"></span>
        </label>
      </li>
    </ul>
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
.list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: grid;
  gap: 8px;
}
.list li {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 14px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-bg-elev);
  gap: 10px;
}
.info {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: 720px;
}
.info strong {
  font-size: 13.5px;
}
.help {
  font-size: 12px;
  line-height: 1.55;
  color: var(--color-fg-muted);
}
.cfg {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  font-size: 11px;
  color: var(--color-fg-muted);
}
.cfg input {
  padding: 4px 8px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: var(--color-bg);
  color: var(--color-fg);
  font-size: 12px;
  width: 100px;
}
.cfg-spam { flex-direction: column; align-items: stretch; gap: 6px; }
.cfg-row { display: flex; align-items: center; gap: 8px; }
.cfg-lbl { min-width: 60px; color: var(--color-fg-faint); font-weight: 500; }
.cfg input.grow { width: 100%; flex: 1; }
.cfg input.mono { font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: 11px; }
.switch {
  position: relative;
  width: 38px;
  height: 22px;
  cursor: pointer;
}
.switch input {
  opacity: 0;
  width: 0;
  height: 0;
}
.slider {
  position: absolute;
  inset: 0;
  background: var(--color-border);
  border-radius: 999px;
  transition: 0.2s;
}
.slider::before {
  content: '';
  position: absolute;
  top: 3px;
  left: 3px;
  width: 16px;
  height: 16px;
  background: var(--color-bg);
  border-radius: 50%;
  transition: 0.2s;
}
.switch input:checked + .slider {
  background: var(--color-accent);
}
.switch input:checked + .slider::before {
  transform: translateX(16px);
}
.hint {
  color: var(--color-fg-muted);
  font-size: 12px;
  margin: 0;
}
.error {
  color: var(--color-danger);
  font-size: 12px;
  margin: 0;
}
</style>
