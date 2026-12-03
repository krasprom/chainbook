<script setup lang="ts">
withDefaults(
  defineProps<{
    /** Number of placeholder rows to render. */
    rows?: number;
    /** Number of columns (matches the real table's column count). */
    columns?: number;
  }>(),
  { rows: 6, columns: 4 },
);
</script>

<template>
  <table class="skeleton" aria-hidden="true">
    <tbody>
      <tr v-for="r in rows" :key="r">
        <td v-for="c in columns" :key="c">
          <span class="bar" :style="{ width: `${40 + ((r * c) % 5) * 12}%` }"></span>
        </td>
      </tr>
    </tbody>
  </table>
</template>

<style scoped>
/* Inherits the global table chrome (radius, hairline, white bg). The
   bar is a single shimmering rect per cell — width is pseudo-random
   per (row, col) so the placeholder doesn't read as a tidy grid. */
table.skeleton {
  width: 100%;
}
td {
  padding: 14px 14px;
  border-bottom: 1px solid var(--color-border);
}
tbody tr:last-child td { border-bottom: 0; }

.bar {
  display: block;
  height: 12px;
  border-radius: 6px;
  background: linear-gradient(
    90deg,
    var(--color-surface) 0%,
    var(--color-bg-elev) 50%,
    var(--color-surface) 100%
  );
  background-size: 200% 100%;
  animation: shimmer 1.4s linear infinite;
}
@keyframes shimmer {
  0%   { background-position: 200% 0; }
  100% { background-position: -200% 0; }
}
</style>
