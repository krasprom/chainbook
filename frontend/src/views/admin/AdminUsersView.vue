<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import TableSkeleton from '@/components/common/TableSkeleton.vue';
import { isEnvelope } from '@/lib/label-crypto';

const ADMIN_TOKEN_KEY = 'chainbook.admin.token';

// The admin can't (and shouldn't) decrypt another user's labels — the server is
// blind. Show a lock chip instead of the raw enc:v1: blob for encrypted labels.
function adminLabel(label: string): string {
  return isEnvelope(label) ? '🔒 encrypted' : label;
}

interface AdminWallet {
  address: string;
  label: string;
  color: string;
  lastSyncedAt: string | null;
  transferCount: number;
}
interface AdminUser {
  id: string;
  maskedEmail: string;
  createdAt: string;
  providers: string[];
  wallets: AdminWallet[];
  features: string[];
}

const router = useRouter();
const users = ref<AdminUser[]>([]);
const loading = ref(true);
const error = ref('');
const expanded = ref<Set<string>>(new Set());

function toggle(id: string) {
  const s = new Set(expanded.value);
  if (s.has(id)) s.delete(id);
  else s.add(id);
  expanded.value = s;
}

function logout() {
  localStorage.removeItem(ADMIN_TOKEN_KEY);
  router.replace('/admin/login');
}

function fmtDate(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('en-CA');
}

async function fetchUsers() {
  loading.value = true;
  error.value = '';
  const token = localStorage.getItem(ADMIN_TOKEN_KEY);
  try {
    const res = await fetch('/api/admin/users', {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
      logout();
      return;
    }
    if (!res.ok) {
      error.value = 'Failed to load users';
      return;
    }
    users.value = await res.json();
  } catch {
    error.value = 'Network error';
  } finally {
    loading.value = false;
  }
}

async function toggleValidators(u: AdminUser, on: boolean): Promise<void> {
  const token = localStorage.getItem(ADMIN_TOKEN_KEY);
  try {
    const res = await fetch(
      on ? `/api/admin/users/${u.id}/entitlements` : `/api/admin/users/${u.id}/entitlements/validators`,
      {
        method: on ? 'POST' : 'DELETE',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(on ? { body: JSON.stringify({ feature: 'validators' }) } : {}),
      },
    );
    if (res.ok) u.features = on ? [...u.features, 'validators'] : u.features.filter((f) => f !== 'validators');
    else error.value = `Failed to update entitlement (HTTP ${res.status})`;
  } catch {
    error.value = 'Network error';
  }
}

onMounted(fetchUsers);
</script>

<template>
  <div class="page">
    <header class="bar">
      <h1>Admin — Users ({{ users.length }})</h1>
      <button class="logout" @click="logout">Logout</button>
    </header>

    <p v-if="error" class="status error">{{ error }}</p>
    <TableSkeleton v-else-if="loading && users.length === 0" :columns="6" :rows="8" />

    <table v-else-if="users.length">
      <thead>
        <tr>
          <th class="col-expand"></th>
          <th>Email</th>
          <th>Providers</th>
          <th>Wallets</th>
          <th>Created</th>
          <th>Validators</th>
        </tr>
      </thead>
      <tbody v-for="u in users" :key="u.id">
        <tr class="user-row" @click="toggle(u.id)">
          <td class="col-expand">
            <span class="chevron" :class="{ open: expanded.has(u.id) }">&#9654;</span>
          </td>
          <td class="mono">{{ u.maskedEmail }}</td>
          <td>{{ u.providers.join(', ') || '—' }}</td>
          <td>{{ u.wallets.length }}</td>
          <td>{{ fmtDate(u.createdAt) }}</td>
          <td @click.stop><input type="checkbox" :checked="u.features.includes('validators')" @change="toggleValidators(u, ($event.target as HTMLInputElement).checked)" /></td>
        </tr>
        <tr v-if="expanded.has(u.id) && u.wallets.length" class="detail-row">
          <td colspan="6">
            <table class="wallets">
              <thead>
                <tr>
                  <th>Label</th>
                  <th>Address</th>
                  <th>Transfers</th>
                  <th>Last sync</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="w in u.wallets" :key="w.address">
                  <td>
                    <span class="dot" :style="{ background: w.color }"></span>
                    {{ adminLabel(w.label) }}
                  </td>
                  <td class="mono addr">
                    <a
                      :href="`https://solscan.io/account/${w.address}`"
                      target="_blank"
                      rel="noopener"
                    >{{ w.address.slice(0, 4) }}...{{ w.address.slice(-4) }}</a>
                  </td>
                  <td>{{ w.transferCount.toLocaleString() }}</td>
                  <td>{{ fmtDate(w.lastSyncedAt) }}</td>
                </tr>
              </tbody>
            </table>
          </td>
        </tr>
        <tr v-else-if="expanded.has(u.id)" class="detail-row">
          <td colspan="6" class="empty">No wallets</td>
        </tr>
      </tbody>
    </table>

    <p v-else class="status">No users yet.</p>
  </div>
</template>

<style scoped>
.page {
  min-height: 100dvh;
  padding: 32px;
  background: var(--color-bg);
  max-width: 960px;
  margin: 0 auto;
}
.bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 20px;
}
h1 { font-size: 18px; font-weight: 600; margin: 0; }
.logout {
  height: var(--control-h, 32px);
  padding: 0 14px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-bg-elev);
  font: inherit;
  cursor: pointer;
}
.logout:hover { background: var(--color-surface); }

.status { color: var(--color-fg); opacity: 0.5; }
.status.error { color: var(--color-danger); opacity: 1; }

table {
  width: 100%;
  border-collapse: collapse;
}
th {
  text-align: left;
  font-weight: 500;
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-fg);
  opacity: 0.5;
  padding: 6px 10px;
  border-bottom: 1px solid var(--color-border);
}
td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--color-border);
  vertical-align: top;
}
.user-row { cursor: pointer; }
.user-row:hover { background: var(--color-surface); }
.col-expand { width: 24px; text-align: center; }
.chevron {
  display: inline-block;
  font-size: 10px;
  transition: transform 0.15s;
}
.chevron.open { transform: rotate(90deg); }

.mono { font-family: 'JetBrains Mono', monospace; font-size: 13px; }
.addr a { color: var(--color-accent); text-decoration: none; }
.addr a:hover { text-decoration: underline; }

.detail-row td { background: var(--color-surface); padding: 12px 10px 12px 34px; }
.empty { opacity: 0.4; }

.wallets {
  width: 100%;
  border-collapse: collapse;
}
.wallets th {
  border-bottom: 1px solid var(--color-border);
  padding: 4px 8px;
}
.wallets td {
  padding: 6px 8px;
  border-bottom: 1px solid var(--color-border);
}
.wallets tbody tr:last-child td { border-bottom: none; }

.dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  margin-right: 6px;
  vertical-align: middle;
}
</style>
