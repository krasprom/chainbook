<script setup lang="ts">
import { useTransfersStore } from '@/stores/transfers';

const store = useTransfersStore();
const PAGE_SIZES = [25, 50, 100, 250, 500, 1000];

function changeSize(value: number): void {
  store.limit = value;
  store.page = 1;
}
</script>

<template>
  <div class="pager">
    <div class="left">
      <label class="size">
        <span>Rows per page</span>
        <select :value="store.limit" @change="changeSize(parseInt(($event.target as HTMLSelectElement).value))">
          <option v-for="n in PAGE_SIZES" :key="n" :value="n">{{ n }}</option>
        </select>
      </label>
      <span class="info">
        Page {{ store.page }} of {{ store.totalPages }} · {{ store.total }} total
      </span>
    </div>
    <div class="ctrls">
      <button :disabled="store.page <= 1" @click="store.setPage(1)">«</button>
      <button :disabled="store.page <= 1" @click="store.setPage(store.page - 1)">‹</button>
      <button :disabled="store.page >= store.totalPages" @click="store.setPage(store.page + 1)">›</button>
      <button :disabled="store.page >= store.totalPages" @click="store.setPage(store.totalPages)">»</button>
    </div>
  </div>
</template>

<style scoped>
.pager {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
  color: var(--color-fg-muted);
  padding: 8px 0;
  gap: 16px;
  flex-wrap: wrap;
}
.left {
  display: flex;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
}
.size {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-fg-faint);
}
.size select {
  padding: 5px 8px;
  font-size: 12px;
  border: 1px solid var(--color-border);
  border-radius: 5px;
  background: var(--color-bg-elev);
  color: var(--color-fg);
}
.info {
  font-size: 12px;
  color: var(--color-fg-muted);
}
.ctrls button {
  border: 1px solid var(--color-border);
  background: var(--color-bg-elev);
  color: var(--color-fg);
  border-radius: 4px;
  padding: 4px 10px;
  margin-left: 4px;
  cursor: pointer;
  transition: background-color 120ms, border-color 120ms;
}
.ctrls button:hover:not(:disabled) {
  background: var(--color-surface);
  border-color: var(--color-border-strong);
}
.ctrls button:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

/* Phone: everything centered, page buttons sized for thumbs. */
@media (max-width: 720px) {
  .pager {
    justify-content: center;
  }
  .left {
    width: 100%;
    justify-content: center;
  }
  .ctrls {
    display: flex;
    justify-content: center;
    gap: 8px;
  }
  .ctrls button {
    min-width: 44px;
    padding: 9px 0;
    font-size: 15px;
    margin-left: 0;
  }
}
</style>
