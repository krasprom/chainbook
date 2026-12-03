import { ref, computed } from 'vue';
import { api, getToken } from '@/api/client';
import { useReportFilters } from '@/composables/useReportFilters';

// Module-level singleton: the Bookkeeping (capital-gains) export controls —
// Jurisdiction select + Download CSV — shared between the filter bar (which
// renders them on the Bookkeeping tab only) and CapitalGainsCard (which reads
// `format` to build its caveat probe). Lives outside the components so the bar
// can host the controls without prop-drilling state up from the card.

export interface Jurisdiction { id: string; label: string; enabled: boolean }

const jurisdictions = ref<Jurisdiction[]>([]);
const format = ref<string>('us-8949');
// Untracked-transfer policy (shared so the card's toggles and the bar's Download
// agree on the same params). IN: $0 vs market-price basis; OUT: internal move vs
// real sale. The card renders the toggles; Download in the bar reads them here.
const untrackedOut = ref<'migrate' | 'dispose'>('migrate');
const untrackedIn = ref<'zero' | 'fmv'>('fmv');
// Opt-in "Wallet" column on the US (per-wallet) export — off by default. Adds a
// per-wallet breakdown so each disposal names its source wallet (the FIFO is
// already per-wallet; this just surfaces it). No-op on per-person (DE).
const walletColumn = ref(false);
const downloading = ref(false);
const downloadError = ref<string | null>(null);
let listLoaded = false;

const disclosure = computed(() => format.value === 'de-anlage-so'
  ? 'FIFO per-person, §23: >1 Jahr steuerfrei. Beträge in USD — vor Abgabe in EUR umrechnen.'
  : 'Best-effort FIFO, strictly per-wallet. Review $0-basis and missing-proceeds rows before filing.');

export function useGainsExport() {
  const { year, activeQuery } = useReportFilters();

  async function loadJurisdictions(): Promise<void> {
    if (listLoaded) return;
    try {
      const res = await api.get<{ jurisdictions: Jurisdiction[] }>('/api/reports/jurisdictions');
      jurisdictions.value = res.jurisdictions;
      listLoaded = true;
    } catch {
      // Dropdown still defaults to us-8949 even if the list fails to load.
    }
  }

  // Tab-specific params (format + untracked policy) plus the shared wallet/period
  // from the filter bar via activeQuery.
  function buildQuery(extra: Record<string, string> = {}): string {
    const p = new URLSearchParams({
      format: format.value,
      untrackedOut: untrackedOut.value,
      untrackedIn: untrackedIn.value,
      ...(walletColumn.value ? { walletColumn: '1' } : {}),
      ...extra,
    });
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
      if (res.status === 501) {
        downloadError.value = 'Coming soon for this jurisdiction.';
        return;
      }
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const cd = res.headers.get('Content-Disposition') ?? '';
      const m = /filename="?([^"]+)"?/.exec(cd);
      const filename = m?.[1] ?? `chainbook-${format.value}-${year.value}.csv`;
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

  // The Wallet-column toggle only makes sense for per-wallet scope. US 8949 is
  // the only per-wallet jurisdiction today; DE pools per-person (walletId=null).
  const isPerWallet = computed(() => format.value === 'us-8949');

  return { jurisdictions, format, untrackedOut, untrackedIn, walletColumn, isPerWallet, downloading, downloadError, disclosure, loadJurisdictions, buildQuery, download };
}
