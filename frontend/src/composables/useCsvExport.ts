import { ref } from 'vue';
import { getToken } from '@/api/client';
import { useReportFilters } from '@/composables/useReportFilters';

// Module-level singleton: the CSV Import (transaction list) export controls —
// Format select + Download CSV — shared between the filter bar (which renders
// them on the CSV Import tab only) and TransactionExportCard (which reads
// `format` to build its caveat probe). Mirrors useGainsExport for the gains tab.

const format = ref<'koinly'>('koinly');
const downloading = ref(false);
const downloadError = ref<string | null>(null);

export function useCsvExport() {
  const { year, activeQuery } = useReportFilters();

  // Shared wallet/period come from the filter bar (activeQuery); only `format`
  // is tab-specific here.
  function buildQuery(extra: Record<string, string> = {}): string {
    const p = new URLSearchParams({ format: format.value, ...extra });
    const shared = activeQuery.value;
    const base = p.toString();
    return shared ? `${base}&${shared}` : base;
  }

  async function download(): Promise<void> {
    downloading.value = true;
    downloadError.value = null;
    try {
      const token = getToken();
      const res = await fetch(`/api/reports/export?${buildQuery()}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const cd = res.headers.get('Content-Disposition') ?? '';
      const m = /filename="?([^"]+)"?/.exec(cd);
      const filename = m?.[1] ?? `chainbook-koinly-${year.value}.csv`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      downloadError.value = err instanceof Error ? err.message : 'Export failed';
    } finally {
      downloading.value = false;
    }
  }

  return { format, downloading, downloadError, buildQuery, download };
}
