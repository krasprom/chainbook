<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { api } from '@/api/client';

interface LogRow {
  id: string;
  walletId: string | null;
  level: 'info' | 'warn' | 'error';
  eventKind: string;
  message: string;
  context: Record<string, unknown> | null;
  createdAt: string;
}

const rows = ref<LogRow[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);
const levelFilter = ref<'' | 'info' | 'warn' | 'error'>('');
const search = ref('');

const filtered = computed(() =>
  rows.value.filter((r) => {
    if (levelFilter.value && r.level !== levelFilter.value) return false;
    if (search.value && !r.message.toLowerCase().includes(search.value.toLowerCase())) return false;
    return true;
  }),
);

async function load() {
  loading.value = true;
  error.value = null;
  try {
    // api.get<T> returns T directly; the route wraps rows in { data }.
    const res = await api.get<{ data: LogRow[] }>('/api/logs?limit=1000');
    rows.value = res.data;
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Failed to load activity log';
  } finally {
    loading.value = false;
  }
}

function asText(): string {
  return filtered.value
    .map((r) => `${new Date(r.createdAt).toISOString()}  [${r.level.toUpperCase()}]  ${r.message}`)
    .join('\n');
}

async function copyAll() {
  try {
    await navigator.clipboard.writeText(asText());
  } catch (err) {
    alert('Could not copy to clipboard');
  }
}

function download() {
  const blob = new Blob([asText() + '\n'], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'chainbook-activity-log.txt';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

onMounted(load);
</script>

<template>
  <section class="tab">
    <h2>Activity Log</h2>
    <p class="hint">
      Recent activity on your wallets — sync, prices, and DeFi position checks.
      Copy or download this log when reporting a problem so the team can see what happened.
    </p>

    <div class="controls">
      <select v-model="levelFilter">
        <option value="">All levels</option>
        <option value="info">Info</option>
        <option value="warn">Warning</option>
        <option value="error">Error</option>
      </select>
      <input v-model="search" placeholder="Search messages…" class="search-input" />
      <button :disabled="!filtered.length" @click="copyAll" class="action-btn">Copy all</button>
      <button :disabled="!filtered.length" @click="download" class="action-btn">Download .txt</button>
    </div>

    <p v-if="loading" class="hint">Loading…</p>
    <p v-else-if="error" class="error">{{ error }}</p>
    <p v-else-if="!rows.length" class="hint">
      No activity logged yet — run a sync to see events here.
    </p>
    <p v-else-if="!filtered.length" class="hint">No entries match the current filter.</p>

    <table v-else class="log-table">
      <thead>
        <tr>
          <th class="col-time">Time</th>
          <th class="col-level">Level</th>
          <th class="col-msg">Message</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="r in filtered" :key="r.id">
          <td class="col-time mono">{{ new Date(r.createdAt).toLocaleString() }}</td>
          <td class="col-level"><span class="badge" :class="r.level">{{ r.level }}</span></td>
          <td class="col-msg">{{ r.message }}</td>
        </tr>
      </tbody>
    </table>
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
.controls {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.search-input {
  flex: 1;
  min-width: 140px;
  height: var(--control-h);
}
.action-btn {
  height: var(--control-h);
  padding: 0 12px;
  border: 1px solid var(--color-border);
  border-radius: 8px;
  background: var(--color-bg-elev);
  color: var(--color-fg);
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
  transition: border-color 120ms;
}
.action-btn:hover:not(:disabled) {
  border-color: var(--color-border-strong);
}
.action-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.log-table {
  width: 100%;
  font-size: 12.5px;
}
.log-table th,
.log-table td {
  text-align: left;
  padding: 6px 8px;
  border-bottom: 1px solid var(--color-border);
  vertical-align: top;
}
.log-table th {
  font-weight: 600;
  font-size: 11px;
  color: var(--color-fg-muted);
  background: var(--color-surface);
}
.col-time { white-space: nowrap; width: 160px; }
.col-level { width: 72px; }
.col-msg { word-break: break-word; }
.badge {
  display: inline-block;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
}
.badge.info {
  background: var(--color-surface);
  color: var(--color-fg-muted);
}
.badge.warn {
  background: var(--color-warning);
  color: var(--color-on-accent);
}
.badge.error {
  background: var(--color-danger);
  color: var(--color-on-accent);
}
</style>
